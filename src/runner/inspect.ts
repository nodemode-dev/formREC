/**
 * Look at a page before writing a walkthrough of it: open any http(s) address headless (with the walkthrough's sign-in
 * and page settings, if given) and list what can be acted on, each with a target the walkthrough can use as is. This
 * is what lets an agent turn a plain-language goal ("show how to search Wikipedia for Ada Lovelace") into steps for a
 * site it has no code for. The page is untrusted: its text is returned as data, cut short, never run.
 */
import { chromium, type Browser } from 'playwright'
import type { Target, Walkthrough } from '../model/walkthrough.js'
import { parseWalkthrough } from '../model/walkthrough.js'
import { resolveUrl } from './locate.js'
import { contextSetup } from './context.js'
import { readSecretsFile, resolveSecrets, secretsFile, Masker } from './secrets.js'
import { secretNames } from '../model/walkthrough.js'
import { withDeadline } from './headless.js'

export const INSPECT_MAX_ELEMENTS = 150
export const INSPECT_DEADLINE_MS = 45_000

export interface InspectedElement {
  target: Target
  role: string
  name: string
  tag: string
  type?: string
  href?: string
  options?: string[]
}

export interface Inspection {
  url: string
  title: string
  headings: string[]
  elements: InspectedElement[]
  truncated: boolean
}

interface Raw {
  tag: string
  role: string
  name: string
  type?: string
  id?: string
  testId?: string
  label?: string
  placeholder?: string
  href?: string
  options?: string[]
}

export async function inspectPage(
  input: { url: string; walkthrough?: unknown },
  deps: { dataDir: string; browser?: Browser; env?: NodeJS.ProcessEnv },
): Promise<Inspection> {
  const url = resolveUrl(input.url)
  const base: Walkthrough = parsed(input.walkthrough, url)
  const names = secretNames(base)
  const secrets = resolveSecrets(names, { env: deps.env, file: names.length ? await readSecretsFile(secretsFile(deps.dataDir)) : {} })
  const masker = new Masker(secrets.values())
  const setup = await contextSetup(base, { dataDir: deps.dataDir, secrets })
  const browser = deps.browser ?? (await chromium.launch())
  try {
    const context = await browser.newContext(setup.options)
    await setup.apply(context)
    const page = await context.newPage()
    const work = (async () => {
      await page.goto(url, { waitUntil: 'load' })
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined)
      const found = (await page.evaluate(collect, INSPECT_MAX_ELEMENTS + 1)) as { headings: string[]; items: Raw[] }
      return { found, title: await page.title(), at: page.url() }
    })()
    const { found, title, at } = await withDeadline(work, INSPECT_DEADLINE_MS, 'the page took too long to inspect')
    await context.close()
    const elements = found.items.slice(0, INSPECT_MAX_ELEMENTS).map((r) => masker.json(toElement(r)))
    return {
      url: masker.text(at),
      title: masker.text(title).slice(0, 200),
      headings: found.headings.map((h) => masker.text(h)),
      elements,
      truncated: found.items.length > INSPECT_MAX_ELEMENTS,
    }
  } finally {
    if (!deps.browser) await browser.close()
  }
}

function parsed(walkthrough: unknown, url: string): Walkthrough {
  const raw = (walkthrough && typeof walkthrough === 'object' ? walkthrough : {}) as Record<string, unknown>
  const result = parseWalkthrough({
    formrec: 1,
    title: 'inspect',
    baseUrl: raw.baseUrl ?? new URL(url).origin,
    ...(raw.viewport ? { viewport: raw.viewport } : {}),
    ...(raw.page ? { page: raw.page } : {}),
    ...(raw.auth ? { auth: raw.auth } : {}),
    steps: [{ id: 'look', title: 'look' }],
  })
  if (!result.ok) throw new Error(`the page settings are not valid:\n${result.errors.join('\n')}`)
  return result.walkthrough
}

/** The target an agent should use: the most stable one the element offers. */
export function toElement(r: Raw): InspectedElement {
  let target: Target
  if (r.testId) target = { testId: r.testId }
  else if (r.role && r.name && r.role !== 'generic') target = { role: r.role, name: r.name }
  else if (r.label) target = { label: r.label }
  else if (r.placeholder) target = { placeholder: r.placeholder }
  else if (r.id && /^[A-Za-z][\w-]*$/.test(r.id)) target = { selector: `#${r.id}` }
  else if (r.name) target = { text: r.name }
  else target = { selector: r.tag }
  return {
    target,
    role: r.role,
    name: r.name,
    tag: r.tag,
    ...(r.type ? { type: r.type } : {}),
    ...(r.href ? { href: r.href } : {}),
    ...(r.options ? { options: r.options } : {}),
  }
}

/** Runs in the page: visible controls with a role and a name, and the headings. */
function collect(max: number): { headings: string[]; items: Raw[] } {
  const clip = (s: string | null | undefined, n = 120) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
  const implicit: Record<string, string> = {
    A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
  }
  const inputRole = (t: string) =>
    ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', search: 'searchbox', file: 'button' })[t] ?? 'textbox'
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'
  }
  const labelOf = (el: Element) => {
    const labels = (el as HTMLInputElement).labels
    if (labels && labels.length > 0) return clip(labels[0]!.textContent)
    const by = el.getAttribute('aria-labelledby')
    if (by) return clip(by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '))
    return ''
  }
  const items: Raw[] = []
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=option],[contenteditable=true]'
  for (const el of Array.from(document.querySelectorAll(sel))) {
    if (items.length >= max) break
    if (!visible(el)) continue
    const tag = el.tagName
    const type = tag === 'INPUT' ? ((el as HTMLInputElement).type || 'text') : undefined
    const role = el.getAttribute('role') ?? (tag === 'INPUT' ? inputRole(type!) : (implicit[tag] ?? 'generic'))
    const label = labelOf(el)
    const name = clip(el.getAttribute('aria-label')) || label || clip((el as HTMLElement).innerText) || clip(el.getAttribute('title')) || clip((el as HTMLInputElement).value && type && /button|submit|reset/.test(type) ? (el as HTMLInputElement).value : '')
    const raw: Raw = { tag: tag.toLowerCase(), role, name }
    if (type) raw.type = type
    if (el.id) raw.id = el.id
    const testId = el.getAttribute('data-testid')
    if (testId) raw.testId = testId
    if (label) raw.label = label
    const ph = el.getAttribute('placeholder')
    if (ph) raw.placeholder = clip(ph)
    if (tag === 'A') {
      const href = (el as HTMLAnchorElement).href
      if (/^https?:/.test(href)) raw.href = href.slice(0, 300)
    }
    if (tag === 'SELECT') raw.options = Array.from((el as HTMLSelectElement).options).slice(0, 30).map((o) => clip(o.label, 60))
    items.push(raw)
  }
  const headings = Array.from(document.querySelectorAll('h1,h2,h3')).filter(visible).slice(0, 40).map((h) => clip(h.textContent, 160))
  return { headings, items }
}

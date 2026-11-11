/**
 * The DOM fingerprint of the region a walkthrough step points at (the freshness check, wtdiff). It keeps what a viewer
 * would call the same or different: the target's role, accessible name and text, and the region around it (the nearest
 * form, section, navigation or dialog) as text and as a skeleton of tags and roles. It never keeps ids, class names or
 * anything a build regenerates, so a rebuilt page with the same look fingerprints the same.
 *
 * The script runs in the page (the page is untrusted: its text is only ever data). It is a string, not a function, so
 * no compiler can add helpers that do not exist there.
 */
import { z } from 'zod'

export const BoxSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
export type Box = z.infer<typeof BoxSchema>

export const FingerprintSchema = z.object({
  tag: z.string(),
  role: z.string(),
  name: z.string(),
  text: z.string(),
  regionTag: z.string(),
  regionText: z.string(),
  structure: z.string(),
  box: BoxSchema,
  regionBox: BoxSchema,
})
export type Fingerprint = z.infer<typeof FingerprintSchema>

export const TEXT_MAX = 400
export const REGION_TEXT_MAX = 1500
export const STRUCTURE_NODES = 80

/** Evaluated with the target element: `locator.evaluate(FINGERPRINT_SCRIPT)`. */
export const FINGERPRINT_SCRIPT = String.raw`(el) => {
  const TEXT_MAX = ${TEXT_MAX}, REGION_TEXT_MAX = ${REGION_TEXT_MAX}, NODES = ${STRUCTURE_NODES}
  const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n)
  const IMPLICIT = { a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', summary: 'button', nav: 'navigation',
    main: 'main', form: 'form', img: 'img', ul: 'list', ol: 'list', li: 'listitem', table: 'table', dialog: 'dialog',
    header: 'banner', footer: 'contentinfo', aside: 'complementary', section: 'region', article: 'article',
    h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading' }
  const INPUT = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider',
    number: 'spinbutton', search: 'searchbox', file: 'button' }
  const roleOf = (n) => {
    const r = n.getAttribute && n.getAttribute('role')
    if (r) return r.split(/\s+/)[0]
    const t = n.tagName.toLowerCase()
    if (t === 'input') return INPUT[(n.getAttribute('type') || 'text').toLowerCase()] || 'textbox'
    return IMPLICIT[t] || ''
  }
  const shown = (n) => {
    const cs = getComputedStyle(n)
    return cs.display !== 'none' && cs.visibility !== 'hidden'
  }
  const textOf = (n) => {
    const t = n.tagName.toLowerCase()
    if (t === 'input' || t === 'textarea') return clip(n.type === 'password' ? '' : (n.value || ''), TEXT_MAX)
    if (t === 'select') return clip(n.selectedOptions && n.selectedOptions[0] ? n.selectedOptions[0].textContent : '', TEXT_MAX)
    return clip(n.innerText !== undefined ? n.innerText : n.textContent, TEXT_MAX)
  }
  const nameOf = (n) => {
    const aria = n.getAttribute('aria-label')
    if (aria) return clip(aria, 120)
    const by = n.getAttribute('aria-labelledby')
    if (by) return clip(by.split(/\s+/).map((id) => { const x = document.getElementById(id); return x ? x.textContent : '' }).join(' '), 120)
    if (n.labels && n.labels.length > 0) return clip(n.labels[0].textContent, 120)
    const alt = n.getAttribute('alt') || n.getAttribute('title') || n.getAttribute('placeholder')
    if (alt) return clip(alt, 120)
    const r = roleOf(n)
    if (r === 'button' || r === 'link' || r === 'heading' || r === 'tab' || r === 'menuitem' || r === 'option' || r === 'checkbox' || r === 'radio') return textOf(n)
    return ''
  }
  const REGION = 'form,section,nav,dialog,main,article,aside,header,footer,[role=region],[role=dialog],[role=form],[role=navigation],[role=toolbar],fieldset,table,ul,ol'
  let region = el.parentElement && el !== document.body && el !== document.documentElement ? el.closest(REGION) || el.parentElement : el
  if (region === el && el.parentElement && el !== document.body && el !== document.documentElement) region = el.parentElement
  if (!region) region = el
  const box = (n) => { const r = n.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } }
  let count = 0
  const skeleton = (n, depth) => {
    if (count >= NODES || !shown(n)) return ''
    const t = n.tagName.toLowerCase()
    if (t === 'script' || t === 'style' || t === 'noscript' || t === 'template' || t === 'svg' || t === 'formrec-overlay') return ''
    count++
    const role = roleOf(n)
    const label = t + (role && role !== IMPLICIT[t] ? '[' + role + ']' : '')
    if (depth >= 4) return label
    const kids = []
    for (const c of Array.from(n.children)) { const s = skeleton(c, depth + 1); if (s) kids.push(s) }
    return kids.length ? label + '(' + kids.join(',') + ')' : label
  }
  return {
    tag: el.tagName.toLowerCase(),
    role: roleOf(el),
    name: nameOf(el),
    text: textOf(el),
    regionTag: region.tagName.toLowerCase(),
    regionText: clip(region.innerText !== undefined ? region.innerText : region.textContent, REGION_TEXT_MAX),
    structure: skeleton(region, 0),
    box: box(el),
    regionBox: box(region),
  }
}`

/**
 * The script as a function Playwright can send: it serializes a function from its source text, and treats a string as
 * an expression to evaluate (which would only make the function, not call it).
 */
export function scriptFunction<A, R>(script: string): (arg: A) => R {
  return new Function(`return (${script})`)() as (arg: A) => R
}

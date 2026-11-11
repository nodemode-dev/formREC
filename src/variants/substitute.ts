/**
 * Variables in a walkthrough, replaced on a copy before a variant is recorded. A value is untrusted text: it is only
 * ever pasted into a string (never evaluated, never expanded again), is capped in length, may not hold a control
 * character, and may not hold a line break where the string is a title, an address or a target. A variable in a
 * secret field is refused, and every address the copy opens must still resolve to http or https. The result is parsed
 * again, so every limit of the format (a title's 120 characters, a step's 10,000) holds after the values are in.
 */
import { parseWalkthrough, type Action, type Step, type Target, type Walkthrough } from '../model/walkthrough.js'
import { resolveUrl } from '../runner/locate.js'

export const VALUE_MAX = 500
export const MAX_VARIANTS = 50

const REF = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}/g
const HAS_REF = /\{\{/
const LINE_BREAK = /[\r\n\u{2028}\u{2029}]/u
const CONTROL = /[\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1f}\u{7f}]/u

export type Values = Readonly<Record<string, string>>

export class VariantError extends Error {}

/** A value as text: strings, numbers and booleans only; anything else (an object, null) is refused. */
export function valueText(name: string, raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw === 'boolean') return String(raw)
  throw new VariantError(`the value of ${name} must be text, a number or true or false`)
}

/** What is wrong with one value, or undefined. */
export function badValue(name: string, value: string): string | undefined {
  if ([...value].length > VALUE_MAX) return `the value of ${name} is longer than ${VALUE_MAX} characters`
  if (CONTROL.test(value)) return `the value of ${name} holds a control character`
  return undefined
}

type Kind = 'line' | 'text'

function expand(text: string, values: ReadonlyMap<string, string>, kind: Kind, where: string): string {
  return text.replace(REF, (_m, name: string) => {
    const value = values.get(name)
    if (value === undefined) throw new VariantError(`${where} uses {{${name}}}, which the walkthrough does not declare`)
    if (kind === 'line' && LINE_BREAK.test(value)) throw new VariantError(`the value of ${name} has a line break, and ${where} is one line`)
    return value
  })
}

function target(t: Target, v: ReadonlyMap<string, string>, where: string): Target {
  return {
    ...t,
    ...(t.text !== undefined ? { text: expand(t.text, v, 'line', where) } : {}),
    ...(t.name !== undefined ? { name: expand(t.name, v, 'line', where) } : {}),
    ...(t.label !== undefined ? { label: expand(t.label, v, 'line', where) } : {}),
    ...(t.placeholder !== undefined ? { placeholder: expand(t.placeholder, v, 'line', where) } : {}),
  }
}

function action(a: Action, v: ReadonlyMap<string, string>, where: string): Action {
  const line = (s: string): string => expand(s, v, 'line', where)
  switch (a.kind) {
    case 'goto':
      return { ...a, url: line(a.url) }
    case 'click':
    case 'dblclick':
    case 'hover':
    case 'check':
    case 'uncheck':
    case 'upload':
      return { ...a, target: target(a.target, v, where) }
    case 'drag':
      return { ...a, target: target(a.target, v, where), to: target(a.to, v, where) }
    case 'fill':
      return { ...a, target: target(a.target, v, where), ...(a.value !== undefined ? { value: expand(a.value, v, 'text', where) } : {}) }
    case 'select':
      return {
        ...a,
        target: target(a.target, v, where),
        ...(a.value !== undefined ? { value: line(a.value) } : {}),
        ...(a.label !== undefined ? { label: line(a.label) } : {}),
        ...(a.values ? { values: a.values.map(line) } : {}),
      }
    case 'type':
      return { ...a, text: expand(a.text, v, 'text', where) }
    case 'waitFor':
      return {
        ...a,
        ...(a.target ? { target: target(a.target, v, where) } : {}),
        ...(a.text !== undefined ? { text: line(a.text) } : {}),
        ...(a.url !== undefined ? { url: line(a.url) } : {}),
      }
    case 'dialog':
      return { ...a, ...(a.promptText !== undefined ? { promptText: expand(a.promptText, v, 'text', where) } : {}) }
    case 'press':
    case 'scroll':
    case 'wait':
    case 'tab':
    case 'back':
    case 'forward':
    case 'reload':
      return a
  }
}

function step(s: Step, v: ReadonlyMap<string, string>): Step {
  const where = `step ${s.id}`
  return {
    ...s,
    title: expand(s.title, v, 'line', where),
    say: expand(s.say, v, 'text', where),
    ...(s.action ? { action: action(s.action, v, where) } : {}),
    ...(s.highlight ? { highlight: target(s.highlight, v, where) } : {}),
  }
}

/** A variable may not appear where a secret or a sign-in is named: those never come from a value set. */
export function refuseVariablesInSecrets(walk: Walkthrough): void {
  const fields: [string, string | undefined][] = []
  walk.steps.forEach((s) => {
    if (s.action?.kind === 'fill') fields.push([`step ${s.id} secret`, s.action.secret])
  })
  const auth = walk.auth
  if (auth) {
    fields.push(['auth.state', auth.state], ['auth.basic.username', auth.basic?.username], ['auth.basic.password', auth.basic?.password.secret])
    for (const [name, ref] of Object.entries(auth.headers ?? {})) fields.push([`auth.headers.${name}`, ref.secret])
    for (const c of auth.cookies ?? []) fields.push([`auth cookie ${c.name}`, c.value.secret])
  }
  for (const [where, text] of fields) {
    if (text !== undefined && HAS_REF.test(text)) throw new VariantError(`a variable cannot be used in a secret or sign-in field (${where})`)
  }
}

/** The values a variant takes: the declared defaults, then the ones given; names that are not declared are refused. */
export function resolveValues(walk: Walkthrough, given: Readonly<Record<string, unknown>>): Map<string, string> {
  const declared = new Map((walk.variables ?? []).map((v) => [v.name, v]))
  const out = new Map<string, string>()
  for (const [name, raw] of Object.entries(given)) {
    if (!declared.has(name)) throw new VariantError(`${name} is not a variable of this walkthrough (declared: ${[...declared.keys()].join(', ') || 'none'})`)
    const text = valueText(name, raw)
    const bad = badValue(name, text)
    if (bad) throw new VariantError(bad)
    out.set(name, text)
  }
  for (const v of declared.values()) {
    if (out.has(v.name)) continue
    if (v.default === undefined) throw new VariantError(`${v.name} has no value and no default`)
    out.set(v.name, v.default)
  }
  return out
}

/**
 * Every address the copy opens resolves under the walkthrough's rules (http and https only). A relative address of
 * the template that holds a variable stays on the base address's site: a value cannot send a signed-in tour elsewhere.
 */
function checkAddresses(template: Walkthrough, copy: Walkthrough): void {
  copy.steps.forEach((s, i) => {
    if (s.action?.kind !== 'goto') return
    const resolved = new URL(resolveUrl(s.action.url, copy.baseUrl))
    const was = template.steps[i]?.action
    const written = was?.kind === 'goto' ? was.url : ''
    const relative = !/^([A-Za-z][A-Za-z0-9+.-]*:|\/\/)/.test(written.trim())
    if (copy.baseUrl && relative && HAS_REF.test(written) && resolved.origin !== new URL(copy.baseUrl).origin) {
      throw new VariantError(`step ${s.id} would open ${resolved.origin}, which is not the walkthrough's site ${new URL(copy.baseUrl).origin}`)
    }
    // An absolute address keeps its site: no variable in the scheme or host part, and the result stays on it.
    const site = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\\]*/.exec(written.trim())?.[0]
    if (!relative && HAS_REF.test(written)) {
      if (!site || HAS_REF.test(site)) throw new VariantError(`step ${s.id}: a variable cannot be in the scheme or site of an address`)
      if (resolved.origin !== new URL(site).origin) throw new VariantError(`step ${s.id} would open ${resolved.origin}, which is not ${new URL(site).origin}`)
    }
  })
}

export interface Substituted {
  /** The walkthrough with the values in and no `variables` list. */
  walkthrough: Walkthrough
  /** Every variable's value, defaults included, private ones too. */
  values: ReadonlyMap<string, string>
  /** The values that may be kept and shown: the ones not marked private. */
  publicValues: Record<string, string>
  /** The private values, to keep out of anything said back (never kept). */
  privateValues: string[]
}

/** A copy of walk with the values in. The walkthrough passed in is not changed. */
export function substitute(walk: Walkthrough, given: Readonly<Record<string, unknown>>): Substituted {
  refuseVariablesInSecrets(walk)
  const values = resolveValues(walk, given)
  const { variables, ...rest } = walk
  const copy = {
    ...rest,
    title: expand(walk.title, values, 'line', 'the title'),
    summary: expand(walk.summary, values, 'text', 'the summary'),
    ...(walk.goal !== undefined ? { goal: expand(walk.goal, values, 'text', 'the goal') } : {}),
    steps: walk.steps.map((s) => step(s, values)),
  }
  const parsed = parseWalkthrough(copy)
  if (!parsed.ok) throw new VariantError(`the walkthrough with these values is not valid:\n${parsed.errors.join('\n')}`)
  checkAddresses(walk, parsed.walkthrough)
  const priv = new Set((variables ?? []).filter((v) => v.private).map((v) => v.name))
  return {
    walkthrough: parsed.walkthrough,
    values,
    publicValues: Object.fromEntries([...values].filter(([name]) => !priv.has(name))),
    privateValues: [...values].filter(([name]) => priv.has(name)).map(([, value]) => value),
  }
}

/** The walkthrough recorded as it stands: every variable at its default (an error when one has none). */
export function withDefaults(walk: Walkthrough): Walkthrough {
  return walk.variables && walk.variables.length > 0 ? substitute(walk, {}).walkthrough : walk
}

/**
 * SCIM filters (RFC 7644 section 3.4.2.2): attribute operators eq, ne, co, sw, ew, gt, ge, lt, le and pr, the logical
 * operators and, or and not, and parentheses, with the precedence the RFC gives (grouping, not, and, or). Attribute
 * names and operators are case-insensitive; string comparison is case-insensitive except for id and externalId (which
 * the schema declares case-exact). A filter that does not parse, or uses an operator an attribute cannot, raises
 * ScimError(400, invalidFilter). Valued sub-attribute paths such as emails.value are looked up in a flat getter.
 */
import { ScimError } from './store.js'

export type Value = string | number | boolean | null
/** The values an attribute has on a resource (a list for multi-valued attributes), by lower-case attribute path. */
export type Getter = (attr: string) => Value[] | undefined

type Node =
  | { t: 'cmp'; attr: string; op: string; value?: Value }
  | { t: 'and' | 'or'; a: Node; b: Node }
  | { t: 'not'; a: Node }

const OPS = new Set(['eq', 'ne', 'co', 'sw', 'ew', 'gt', 'ge', 'lt', 'le', 'pr'])
const EXACT = new Set(['id', 'externalid'])
const bad = (detail: string): ScimError => new ScimError(400, 'invalidFilter', detail)

function tokenize(input: string): string[] {
  const out: string[] = []
  const re = /\s*(?:(\()|(\))|("(?:[^"\\]|\\.)*")|([^\s()"]+))/y
  let pos = 0
  while (pos < input.length) {
    re.lastIndex = pos
    const m = re.exec(input)
    if (!m) {
      if (input.slice(pos).trim() === '') break
      throw bad('the filter has text it cannot read')
    }
    out.push(m[1] ?? m[2] ?? m[3] ?? m[4]!)
    pos = re.lastIndex
  }
  return out
}

function literal(token: string): Value {
  if (token.startsWith('"')) {
    try {
      return JSON.parse(token) as string
    } catch {
      throw bad('a quoted value in the filter is not valid')
    }
  }
  if (token === 'true') return true
  if (token === 'false') return false
  if (token === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token)
  throw bad(`"${token.slice(0, 30)}" is not a value; strings are in double quotes`)
}

export function parseFilter(input: string): Node {
  if (input.length > 1000) throw bad('the filter is too long')
  const tokens = tokenize(input)
  let i = 0
  const peek = (): string | undefined => tokens[i]
  const lower = (): string | undefined => tokens[i]?.toLowerCase()
  const or = (): Node => {
    let left = and()
    while (lower() === 'or') {
      i += 1
      left = { t: 'or', a: left, b: and() }
    }
    return left
  }
  const and = (): Node => {
    let left = unary()
    while (lower() === 'and') {
      i += 1
      left = { t: 'and', a: left, b: unary() }
    }
    return left
  }
  const unary = (): Node => {
    if (lower() === 'not') {
      i += 1
      if (peek() !== '(') throw bad('"not" needs a parenthesis')
      return { t: 'not', a: unary() }
    }
    if (peek() === '(') {
      i += 1
      const inner = or()
      if (peek() !== ')') throw bad('a parenthesis is not closed')
      i += 1
      return inner
    }
    const attr = peek()
    if (attr === undefined || attr.startsWith('"') || attr === ')') throw bad('an attribute name was expected')
    i += 1
    const op = lower()
    if (op === undefined || !OPS.has(op)) throw bad(`"${(tokens[i] ?? '').slice(0, 20)}" is not a comparison operator`)
    i += 1
    if (op === 'pr') return { t: 'cmp', attr: attr.toLowerCase(), op }
    const raw = peek()
    if (raw === undefined) throw bad('a value was expected')
    i += 1
    return { t: 'cmp', attr: attr.toLowerCase(), op, value: literal(raw) }
  }
  const tree = or()
  if (i < tokens.length) throw bad('the filter has more than it can read')
  return tree
}

function compare(node: Extract<Node, { t: 'cmp' }>, values: Value[] | undefined): boolean {
  const have = (values ?? []).filter((v) => v !== null && v !== '')
  if (node.op === 'pr') return have.length > 0
  const want = node.value ?? null
  const fold = !EXACT.has(node.attr.split('.')[0]!.replace(/^.*:/, ''))
  const norm = (v: Value): Value => (fold && typeof v === 'string' ? v.toLowerCase() : v)
  const target = norm(want)
  const test = (v: Value): boolean => {
    const a = norm(v)
    switch (node.op) {
      case 'eq': return a === target
      case 'ne': return a !== target
      case 'co': return typeof a === 'string' && typeof target === 'string' && a.includes(target)
      case 'sw': return typeof a === 'string' && typeof target === 'string' && a.startsWith(target)
      case 'ew': return typeof a === 'string' && typeof target === 'string' && a.endsWith(target)
      default: {
        if (typeof a === 'boolean' || typeof target === 'boolean') throw bad('greater and less than do not apply to a boolean')
        if (a === null || target === null) return false
        if (node.op === 'gt') return a > target
        if (node.op === 'ge') return a >= target
        if (node.op === 'lt') return a < target
        return a <= target
      }
    }
  }
  if (node.op === 'ne') return have.every(test)
  return have.some(test)
}

export function evaluate(node: Node, get: Getter): boolean {
  switch (node.t) {
    case 'cmp': return compare(node, get(node.attr.replace(/^urn:[^\s]*:(user|group):/i, '')))
    case 'and': return evaluate(node.a, get) && evaluate(node.b, get)
    case 'or': return evaluate(node.a, get) || evaluate(node.b, get)
    case 'not': return !evaluate(node.a, get)
  }
}

/** A filter as a predicate (parsed once; an unknown attribute never matches). */
export function filterWith(input: string | null | undefined, known: ReadonlySet<string>): ((get: Getter) => boolean) | undefined {
  if (!input) return undefined
  const tree = parseFilter(input)
  const check = (n: Node): void => {
    if (n.t === 'cmp') {
      const a = n.attr.replace(/^urn:[^\s]*:(user|group):/i, '')
      if (!known.has(a)) throw bad(`the attribute "${n.attr.slice(0, 60)}" cannot be filtered on`)
    } else if (n.t === 'not') check(n.a)
    else {
      check(n.a)
      check(n.b)
    }
  }
  check(tree)
  return (get) => evaluate(tree, get)
}

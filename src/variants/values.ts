/**
 * The value sets a variants run takes, from JSON or CSV text (a file the person named, or text an agent passed).
 *
 * JSON: an array of sets, or { "variants": [...] }; a set is { "name": "value", ... } or { "values": { ... } }.
 *   Values are text, numbers or true and false.
 * CSV: the first row names the variables, one row per variant; quotes may hold commas, quotes ("") and line breaks;
 *   an empty cell means the variable's default.
 * At most 50 sets; the text is untrusted and is only ever parsed, never evaluated.
 */
import { MAX_VARIANTS, valueText, VariantError } from './substitute.js'

export type ValueSet = Record<string, string>

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
export const VALUES_MAX_BYTES = 1024 * 1024

function fromObject(entry: unknown, at: number): ValueSet {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new VariantError(`variant ${at + 1} must be an object of values`)
  const record = entry as Record<string, unknown>
  const inner = record['values']
  const source = inner !== null && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : record
  const out: ValueSet = {}
  for (const [name, raw] of Object.entries(source)) {
    if (!NAME.test(name)) throw new VariantError(`variant ${at + 1}: ${name} is not a variable name`)
    if (raw === null || raw === undefined) continue
    out[name] = valueText(name, raw)
  }
  return out
}

export function parseJsonValues(text: string): ValueSet[] {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new VariantError('the values are not valid JSON')
  }
  const list = Array.isArray(json) ? json : json !== null && typeof json === 'object' && Array.isArray((json as { variants?: unknown }).variants) ? (json as { variants: unknown[] }).variants : undefined
  if (!list) throw new VariantError('the values must be an array of value sets, or { "variants": [...] }')
  return finish(list.map(fromObject))
}

/** RFC 4180 style rows. */
function csvRows(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let touched = false
  const endCell = (): void => {
    row.push(cell)
    cell = ''
  }
  const endRow = (): void => {
    endCell()
    if (row.some((c) => c !== '') || touched) rows.push(row)
    row = []
    touched = false
  }
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"'
        i += 1
      } else if (c === '"') quoted = false
      else cell += c
      continue
    }
    if (c === '"' && cell === '') {
      quoted = true
      touched = true
    } else if (c === ',') {
      endCell()
      touched = true
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1
      endRow()
    } else cell += c
  }
  if (quoted) throw new VariantError('the CSV has a quote that never closes')
  if (cell !== '' || row.length > 0) endRow()
  return rows
}

export function parseCsvValues(text: string): ValueSet[] {
  const rows = csvRows(text.replace(/^﻿/, ''))
  const header = rows.shift()
  if (!header) throw new VariantError('the CSV is empty')
  const names = header.map((h) => h.trim())
  for (const n of names) if (!NAME.test(n)) throw new VariantError(`the CSV header ${JSON.stringify(n.slice(0, 40))} is not a variable name`)
  if (new Set(names).size !== names.length) throw new VariantError('the CSV header names a variable twice')
  const sets = rows.map((cells, at) => {
    if (cells.length !== names.length) throw new VariantError(`CSV row ${at + 2} has ${cells.length} cells, the header has ${names.length}`)
    const set: ValueSet = {}
    names.forEach((n, i) => {
      if (cells[i] !== '') set[n] = cells[i]!
    })
    return set
  })
  return finish(sets)
}

function finish(sets: ValueSet[]): ValueSet[] {
  if (sets.length === 0) throw new VariantError('there are no value sets to record')
  if (sets.length > MAX_VARIANTS) throw new VariantError(`${sets.length} variants asked for; a call records at most ${MAX_VARIANTS}`)
  return sets
}

/** JSON when the text starts with [ or {, else CSV. */
export function parseValues(text: string): ValueSet[] {
  const head = text.replace(/^﻿/, '').trimStart()[0]
  return head === '[' || head === '{' ? parseJsonValues(text) : parseCsvValues(text)
}

/** Value sets given inline by an agent or a client: an array of sets, or text in either format. */
export function valuesFrom(input: unknown): ValueSet[] {
  if (typeof input === 'string') return parseValues(input)
  if (Array.isArray(input)) return finish(input.map(fromObject))
  throw new VariantError('pass values as an array of value sets, or as JSON or CSV text')
}

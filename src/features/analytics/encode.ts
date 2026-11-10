/**
 * Rows as files and as warehouse payloads. CSV follows RFC 4180: CRLF, quotes doubled. Two flavours: `sheet` (files a
 * person may open in a spreadsheet: a text cell that begins with = + - @ is defused with a leading apostrophe, and a
 * null and an empty string both print as nothing) and `load` (what PostgreSQL COPY reads: no defusing, a null prints as
 * nothing and an empty string as "", so the two stay apart). NDJSON is one JSON object per line, columns in schema
 * order, nulls as null, timestamps as ISO 8601 strings.
 */
import type { Row, TableSpec, Value } from './schema.js'

export type CsvFlavour = 'sheet' | 'load'

function cell(value: Value | undefined, text: boolean, flavour: CsvFlavour): string {
  if (value === null || value === undefined) return ''
  let s = typeof value === 'string' ? value : String(value)
  if (flavour === 'sheet' && text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  if (s === '' && flavour === 'load') return '""'
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function csvLine(spec: TableSpec, row: Row, flavour: CsvFlavour): string {
  return `${spec.columns.map((c) => cell(row[c.name], c.type === 'text', flavour)).join(',')}\r\n`
}

export function csvHeader(spec: TableSpec): string {
  return `${spec.columns.map((c) => c.name).join(',')}\r\n`
}

export function toCsv(spec: TableSpec, rows: readonly Row[], flavour: CsvFlavour = 'sheet', header = true): string {
  return (header ? csvHeader(spec) : '') + rows.map((r) => csvLine(spec, r, flavour)).join('')
}

export function ndjsonLine(spec: TableSpec, row: Row): string {
  const out: Row = {}
  for (const c of spec.columns) out[c.name] = row[c.name] ?? null
  return `${JSON.stringify(out)}\n`
}

export function toNdjson(spec: TableSpec, rows: readonly Row[]): string {
  return rows.map((r) => ndjsonLine(spec, r)).join('')
}

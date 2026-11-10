/**
 * Incremental cursors. A fact row is exported when its `updated_at` is later than the cursor's `after`, or equal to it
 * and not among `ids` (the keys already exported at exactly that instant), so two rows written in the same millisecond
 * are never lost between two runs and never sent twice. The cursor moves only after a destination took the rows.
 */
import type { Row, TableSpec } from './schema.js'

export interface Cursor {
  after: string
  ids: string[]
}

export const START: Cursor = { after: '', ids: [] }

export function keyOf(spec: TableSpec, row: Row): string {
  return spec.key.map((k) => String(row[k] ?? '')).join('\u001f')
}

/** The rows a cursor has not seen, oldest change first. */
export function since(spec: TableSpec, rows: readonly Row[], cursor: Cursor = START): Row[] {
  const seen = new Set(cursor.ids)
  return rows
    .filter((r) => {
      const at = String(r['updated_at'] ?? '')
      return at > cursor.after || (at === cursor.after && !seen.has(keyOf(spec, r)))
    })
    .sort((a, b) => String(a['updated_at']).localeCompare(String(b['updated_at'])) || keyOf(spec, a).localeCompare(keyOf(spec, b)))
}

/** The cursor after `sent` rows were taken (they came from `since`, so the first is the oldest). */
export function advance(spec: TableSpec, cursor: Cursor, sent: readonly Row[]): Cursor {
  if (sent.length === 0) return cursor
  const last = String(sent[sent.length - 1]!['updated_at'])
  const ids = sent.filter((r) => String(r['updated_at']) === last).map((r) => keyOf(spec, r))
  return last === cursor.after ? { after: last, ids: [...new Set([...cursor.ids, ...ids])] } : { after: last, ids }
}

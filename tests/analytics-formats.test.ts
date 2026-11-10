/**
 * The file shapes (CSV and NDJSON) and the incremental cursors, on rows built by hand so every edge is exact: quoting,
 * formula defusing, nulls against empty strings, column order, rows that share an instant, rows that change, and the
 * SCRAM-SHA-256 proof against the RFC 7677 test vector.
 */
import { describe, expect, it } from 'vitest'
import { advance, since, START } from '../src/features/analytics/cursor.js'
import { csvHeader, csvLine, toCsv, toNdjson } from '../src/features/analytics/encode.js'
import { Scram } from '../src/features/analytics/pg.js'
import { tableSpec, type Row } from '../src/features/analytics/schema.js'

const comments = tableSpec('fact_comments')
const row = (id: string, at: string, over: Row = {}): Row => ({
  comment_id: id, recording_id: 'r1', parent_id: null, author_id: 'v-x', author_name: 'Ana', body: 'hello', at_ms: 1500, has_recorded_reply: false, mentions: 0,
  resolved: false, resolved_at: null, created_at: at, edited_at: null, updated_at: at, ...over,
})

describe('CSV', () => {
  it('has the schema\'s columns in the schema\'s order, CRLF lines, and quotes what needs it', () => {
    expect(csvHeader(comments)).toBe('comment_id,recording_id,parent_id,author_id,author_name,body,at_ms,has_recorded_reply,mentions,resolved,resolved_at,created_at,edited_at,updated_at\r\n')
    const text = toCsv(comments, [row('c1', '2026-11-10T10:00:00.000Z', { body: 'a, "b"\nc' })])
    expect(text.split('\r\n')[1]).toBe('c1,r1,,v-x,Ana,"a, ""b""\nc",1500,false,0,false,,2026-11-10T10:00:00.000Z,,2026-11-10T10:00:00.000Z')
    expect(text.endsWith('\r\n')).toBe(true)
  })

  it('defuses spreadsheet formulas in text columns only, never in numbers', () => {
    const text = csvLine(comments, row('c1', '2026-11-10T10:00:00.000Z', { body: '=HYPERLINK("x")', author_name: '-1+1', at_ms: -5 }), 'sheet')
    expect(text).toContain(`"'=HYPERLINK(""x"")"`)
    expect(text).toContain(`'-1+1`)
    expect(text).toContain(',-5,')
  })

  it('in the load flavour keeps a null and an empty string apart (COPY reads an unquoted empty as NULL) and defuses nothing', () => {
    const line = csvLine(comments, row('c1', '2026-11-10T10:00:00.000Z', { body: '', author_name: '=x', parent_id: null }), 'load')
    expect(line).toBe('c1,r1,,v-x,=x,"",1500,false,0,false,,2026-11-10T10:00:00.000Z,,2026-11-10T10:00:00.000Z\r\n')
  })
})

describe('NDJSON', () => {
  it('is one object per line in column order, nulls as null, numbers and booleans typed', () => {
    const lines = toNdjson(comments, [row('c1', '2026-11-10T10:00:00.000Z'), row('c2', '2026-11-10T11:00:00.000Z', { resolved: true })]).split('\n')
    expect(lines).toHaveLength(3)
    const first = JSON.parse(lines[0]!)
    expect(Object.keys(first)).toEqual(comments.columns.map((c) => c.name))
    expect(first).toMatchObject({ comment_id: 'c1', parent_id: null, at_ms: 1500, resolved: false })
    expect(JSON.parse(lines[1]!).resolved).toBe(true)
  })
})

describe('incremental cursors', () => {
  const t1 = '2026-11-10T10:00:00.000Z'
  const t2 = '2026-11-10T11:00:00.000Z'

  it('a first run sends everything oldest first, the next sends nothing, and a changed row comes again', () => {
    const rows = [row('c2', t2), row('c1', t1)]
    const first = since(comments, rows)
    expect(first.map((r) => r['comment_id'])).toEqual(['c1', 'c2'])
    const cursor = advance(comments, START, first)
    expect(cursor).toEqual({ after: t2, ids: ['c2'] })
    expect(since(comments, rows, cursor)).toEqual([])
    const changed = [...rows.slice(1), row('c2', t2, { resolved: true, updated_at: '2026-11-10T12:00:00.000Z' })]
    const second = since(comments, changed, cursor)
    expect(second.map((r) => [r['comment_id'], r['resolved']])).toEqual([['c2', true]])
    expect(advance(comments, cursor, second).after).toBe('2026-11-10T12:00:00.000Z')
  })

  it('rows that share the cursor\'s instant are neither lost nor sent twice', () => {
    const a = row('a', t1)
    const first = since(comments, [a])
    const cursor = advance(comments, START, first)
    // b was written in the same millisecond, after the run read the file.
    const both = [a, row('b', t1)]
    const next = since(comments, both, cursor)
    expect(next.map((r) => r['comment_id'])).toEqual(['b'])
    const cursor2 = advance(comments, cursor, next)
    expect(cursor2).toEqual({ after: t1, ids: ['a', 'b'] })
    expect(since(comments, both, cursor2)).toEqual([])
  })

  it('an empty send leaves the cursor alone', () => {
    const cursor = { after: t1, ids: ['a'] }
    expect(advance(comments, cursor, [])).toBe(cursor)
  })
})

describe('SCRAM-SHA-256', () => {
  it('produces the client proof of RFC 7677 section 3 and accepts the server signature, and refuses a wrong one', () => {
    const scram = new Scram('pencil', 'rOprNGfwEbeRWgbNEkqO', 'user')
    expect(scram.first()).toBe('n,,n=user,r=rOprNGfwEbeRWgbNEkqO')
    const final = scram.final('r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096')
    expect(final).toBe('c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=')
    expect(() => scram.verify('v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=')).not.toThrow()
    expect(() => scram.verify('v=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')).toThrow(/bad SCRAM signature/)
  })

  it('refuses a server nonce that does not extend ours', () => {
    const scram = new Scram('pencil', 'abc')
    scram.first()
    expect(() => scram.final('r=xyz,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096')).toThrow(/nonce/)
  })
})

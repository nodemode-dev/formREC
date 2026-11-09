import { describe, expect, it } from 'vitest'
import { parseAnchorText } from '../src/model/anchor-text.js'
import { PersonRecordingSchema, markSpans, stepIdFor } from '../src/model/person.js'

describe('parseAnchorText', () => {
  it('reads paths, lines, ranges, symbols and notes', () => {
    expect(parseAnchorText('src/a.ts')).toEqual({ path: 'src/a.ts' })
    expect(parseAnchorText('src/a.ts:12')).toEqual({ path: 'src/a.ts', line: 12 })
    expect(parseAnchorText(' src/a.ts:12-30 ')).toEqual({ path: 'src/a.ts', line: 12, endLine: 30 })
    expect(parseAnchorText('src/a.ts#handleSave -- saves the form')).toEqual({ path: 'src/a.ts', symbol: 'handleSave', note: 'saves the form' })
  })

  it('refuses nonsense', () => {
    for (const bad of ['', ':12', 'a.ts:0', 'a.ts:9-3', 'a.ts#1x', 'a.ts:x']) expect(parseAnchorText(bad), bad).toBeUndefined()
  })
})

describe('person recordings', () => {
  it('turns typed anchors into objects and refuses bad ones', () => {
    const ok = PersonRecordingSchema.parse({ title: 'T', durationMs: 10, marks: [{ title: 'm', atMs: 0, code: ['a.ts:3', { path: 'b.ts' }] }] })
    expect(ok.marks[0]?.code).toEqual([{ path: 'a.ts', line: 3 }, { path: 'b.ts' }])
    expect(PersonRecordingSchema.safeParse({ title: 'T', durationMs: 10, marks: [{ title: 'm', atMs: 0, code: [':x'] }] }).success).toBe(false)
  })

  it('spans marks to the next mark, sorted and clamped', () => {
    const rec = PersonRecordingSchema.parse({
      title: 'T', durationMs: 10_000,
      marks: [{ title: 'b', atMs: 4000 }, { title: 'a', atMs: 1000 }, { title: 'late', atMs: 12_000 }],
    })
    const spans = markSpans(rec)
    expect(spans.map((s) => [s.mark.title, s.startMs, s.endMs])).toEqual([['a', 1000, 4000], ['b', 4000, 10_000], ['late', 10_000, 10_000]])
    expect(stepIdFor(spans[1]!)).toBe('mark-2')
  })

  it('makes one chapter for a recording without marks', () => {
    const spans = markSpans(PersonRecordingSchema.parse({ title: 'Whole', summary: 'S', durationMs: 5000 }))
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ startMs: 0, endMs: 5000, mark: { title: 'Whole', say: 'S' } })
  })
})

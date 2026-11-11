/**
 * Item 1 of the 0.4.0 wiring fixes: the lines share's own appendEvent writes are what engage's insights and first-view
 * notifications read. No hand-written lines: every event here goes through src/features/share/store.ts appendEvent
 * (and the share index through saveShare).
 */
import { describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { appendEvent, saveShare } from '../src/features/share/store.js'
import { EngageStore } from '../src/features/engage/store.js'
import { computeInsights } from '../src/features/engage/insights.js'
import { scanShareEvents } from '../src/features/engage/hub.js'
import { tempDir } from './helpers.js'

async function setup() {
  const lib = new Library(await tempDir('formrec-engage-share-'))
  const id = 'wire-2026-11-10-abc123'
  await lib.prepare(id)
  await writeFile(path.join(lib.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]))
  await lib.save({ formrec: 1, id, title: 'Wire tour', summary: '', source: 'person', createdAt: '2026-11-10T09:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 20_000, chapters: [] })
  const share = await saveShare(lib, id, { privacy: 'link' }, 'person')
  return { lib, id, share }
}

describe('share events reach engage', () => {
  it('computeInsights counts views, completion, viewers and CTA clicks from appendEvent lines', async () => {
    const { lib, id, share } = await setup()
    const at = (s: number) => new Date(Date.UTC(2026, 10, 10, 10, 0, s)).toISOString()
    const ev = (type: 'view' | 'play' | 'progress' | 'complete' | 'cta' | 'seek', visit: string, atMs: number, s: number, extra: Record<string, unknown> = {}) =>
      appendEvent(lib, id, { type, atMs, visit, ts: at(s), shareId: share.shareId, ...extra })
    // A gated viewer who watched it all and clicked a CTA.
    await ev('view', 'visitAAAA1111', 0, 0, { email: 'ana@example.com' })
    await ev('play', 'visitAAAA1111', 0, 1, { email: 'ana@example.com' })
    await ev('progress', 'visitAAAA1111', 10_000, 11, { email: 'ana@example.com', percent: 50 })
    await ev('cta', 'visitAAAA1111', 12_000, 13, { email: 'ana@example.com', label: 'Book a call' })
    await ev('complete', 'visitAAAA1111', 20_000, 21, { email: 'ana@example.com', percent: 100 })
    // An anonymous viewer who stopped at 6 s; a seek alone says nothing about what was watched.
    await ev('view', 'visitBBBB2222', 0, 30)
    await ev('play', 'visitBBBB2222', 0, 30)
    await ev('seek', 'visitBBBB2222', 18_000, 31)
    await ev('progress', 'visitBBBB2222', 6000, 37, { percent: 25 })

    const store = new EngageStore(lib, lib.dataDir)
    const events = await store.shareEvents(id)
    expect(events.length).toBe(8)
    expect(events.every((e) => e.recordingId === id)).toBe(true)
    const ins = computeInsights({ recordingId: id, durationMs: 20_000, share: events })
    expect(ins.views).toBe(2)
    expect(ins.uniqueViewers).toBe(2)
    expect(ins.completionRate).toBeCloseTo(0.5)
    expect(ins.ctaClicks).toBe(1)
    const ana = ins.viewers.find((v) => v.email === 'ana@example.com')
    expect(ana?.furthestPct).toBeGreaterThanOrEqual(95)
    expect(ins.viewers.find((v) => !v.email)?.furthestPct).toBeLessThan(50)
    expect(ins.firstViewAt).toBe(at(0))
  })

  it('the library-wide first-view scan finds the recording of each line (no fallback id)', async () => {
    const { lib, id, share } = await setup()
    await appendEvent(lib, id, { type: 'view', atMs: 0, visit: 'visitCCCC3333', ts: new Date().toISOString(), shareId: share.shareId, email: 'bo@example.com' })
    const store = new EngageStore(lib, lib.dataDir)
    expect(await scanShareEvents(store)).toBe(1)
    const { items } = await store.notifications()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'first-view', recordingId: id })
    expect(items[0]!.body).toContain('bo@example.com')
    // Once only.
    await appendEvent(lib, id, { type: 'view', atMs: 0, visit: 'visitDDDD4444', ts: new Date().toISOString(), shareId: share.shareId })
    expect(await scanShareEvents(store)).toBe(0)
  })
})

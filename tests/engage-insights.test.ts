/** Insights aggregation, the hub, CSV and the loopback routes (with a temp FORMREC_DATA and the token). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { computeInsights, csv, csvCell, hubInsights, recordingCsv, activityCsv } from '../src/features/engage/insights.js'
import { parseShareEvents } from '../src/features/engage/store.js'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const share = (lines: object[]) => parseShareEvents(lines.map((l) => JSON.stringify(l)).join('\n'))

describe('insights', () => {
  const events = share([
    // v1: Ann watches to the end and clicks the CTA.
    { type: 'start', at: '2026-11-08T10:00:00Z', recordingId: 'r', viewId: 'v1', email: 'ann@example.com', name: 'Ann' },
    ...[5, 10, 15, 20, 25, 30, 35].map((s) => ({ type: 'progress', at: `2026-11-08T10:00:${String(s).padStart(2, '0')}Z`, recordingId: 'r', viewId: 'v1', email: 'ann@example.com', positionMs: s * 1000 })),
    { type: 'completed', at: '2026-11-08T10:00:40Z', recordingId: 'r', viewId: 'v1', email: 'ann@example.com', positionMs: 40_000 },
    { type: 'cta_click', at: '2026-11-08T10:00:41Z', recordingId: 'r', viewId: 'v1', email: 'ann@example.com', ctaId: 'cta-1' },
    // v2: anonymous, 10 s then leaves.
    { type: 'view-started', t: Date.parse('2026-11-09T10:00:00Z'), recordingId: 'r', viewId: 'v2', viewerId: 'anon-1' },
    { type: 'progress', t: Date.parse('2026-11-09T10:00:05Z'), recordingId: 'r', viewId: 'v2', viewerId: 'anon-1', positionMs: 5000 },
    { type: 'progress', t: Date.parse('2026-11-09T10:00:10Z'), recordingId: 'r', viewId: 'v2', viewerId: 'anon-1', positionMs: 10_000 },
    // v3: Ann again, 2 s only: not a view.
    { type: 'start', at: '2026-11-09T11:00:00Z', recordingId: 'r', viewId: 'v3', email: 'ANN@example.com', positionMs: 0 },
    { type: 'progress', at: '2026-11-09T11:00:02Z', recordingId: 'r', viewId: 'v3', email: 'ann@example.com', positionMs: 2000 },
    // Another recording, an unknown type, and a line without a time are ignored.
    { type: 'start', at: '2026-11-09T11:00:00Z', recordingId: 'other', viewId: 'x' },
    { type: 'pause', at: '2026-11-09T11:00:00Z', recordingId: 'r', viewId: 'v9' },
    { type: 'start', recordingId: 'r', viewId: 'v8' },
  ])

  it('counts views, viewers, completion, watch time, CTA rate and a heatmap', () => {
    const ins = computeInsights({ recordingId: 'r', durationMs: 40_000, share: events, buckets: 4 })
    expect(ins.views).toBe(2)
    expect(ins.uniqueViewers).toBe(2)
    expect(ins.completionRate).toBe(0.5)
    expect(ins.avgWatchMs).toBe(25_000)
    expect(ins.avgWatchPct).toBe(63)
    expect(ins.ctaClicks).toBe(1)
    expect(ins.ctaClickRate).toBe(0.5)
    expect(ins.heatmap).toEqual([2, 2, 1, 1])
    const ann = ins.viewers.find((v) => v.email === 'ann@example.com')!
    expect(ann).toMatchObject({ name: 'Ann', views: 1, furthestPct: 100, ctaClicks: 1 })
    expect(ins.viewers.find((v) => v.name === 'Anonymous')?.furthestPct).toBe(25)
    expect(ins.byDay).toEqual({ '2026-11-08': 1, '2026-11-09': 1 })
  })

  it('leaves the owner\'s own plays out unless asked', () => {
    const plays = [
      { recordingId: 'r', viewerId: 'owner', viewId: 'l1', type: 'start' as const, positionMs: 0, at: '2026-11-09T12:00:00Z' },
      { recordingId: 'r', viewerId: 'owner', viewId: 'l1', type: 'progress' as const, positionMs: 8000, at: '2026-11-09T12:00:08Z' },
    ]
    expect(computeInsights({ recordingId: 'r', durationMs: 40_000, share: [], plays }).views).toBe(0)
    expect(computeInsights({ recordingId: 'r', durationMs: 40_000, share: [], plays, includeOwn: true }).viewers[0]).toMatchObject({ name: 'You', source: 'local' })
  })

  it('builds the hub: views by day, a spotlight, top viewers', () => {
    const ins = computeInsights({ recordingId: 'r', durationMs: 40_000, share: events })
    const none = computeInsights({ recordingId: 'q', durationMs: 1000, share: [] })
    const hub = hubInsights([
      { id: 'r', title: 'Tour', createdAt: '2026-11-07T09:00:00Z', insights: ins },
      { id: 'q', title: 'Quiet', createdAt: '2026-11-09T09:00:00Z', insights: none },
    ], new Date('2026-11-10T12:00:00Z'), 7)
    expect(hub.viewsByDay).toHaveLength(7)
    expect(hub.viewsByDay.find((d) => d.day === '2026-11-08')?.views).toBe(1)
    expect(hub.viewsByDay.find((d) => d.day === '2026-11-09')).toMatchObject({ views: 1, created: 1 })
    expect(hub.spotlight).toMatchObject({ id: 'r', views: 2 })
    expect(hub.totals).toMatchObject({ recordings: 2, views: 2, uniqueViewers: 2, avgCompletion: 0.5 })
    expect(hub.recordings.map((r) => r.recordingId)).toEqual(['r', 'q'])
  })

  it('writes CSV that a spreadsheet cannot run', () => {
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`)
    expect(csvCell('-1')).toBe("'-1")
    expect(csv(['a'], [[1], [undefined]])).toBe('a\r\n1\r\n\r\n')
    const ins = computeInsights({ recordingId: 'r', durationMs: 40_000, share: events })
    const lines = recordingCsv(ins).trim().split('\r\n')
    expect(lines[0]).toBe('viewer,email,views,furthest_percent,watch_seconds,cta_clicks,first_view,last_view,source')
    expect(lines).toHaveLength(3)
    const log = [
      { at: '2026-11-01T00:00:00Z', kind: 'comment' as const, actorId: 'owner', actorName: 'You', detail: 'early' },
      { at: '2026-11-05T00:00:00Z', kind: 'view' as const, actorId: 'owner', actorName: 'You', recordingId: 'r', detail: '' },
    ]
    expect(activityCsv(log, '2026-11-02', '2026-11-30').trim().split('\r\n')).toHaveLength(2)
  })
})

describe('engage routes', () => {
  const TOKEN = 'g'.repeat(40)
  let app: App
  let base: string
  let dataDir: string
  const call = async (p: string, method = 'GET', body?: unknown, raw?: Buffer) => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) })
    const type = res.headers.get('content-type') ?? ''
    return { status: res.status, type, disposition: res.headers.get('content-disposition'), body: type.includes('json') ? await res.json() : await res.text() }
  }
  beforeAll(async () => {
    dataDir = await tempDir('formrec-engage-routes-')
    app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    await app.features.library.save({ formrec: 1, id: 'route-rec', title: 'Routes', summary: '', source: 'person', createdAt: new Date().toISOString(), video: 'video.webm', durationMs: 30_000, chapters: [] })
  })
  afterAll(async () => { await app?.close() })

  it('needs the token', async () => {
    expect((await fetch(`${base}/api/engage/hub`)).status).toBe(401)
  })

  it('comments, reacts, reads insights and exports CSV as the owner', async () => {
    await call('/api/engage/settings', 'PATCH', { ownerName: 'Mack' })
    const c = await call('/api/engage/rec/route-rec/comments', 'POST', { text: 'First', atMs: 1200 })
    expect(c.status).toBe(201)
    expect(c.body).toMatchObject({ authorId: 'owner', authorName: 'Mack' })
    expect((await call('/api/engage/rec/route-rec/reactions', 'POST', { kind: 'idea', atMs: 2000 })).status).toBe(201)
    const state = await call('/api/engage/rec/route-rec/state')
    expect(state.body.comments).toHaveLength(1)
    expect(state.body.viewCount).toBe(0)
    await mkdir(path.join(dataDir, 'share'), { recursive: true })
    await writeFile(path.join(dataDir, 'share', 'share-events.jsonl'), `${JSON.stringify({ type: 'start', at: new Date().toISOString(), recordingId: 'route-rec', viewId: 'v1', name: 'Zed' })}\n${JSON.stringify({ type: 'progress', at: new Date().toISOString(), recordingId: 'route-rec', viewId: 'v1', positionMs: 9000 })}\n`)
    const ins = await call('/api/engage/rec/route-rec/insights')
    expect(ins.body).toMatchObject({ views: 1, uniqueViewers: 1 })
    const one = await call('/api/engage/rec/route-rec/insights/csv')
    expect(one.type).toContain('text/csv')
    expect(one.disposition).toContain('route-rec-viewers.csv')
    expect(one.body).toContain('Zed')
    const hub = await call('/api/engage/hub?days=30')
    expect(hub.body.totals).toMatchObject({ recordings: 1, views: 1 })
    expect((await call('/api/engage/hub/csv')).body).toContain('route-rec,Routes')
    const notes = await call('/api/engage/notifications')
    expect(notes.body.items.some((n: any) => n.kind === 'first-view')).toBe(true)
    expect((await call('/api/engage/notifications/read', 'POST', { all: true })).status).toBe(200)
    expect((await call('/api/engage/notifications')).body.unread).toBe(0)
    expect((await call('/api/engage/activity?from=bad')).status).toBe(400)
    expect((await call('/api/engage/activity/csv')).body).toContain('comment')
    expect((await call('/api/engage/rec/route-rec/plays', 'POST', { type: 'start', positionMs: 0, viewId: 'local-x' })).status).toBe(201)
    expect((await call('/api/engage/history')).body[0]).toMatchObject({ recordingId: 'route-rec', title: 'Routes' })
    const r = await call('/api/engage/requests', 'POST', { title: 'Record your setup' })
    expect(r.body.secret).toMatch(/^[A-Za-z0-9_-]{24,}$/)
    expect((await call(`/api/engage/requests/${r.body.id}`, 'DELETE')).status).toBe(200)
    expect((await call('/api/engage/digest?hours=24')).body.comments).toBe(1)
    expect((await call('/api/engage/nope')).status).toBe(404)
    expect((await call('/api/engage/settings', 'PATCH', { digest: { hour: 99 } })).status).toBe(400)
  })

  it('takes a recorded reply and serves it through the media route by its stored name only', async () => {
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40, 2)])
    const res = await call('/api/engage/rec/route-rec/replies?kind=camera&durationMs=1000', 'POST', undefined, webm)
    expect(res.status).toBe(201)
    const file = res.body.reply.file
    const media = await fetch(`${base}/api/recordings/route-rec/${file}?token=${TOKEN}`)
    expect(media.status).toBe(200)
    expect((await fetch(`${base}/api/recordings/route-rec/engage.json?token=${TOKEN}`)).status).toBe(404)
    const byId = await fetch(`${base}/api/engage/rec/route-rec/replies/${res.body.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(byId.headers.get('content-type')).toBe('video/webm')
    expect(Buffer.from(await byId.arrayBuffer()).equals(webm)).toBe(true)
  })
})

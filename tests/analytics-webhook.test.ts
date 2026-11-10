/**
 * The webhook stream: the same rows through the integrations webhooks as the `analytics` event type (no second webhook
 * system). A real webhook made through the integrations API, a local receiver that checks the signature exactly as
 * docs/integrations.md says, the cursors, a receiver that fails, no webhook at all, and a stream destination that
 * delivers a view within seconds of the share page posting it (crossing share, engage, integrations and analytics).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { sign, verify } from '../src/features/integrations/webhooks.js'
import { dispatch } from '../src/features/integrations/webhooks.js'
import { runDestination, WEBHOOK_BATCH, type RunEnv } from '../src/features/analytics/run.js'
import { AnalyticsStore } from '../src/features/analytics/store.js'
import { startWorld, type World } from './analytics-world.js'

let w: World
let store: AnalyticsStore
let env: RunEnv
let receiver: http.Server
let url: string
let status = 200
let secret = ''
const got: { headers: http.IncomingHttpHeaders; body: string }[] = []
const REC = 'wh-2026-11-10-aaaaaa'
let shareId: string

beforeAll(async () => {
  w = await startWorld()
  shareId = await w.recording(REC, 'Webhook tour')
  await w.visit(shareId, 'visit-whwh-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'complete', atMs: 20_000, percent: 100 }])
  store = new AnalyticsStore(w.dataDir)
  env = { library: w.app.features.library, dataDir: w.dataDir, now: () => new Date(), dispatch: (data) => dispatch(w.dataDir, 'analytics', data, { delays: [] }) }
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => { got.push({ headers: req.headers, body: Buffer.concat(chunks).toString() }); res.writeHead(status).end('{}') })
  })
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`
}, 60_000)
afterEach(() => { got.length = 0; status = 200 })
afterAll(async () => {
  receiver?.closeAllConnections()
  await new Promise<void>((r) => receiver.close(() => r()))
  await w?.close()
})

describe('the analytics webhook event', () => {
  it('says so when no webhook listens to the event, and moves no cursor', async () => {
    const d = await store.add({ label: 'Nobody', enabled: true, schedule: 'manual', hour: 3, target: { kind: 'webhook' } })
    const out = await runDestination(env, store, d.id)
    expect(out.ok).toBe(false)
    expect(out.error).toContain('no webhook listens to the analytics event')
    expect((await store.state(d.id)).cursors).toEqual({})
  })

  it('is a webhook event type the integrations API accepts', async () => {
    const hook = await w.owner('/api/integrations/webhooks', 'POST', { label: 'Pipeline', url, events: ['analytics'] })
    expect(hook.status).toBe(201)
    expect(hook.body.events).toEqual(['analytics'])
    secret = hook.body.secret
  })

  it('sends fact rows as signed analytics deliveries, once, and again only for what changed', async () => {
    const d = await store.add({ label: 'Stream', enabled: true, schedule: 'manual', hour: 3, target: { kind: 'webhook' } })
    const first = await runDestination(env, store, d.id)
    expect(first.ok).toBe(true)
    expect(Object.keys(first.rows).every((t) => t.startsWith('fact_'))).toBe(true)
    const views = got.find((g) => JSON.parse(g.body).data.table === 'fact_views')!
    const body = JSON.parse(views.body)
    expect(views.headers['x-formrec-event']).toBe('analytics')
    expect(body).toMatchObject({ event: 'analytics', data: { schema: 1, table: 'fact_views', key: ['recording_id', 'view_id'], mode: 'upsert' } })
    expect(body.data.rows).toHaveLength(1)
    expect(body.data.rows[0]).toMatchObject({ recording_id: REC, view_id: 'visit-whwh-0001', completed: true, percent: 100, quality: null })
    // The receiver verifies it as the integrations docs say.
    const ts = String(views.headers['x-formrec-timestamp'])
    expect(views.headers['x-formrec-signature']).toBe(sign(secret, ts, views.body))
    expect(verify(secret, ts, views.body, String(views.headers['x-formrec-signature']))).toBe(true)
    // Nothing new: no delivery. A change: just that row.
    got.length = 0
    expect(await runDestination(env, store, d.id)).toMatchObject({ ok: true, rows: {} })
    expect(got).toHaveLength(0)
    await w.visit(shareId, 'visit-whwh-0002', [{ type: 'view', atMs: 0 }, { type: 'cta', atMs: 1000, label: 'Go' }])
    const next = await runDestination(env, store, d.id)
    expect(next.rows).toEqual({ fact_views: 1, fact_cta_clicks: 1 })
    expect(got.map((g) => JSON.parse(g.body).data.table).sort()).toEqual(['fact_cta_clicks', 'fact_views'])
  })

  it('does not move the cursor when the receiver refuses, and the rows go again next time', async () => {
    const d = await store.add({ label: 'Flaky', enabled: true, schedule: 'manual', hour: 3, target: { kind: 'webhook' } })
    status = 400
    const failed = await runDestination(env, store, d.id)
    expect(failed.ok).toBe(false)
    expect(failed.error).toMatch(/did not take the rows: answered 400/)
    expect((await store.state(d.id)).cursors).toEqual({})
    status = 200
    got.length = 0
    expect((await runDestination(env, store, d.id)).ok).toBe(true)
    expect(got.some((g) => JSON.parse(g.body).data.table === 'fact_views')).toBe(true)
  })

  it('batches large tables', () => {
    expect(WEBHOOK_BATCH).toBe(500)
  })

  it('a stream destination delivers a new view within seconds of the share page posting it', async () => {
    const created = await w.owner('/api/analytics/destinations', 'POST', { label: 'Live', schedule: 'stream', target: { kind: 'webhook' } })
    expect(created.status).toBe(201)
    await w.owner(`/api/analytics/destinations/${created.body.id}/run`, 'POST', {})
    got.length = 0
    await w.visit(shareId, 'visit-whwh-live1', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }])
    const deadline = Date.now() + 20_000
    while (!got.some((g) => g.body.includes('visit-whwh-live1')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200))
    const hit = got.find((g) => g.body.includes('visit-whwh-live1'))
    expect(hit, 'the live view reached the receiver').toBeDefined()
    expect(JSON.parse(hit!.body).data.table).toBe('fact_views')
  }, 40_000)
})

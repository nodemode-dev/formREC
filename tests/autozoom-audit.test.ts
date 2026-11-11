/**
 * Audit of automatic zoom's routes: what a malformed or oversized apply body does, concurrent applies on one
 * recording, a path that is not a recording id, and what the click file keeps.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const TOKEN = 'z'.repeat(40)
let app: App
let base: string

const take = (id: string): Recording => ({
  formrec: 1, id, title: 'A take', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', tracks: [], pauses: [], durationMs: 60_000, chapters: [],
})

const call = async (p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${p}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body }
}

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir('formrec-autozoom-audit-'), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await app.features.library.save(take('az-a'))
  await call('/api/autozoom/az-a/clicks', { method: 'PUT', body: JSON.stringify({ clicks: [{ t: 5000, x: 640, y: 360, w: 1280, h: 720 }, { t: 30_000, x: 320, y: 180, w: 1280, h: 720 }] }) })
}, 60_000)
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app?.close()
})

describe('apply', () => {
  it('a body that is not JSON applies nothing and says so; no body at all applies every suggestion', async () => {
    const bad = await call('/api/autozoom/az-a', { method: 'POST', body: '{"ids":["zoom-auto-1' })
    expect(bad.status).toBe(400)
    expect((await call('/api/annotate/az-a')).body.items ?? []).toEqual([])
    const tooBig = await call('/api/autozoom/az-a', { method: 'POST', body: JSON.stringify({ ids: [], pad: 'x'.repeat(70_000) }) })
    expect(tooBig.status).toBe(413)
    expect((await call('/api/annotate/az-a')).body.items ?? []).toEqual([])
    const none = await call('/api/autozoom/az-a', { method: 'POST' })
    expect(none.status).toBe(200)
    expect(none.body.applied).toHaveLength(2)
  })

  it('two applies at once leave one zoom for each suggestion', async () => {
    await call('/api/autozoom/az-a', { method: 'DELETE' })
    const [a, b] = await Promise.all([call('/api/autozoom/az-a', { method: 'POST', body: '{}' }), call('/api/autozoom/az-a', { method: 'POST', body: '{}' })])
    expect([a.status, b.status]).toEqual([200, 200])
    const items = (await call('/api/annotate/az-a')).body.items.filter((i: any) => i.kind === 'zoom')
    expect(items).toHaveLength(2)
  })

  it('an id that is not a recording is a 404, never a path', async () => {
    for (const id of ['..', '%2e%2e', 'a%2fb', 'no-such-one']) {
      const r = await call(`/api/autozoom/${id}`)
      expect(r.status, id).toBe(404)
    }
    expect((await call('/api/autozoom/no-such-one/clicks', { method: 'PUT', body: JSON.stringify({ clicks: [{ t: 1, x: 1, y: 1, w: 10, h: 10 }] }) })).status).toBe(404)
  })
})

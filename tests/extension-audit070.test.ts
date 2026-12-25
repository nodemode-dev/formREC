/**
 * Independent audit of the extension gate's chunk path (R1-08, 0.7.0): a second paired browser cannot write chunks into
 * the first one's take, a seq that is not a whole number or carries extra query is refused or reduced to the number, a
 * web page's Origin is refused, and the main token's own routes stay out of reach.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { ExtensionError } from '../src/features/extension/browsers.js'
import { chunkPath } from '../src/features/extension/gate.js'
import { tempDir } from './helpers.js'

const TOKEN = 'n'.repeat(40)
let app: App
let base: string

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir(), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await app?.close()
})

async function json(p: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : {} }
}

async function pair(name: string): Promise<string> {
  const code = await json('/api/extension/code', TOKEN, {})
  const res = await fetch(`${base}/api/extension/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.body.code, name, browser: 'chrome' }) })
  return ((await res.json()) as { token: string }).token
}

async function take(ext: string): Promise<{ id: string; track: string }> {
  const s = await json('/api/extension/x/sessions', ext, { title: 'Take', mode: 'screen' })
  const id = s.body.id as string
  await json(`/api/extension/x/sessions/${id}/control`, ext, { action: 'start' })
  const now = (await json(`/api/extension/x/sessions/${id}`, ext)).body.now as number
  const track = await json(`/api/extension/x/sessions/${id}/tracks`, ext, { kind: 'screen', mime: 'video/webm', startedAt: now })
  return { id, track: track.body.id as string }
}

const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('audit')])
const put = (ext: string, id: string, track: string, query: string, bytes: Buffer = WEBM, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}/api/extension/x/sessions/${id}/tracks/${track}/chunks${query}`, { method: 'POST', headers: { Authorization: `Bearer ${ext}`, 'Content-Type': 'application/octet-stream', ...headers }, body: bytes })

describe('chunkPath', () => {
  const url = (q: string): URL => new URL(`http://x/y?${q}`)
  it('keeps only seq, as a plain whole number', () => {
    expect(chunkPath('/api/sessions/a/tracks/b/chunks', url('seq=3&path=/etc&token=x'))).toBe('/api/sessions/a/tracks/b/chunks?seq=3')
    expect(chunkPath('/api/sessions/a/tracks/b/chunks', url('seq=0x10'))).toBe('/api/sessions/a/tracks/b/chunks?seq=16')
    expect(chunkPath('/api/sessions/a', url('seq=9'))).toBe('/api/sessions/a')
    for (const bad of ['seq=1.5', 'seq=-1', 'seq=abc', 'seq=Infinity', 'seq=NaN']) expect(() => chunkPath('/a/chunks', url(bad))).toThrow(ExtensionError)
  })
})

describe('hostile browsers and pages', () => {
  it('does not let a second paired browser write into the first one\'s take, or end it', async () => {
    const a = await pair('A')
    const b = await pair('B')
    const t = await take(a)
    expect((await put(a, t.id, t.track, '?seq=0')).status).toBe(200)
    expect((await put(b, t.id, t.track, '?seq=1')).status).toBe(403)
    expect((await json(`/api/extension/x/sessions/${t.id}/tracks/${t.track}/end`, b, { durationMs: 1 })).status).toBe(403)
    const after = await put(a, t.id, t.track, '?seq=1', Buffer.from('more'))
    expect(((await after.json()) as { next: number }).next).toBe(2)
    await json(`/api/extension/x/sessions/${t.id}/control`, a, { action: 'stop' })
  })

  it('does not let a chunk reach a session the main app started, however the path is dressed', async () => {
    const a = await pair('A2')
    const studio = await json('/api/sessions', TOKEN, { title: 'Studio', mode: 'camera' })
    for (const p of [studio.body.id, `${studio.body.id}%2F..%2F${studio.body.id}`, `..%2F${studio.body.id}`]) {
      const res = await fetch(`${base}/api/extension/x/sessions/${p}/tracks/host-camera/chunks?seq=0`, { method: 'POST', headers: { Authorization: `Bearer ${a}`, 'Content-Type': 'application/octet-stream' }, body: WEBM })
      expect([403, 404]).toContain(res.status)
    }
  })

  it('applies seq in order: a repeat is not stored twice, a gap is refused, a missing seq is chunk 0 and cannot overwrite', async () => {
    const a = await pair('A3')
    const t = await take(a)
    expect((await (await put(a, t.id, t.track, '?seq=0')).json()) as { next: number }).toMatchObject({ next: 1 })
    const again = (await (await put(a, t.id, t.track, '?seq=0', Buffer.from('OVERWRITE'))).json()) as { accepted?: boolean; next: number; bytes?: number }
    expect(again.next).toBe(1)
    expect(again.accepted).not.toBe(true)
    const gap = await put(a, t.id, t.track, '?seq=5')
    expect(gap.status).toBe(409)
    const none = await put(a, t.id, t.track, '', Buffer.from('OVERWRITE'))
    expect(((await none.json()) as { accepted?: boolean }).accepted).not.toBe(true)
    const extra = await put(a, t.id, t.track, '?seq=1&seq=0&token=zzz&x=../..', Buffer.from('ok'))
    expect(((await extra.json()) as { next: number }).next).toBe(2)
    await json(`/api/extension/x/sessions/${t.id}/control`, a, { action: 'stop' })
  })

  it('refuses a web page\'s Origin, with or without the right token', async () => {
    const a = await pair('A4')
    const t = await take(a)
    for (const origin of ['https://evil.example', 'http://127.0.0.1', 'null']) {
      expect((await put(a, t.id, t.track, '?seq=0', WEBM, { Origin: origin })).status).toBe(403)
    }
  })
})

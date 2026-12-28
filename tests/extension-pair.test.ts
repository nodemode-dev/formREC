/**
 * The browser extension's pairing and its token's scope: pairing with a code from Settings gives a token that can start
 * a studio session, upload to it, save it, list and play recordings and ask for a share link, and nothing else.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'
import { scopeOf } from '../src/features/extension/scope.js'
import { codeOf, Browsers } from '../src/features/extension/browsers.js'
import { extensionOrigin, linkIn } from '../src/features/extension/gate.js'

const TOKEN = 'm'.repeat(40)
let app: App
let base: string
let dataDir: string

beforeAll(async () => {
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await app?.close()
})

async function call(p: string, token: string | undefined, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
  if (token) headers.Authorization = `Bearer ${token}`
  if (typeof init.body === 'string') headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${p}`, { ...init, headers })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* media */ }
  return { status: res.status, body }
}

async function pair(name = 'Test Chrome'): Promise<string> {
  const code = await call('/api/extension/code', TOKEN, { method: 'POST' })
  expect(code.status).toBe(201)
  expect(code.body.pairing).toMatch(/^\d+-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  const paired = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: code.body.pairing, name, browser: 'chrome' }) })
  expect(paired.status).toBe(201)
  expect(paired.body.token).toMatch(/^fre_/)
  expect(paired.body.token).not.toContain(TOKEN)
  return paired.body.token as string
}

describe('extension pairing', () => {
  it('needs a live code, which works once', async () => {
    const none = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: 'AAAA-BBBB' }) })
    expect(none.status).toBe(403)
    const code = await call('/api/extension/code', TOKEN, { method: 'POST' })
    const first = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: code.body.code }) })
    expect(first.status).toBe(201)
    const again = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: code.body.code }) })
    expect(again.status).toBe(403)
  })

  it('making a code and listing browsers needs the main token, not an extension token', async () => {
    const ext = await pair()
    expect((await call('/api/extension/code', undefined, { method: 'POST' })).status).toBe(401)
    expect((await call('/api/extension/code', ext, { method: 'POST' })).status).toBe(401)
    expect((await call('/api/extension/browsers', ext)).status).toBe(401)
    const list = await call('/api/extension/browsers', TOKEN)
    expect(list.status).toBe(200)
    expect(JSON.stringify(list.body)).not.toMatch(/hash|fre_/)
  })

  it('refuses web pages', async () => {
    const res = await call('/api/extension/pair', undefined, { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } })
    expect(res.status).toBe(403)
  })

  it('stores browsers privately', async () => {
    await pair()
    const info = await stat(path.join(dataDir, 'extension', 'browsers.json'))
    expect(info.mode & 0o777).toBe(0o600)
  })
})

describe('extension token scope', () => {
  it('cannot read settings or info, cannot delete, cannot reach the guests admin', async () => {
    const ext = await pair()
    expect((await call('/api/info', ext)).status).toBe(401)
    expect((await call('/api/guests', ext)).status).toBe(401)
    expect((await call('/api/recordings', ext)).status).toBe(401)
    expect((await call('/api/recordings/anything', ext, { method: 'DELETE' })).status).toBe(401)
    expect((await call('/api/extension/x/recordings/anything', ext, { method: 'DELETE' })).status).toBe(403)
    expect((await call('/api/extension/x/info', ext)).status).toBe(403)
    expect((await call('/api/extension/x/sessions', ext)).status).toBe(403)
    expect((await call('/api/extension/x/recordings/a/media/recording.json', ext)).status).toBe(403)
    expect((await call('/api/extension/x/hello', TOKEN)).status).toBe(401)
    expect((await call('/api/extension/x/hello', undefined)).status).toBe(401)
  })

  it('starts a session, uploads to it, saves it, lists it, plays it and gets a link', async () => {
    const ext = await pair()
    const hello = await call('/api/extension/x/hello', ext)
    expect(hello.status).toBe(200)
    const s = await call('/api/extension/x/sessions', ext, { method: 'POST', body: JSON.stringify({ title: 'From the extension', mode: 'screen' }) })
    expect(s.status).toBe(201)
    const id = s.body.id as string
    expect((await call(`/api/extension/x/sessions/${id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'start' }) })).status).toBe(200)
    const now = (await call(`/api/extension/x/sessions/${id}`, ext)).body.now as number
    const track = await call(`/api/extension/x/sessions/${id}/tracks`, ext, { method: 'POST', body: JSON.stringify({ kind: 'screen', mime: 'video/webm', startedAt: now }) })
    expect(track.status).toBe(201)
    const chunk = await fetch(`${base}/api/extension/x/sessions/${id}/tracks/${track.body.id}/chunks?seq=0`, {
      method: 'POST', headers: { Authorization: `Bearer ${ext}`, 'Content-Type': 'application/octet-stream' }, body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm bytes here')]),
    })
    expect(chunk.status).toBe(200)
    expect((await call(`/api/extension/x/sessions/${id}/tracks/${track.body.id}/end`, ext, { method: 'POST', body: JSON.stringify({ durationMs: 1000 }) })).status).toBe(200)
    expect((await call(`/api/extension/x/sessions/${id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'stop' }) })).status).toBe(200)
    const saved = await call(`/api/extension/x/sessions/${id}/save`, ext, { method: 'POST', body: JSON.stringify({ title: 'From the extension', durationMs: 1000 }) })
    expect(saved.status).toBe(200)
    const rid = saved.body.id as string
    const list = await call('/api/extension/x/recordings', ext)
    expect(list.body.some((r: any) => r.id === rid)).toBe(true)
    const one = await call(`/api/extension/x/recordings/${rid}`, ext)
    expect(one.status).toBe(200)
    const file = (one.body.tracks?.[0]?.file ?? one.body.video) as string
    const media = await fetch(`${base}/api/extension/x/recordings/${rid}/media/${file}?token=${ext}`, { headers: { Range: 'bytes=0-3' } })
    expect([200, 206]).toContain(media.status)
    const share = await call(`/api/extension/x/recordings/${rid}/share`, ext, { method: 'POST', body: '{}' })
    expect(share.status).toBe(201)
    expect(share.body.url).toMatch(/^https?:\/\//)
    // The recording is still there: the extension cannot delete it.
    expect((await call(`/api/recordings/${rid}`, TOKEN)).status).toBe(200)
  })

  it('keeps the order of a track: every chunk through the gate lands at its own seq, a bad seq is refused', async () => {
    const ext = await pair()
    const s = await call('/api/extension/x/sessions', ext, { method: 'POST', body: JSON.stringify({ title: 'Three chunks', mode: 'screen' }) })
    const id = s.body.id as string
    await call(`/api/extension/x/sessions/${id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'start' }) })
    const now = (await call(`/api/extension/x/sessions/${id}`, ext)).body.now as number
    const track = await call(`/api/extension/x/sessions/${id}/tracks`, ext, { method: 'POST', body: JSON.stringify({ kind: 'screen', mime: 'video/webm', startedAt: now }) })
    const send = (seq: string, bytes: Buffer): Promise<Response> => fetch(`${base}/api/extension/x/sessions/${id}/tracks/${track.body.id}/chunks?seq=${seq}`, {
      method: 'POST', headers: { Authorization: `Bearer ${ext}`, 'Content-Type': 'application/octet-stream' }, body: bytes,
    })
    const first = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('one')])
    const replies = []
    for (const [seq, bytes] of [['0', first], ['1', Buffer.from('two')], ['2', Buffer.from('three')]] as const) replies.push(await (await send(seq, bytes)).json())
    expect(replies.map((r) => r.accepted)).toEqual([true, true, true])
    expect(replies.map((r) => r.next)).toEqual([1, 2, 3])
    expect(replies[2].bytes).toBe(first.length + 3 + 5)
    expect((await send('x', Buffer.from('no'))).status).toBe(400)
    expect((await send('-1', Buffer.from('no'))).status).toBe(400)
    await call(`/api/extension/x/sessions/${id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'stop' }) })
  })

  it('cannot drive a session it did not start', async () => {
    const ext = await pair()
    const other = await call('/api/sessions', TOKEN, { method: 'POST', body: JSON.stringify({ title: 'Studio take', mode: 'camera' }) })
    expect(other.status).toBe(201)
    expect((await call(`/api/extension/x/sessions/${other.body.id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'start' }) })).status).toBe(403)
    expect((await call(`/api/extension/x/sessions/${other.body.id}`, ext)).status).toBe(403)
  })

  it('stops working once revoked', async () => {
    const ext = await pair('Revoke me')
    const list = await call('/api/extension/browsers', TOKEN)
    const mine = list.body.browsers.find((b: any) => b.name === 'Revoke me')
    expect((await call(`/api/extension/browsers/${mine.id}`, TOKEN, { method: 'DELETE' })).status).toBe(200)
    expect((await call('/api/extension/x/hello', ext)).status).toBe(401)
  })

  it('serves the camera bubble layout', async () => {
    const ext = await pair()
    const b = await call('/api/extension/x/bubble', ext)
    expect(b.body).toMatchObject({ shape: 'circle', corner: 'bottom-left', from: 'default' })
    // The studio's effects panel saves the viewer's choices through effects' own route; the gate reads them.
    const saved = await call('/api/effects/-/prefs', TOKEN, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bubble: { shape: 'portrait', size: 5, position: { corner: 'top-right' }, frame: { style: 'none', color: '#ffffff' } }, mirror: false }) })
    expect(saved.status).toBe(200)
    const after = await call('/api/extension/x/bubble', ext)
    expect(after.body).toEqual({ shape: 'rounded', size: 340, corner: 'top-right', mirror: false, border: false, from: 'effects' })
  })
})

describe('extension pure parts', () => {
  it('maps paths to scopes', () => {
    expect(scopeOf('POST', ['sessions'])).toMatchObject({ kind: 'proxy', path: '/api/sessions', creates: 'session' })
    expect(scopeOf('POST', ['sessions', 's1', 'tracks', 'host-screen', 'chunks'])).toMatchObject({ session: 's1', stream: true })
    expect(scopeOf('DELETE', ['recordings', 'r1']).kind).toBe('refused')
    expect(scopeOf('GET', ['recordings', '..', 'x']).kind).toBe('refused')
    expect(scopeOf('GET', ['recordings', 'r1', 'media', '../token']).kind).toBe('refused')
    expect(scopeOf('PUT', ['guests']).kind).toBe('refused')
  })
  it('reads codes, origins and links', () => {
    expect(codeOf('51234-abcd-efgh')).toBe('ABCDEFGH')
    expect(codeOf('ABCD EFGH')).toBe('ABCDEFGH')
    expect(extensionOrigin('chrome-extension://abcdefghijklmnop')).toBe(true)
    expect(extensionOrigin('https://mail.google.com')).toBe(false)
    expect(linkIn({ link: { url: 'https://x.test/s/1' } })).toBe('https://x.test/s/1')
    expect(linkIn({ url: 'javascript:alert(1)' })).toBeUndefined()
  })
  it('drops a code after too many wrong guesses', async () => {
    const b = new Browsers(await tempDir())
    const { code } = b.newCode()
    for (let i = 0; i < 5; i += 1) await expect(b.pair({ code: 'ZZZZZZZZ', name: 'x', browser: 'other' })).rejects.toThrow()
    await expect(b.pair({ code, name: 'x', browser: 'other' })).rejects.toThrow(/no pairing code/)
  })
})

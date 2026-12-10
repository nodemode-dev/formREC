/**
 * The phone routes on the guest listener: pairing with the host's code and the device cookie, a take recorded,
 * uploaded in chunks, resumed after a lost reply, saved as a normal recording; a phone touches only its own takes;
 * nothing but the fixed files and routes is reachable. Plus the loopback status route and the MCP tool's handler.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { MANIFEST, PAGE_FILES } from '../src/features/phone/handler.js'
import { OPEN_TAKES } from '../src/features/phone/takes.js'
import { phoneTool } from '../src/features/phone/index.js'
import { publishServer } from '../src/store/server-file.js'
import { writeConsent } from '../src/mcp/consent.js'
import { tempDir } from './helpers.js'

const TOKEN = 'p'.repeat(40)
const WEBM = (n: number) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(n, 7)])
let app: App
let base: string
let guestBase: string
let dataDir: string

interface Reply { status: number; body: any; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  if (u.protocol === 'https:' && method !== 'GET' && !('Origin' in headers)) headers = { ...headers, Origin: u.origin }
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const host = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
const phone = (cookie: string) => (p: string, method = 'GET', body?: unknown) => request(`${guestBase}/phone/api${p}`, method, body, { Cookie: cookie })

async function pairPhone(name: string): Promise<string> {
  const { body } = await host('/api/guests/code', 'POST')
  const res = await request(`${guestBase}/api/pair`, 'POST', { code: body.code, name })
  expect(res.status).toBe(201)
  return String(res.headers['set-cookie']?.[0]).split(';')[0]!
}

beforeAll(async () => {
  dataDir = await tempDir()
  const webDir = await tempDir('formrec-web-')
  await mkdir(path.join(webDir, 'brand'))
  await mkdir(path.join(webDir, 'styles'))
  for (const file of Object.values(PAGE_FILES)) await writeFile(path.join(webDir, file), file.endsWith('.html') ? '<!doctype html><title>phone</title>' : 'x')
  await writeFile(path.join(webDir, 'styles', 'phone.css'), '.rv-phone{}')
  await writeFile(path.join(webDir, 'styles', 'share.css'), '.x{}')
  await writeFile(path.join(webDir, 'guest.html'), '<!doctype html>')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html>')
  app = createApp({ dataDir, token: TOKEN, webDir, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['192.0.2.10'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const off = await host('/api/phone')
  expect(off.body).toEqual({ enabled: false, links: [], codeLive: false, devices: 0 })
  const on = await host('/api/guests', 'PUT', { enabled: true })
  guestBase = `https://127.0.0.1:${on.body.port}`
})
afterAll(() => app.close())

describe('phone listener routes', () => {
  it('reports the phone link and the pairing code on the loopback server, behind the token', async () => {
    expect((await request(`${base}/api/phone`)).status).toBe(401)
    const before = await host('/api/phone')
    expect(before.body).toMatchObject({ enabled: true, links: [expect.stringMatching(/^https:\/\/192\.0\.2\.10:\d+\/phone\/$/)], codeLive: false })
    await host('/api/guests/code', 'POST')
    expect((await host('/api/phone')).body.codeLive).toBe(true)
  })

  it('serves only its fixed files, with the page headers, and the manifest', async () => {
    const page = await request(`${guestBase}/phone/`)
    expect(page.status).toBe(200)
    expect(page.headers['content-security-policy']).toContain("manifest-src 'self'")
    expect(page.headers['permissions-policy']).toContain('display-capture=(self)')
    for (const name of Object.keys(PAGE_FILES)) expect((await request(`${guestBase}/phone/${name}`)).status, name).toBe(200)
    const manifest = await request(`${guestBase}/phone/manifest.webmanifest`)
    expect(manifest.headers['content-type']).toContain('application/manifest+json')
    expect(manifest.body).toEqual(MANIFEST)
    expect(MANIFEST.icons.map((i) => i.sizes)).toEqual(['192x192', '512x512', '512x512'])
    // The stylesheet the page links is on the guest listener's own list.
    expect((await request(`${guestBase}/styles/phone.css`)).status).toBe(200)
    expect((await request(`${guestBase}/styles/share.css`)).status).toBe(404)
    for (const p of ['/phone/../index.html', '/phone/index.html', '/phone/brand/phone-icon-192.png', '/phone/guest.js', '/phone/phone.ts', '/phone/constructor',
      '/phone/__proto__', '/phone/api', '/phone/api/recordings', '/phone/api/takes/x/../../me', '/api/recordings', '/phone/%2e%2e/index.html']) {
      const res = await request(`${guestBase}${p}`)
      expect(res.status, p).not.toBe(200)
    }
    expect((await request(`${guestBase}/phone/`, 'POST', {})).status).toBe(404)
  })

  it('needs the paired device cookie and a same-origin POST', async () => {
    expect((await request(`${guestBase}/phone/api/me`)).status).toBe(401)
    expect((await request(`${guestBase}/phone/api/me`, 'GET', undefined, { Cookie: '__Host-formrec_device=nope' })).status).toBe(401)
    expect((await request(`${guestBase}/phone/api/me`, 'GET', undefined, { Authorization: `Bearer ${TOKEN}` })).status).toBe(401)
    const cookie = await pairPhone('Pixel')
    expect((await request(`${guestBase}/phone/api/takes`, 'POST', { mode: 'audio' }, { Cookie: cookie, Origin: 'https://evil.example' })).status).toBe(403)
    expect((await request(`${guestBase}/phone/api/takes`, 'POST', { mode: 'audio' }, { Cookie: cookie, Origin: '' })).status).toBe(403)
    const me = await phone(cookie)('/me')
    expect(me.status).toBe(200)
    expect(me.body.device.name).toBe('Pixel')
    expect(me.body.takes).toEqual([])
  })

  it('records a camera take in chunks, resumes after a lost reply, and saves it as a recording with its tracks', async () => {
    const api = phone(await pairPhone('iPhone'))
    const take = await api('/takes', 'POST', { mode: 'camera' })
    expect(take.status).toBe(201)
    expect(take.body.state).toBe('recording')
    const id = take.body.id as string
    expect((await api(`/takes/${id}/tracks`, 'POST', { kind: 'screen', mime: 'video/webm', startedAt: Date.now() })).status).toBe(400)
    const cam = await api(`/takes/${id}/tracks`, 'POST', { kind: 'camera', mime: 'video/webm;codecs=vp8,opus', startedAt: Date.now(), nonce: 'n1' })
    expect(cam.body).toEqual({ id: 'phone-camera', chunks: 0 })
    // A retried registration (the reply was lost) gets the same track back.
    expect((await api(`/takes/${id}/tracks`, 'POST', { kind: 'camera', mime: 'video/webm', startedAt: Date.now(), nonce: 'n1' })).body.id).toBe('phone-camera')
    const mic = await api(`/takes/${id}/tracks`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: Date.now() })
    expect(mic.body.id).toBe('phone-mic')

    const send = (t: string, seq: number, bytes: Buffer) => api(`/takes/${id}/tracks/${t}/chunks?seq=${seq}`, 'POST', bytes)
    expect((await send('phone-camera', 0, WEBM(2000))).body).toMatchObject({ accepted: true, next: 1 })
    expect((await send('phone-camera', 1, Buffer.alloc(1500, 1))).body).toMatchObject({ accepted: true, next: 2 })
    // The connection dropped after chunk 1 arrived: the phone asks where to resume, and a resend is harmless.
    const status = await api(`/takes/${id}`)
    expect(status.body.tracks.find((t: any) => t.id === 'phone-camera')).toMatchObject({ chunks: 2, bytes: 3504 })
    expect((await send('phone-camera', 1, Buffer.alloc(1500, 1))).body).toMatchObject({ accepted: false, next: 2 })
    // A gap is refused with the number expected.
    const gap = await send('phone-camera', 5, Buffer.alloc(10))
    expect(gap.status).toBe(409)
    expect(gap.body.next).toBe(2)
    expect((await send('phone-camera', 2, Buffer.alloc(500, 2))).body.next).toBe(3)
    expect((await send('phone-mic', 0, WEBM(800))).body.next).toBe(1)

    expect((await api(`/takes/${id}/control`, 'POST', { action: 'pause' })).body.state).toBe('paused')
    expect((await api(`/takes/${id}/control`, 'POST', { action: 'resume' })).body.state).toBe('recording')
    expect((await api(`/takes/${id}/control`, 'POST', { action: 'stop' })).body.state).toBe('stopped')
    expect((await api(`/takes/${id}/tracks/phone-camera/end`, 'POST', { durationMs: 6000 })).body.ended).toBe(true)
    expect((await api(`/takes/${id}/tracks/phone-mic/end`, 'POST', { durationMs: 6000 })).body.ended).toBe(true)
    expect((await api(`/takes/${id}/save`, 'POST', { title: '' })).status).toBe(400)
    const saved = await api(`/takes/${id}/save`, 'POST', { title: 'From the phone' })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ id, title: 'From the phone', tracks: ['phone-camera', 'phone-mic'] })

    const rec = await host(`/api/recordings/${id}`)
    expect(rec.body).toMatchObject({ id, title: 'From the phone', source: 'person', mode: 'camera', video: 'track-phone-camera.webm' })
    expect(rec.body.tracks.map((t: any) => [t.id, t.kind, t.person, t.bytes, t.complete])).toEqual([
      ['phone-camera', 'camera', 'iPhone', 4004, true],
      ['phone-mic', 'mic', 'iPhone', 804, true],
    ])
    const folder = path.join(dataDir, 'recordings', id)
    expect(((await stat(path.join(folder, 'track-phone-camera.webm'))).mode & 0o777)).toBe(0o600)
    expect(JSON.parse(await readFile(path.join(folder, 'phone.json'), 'utf8'))).toMatchObject({ name: 'iPhone' })
    // Saved: nothing more can be written, and the take is no longer the phone's to change.
    expect((await send('phone-mic', 1, Buffer.alloc(10))).status).toBe(404)
    expect((await api(`/takes/${id}/save`, 'POST', { title: 'Again' })).status).toBe(404)
    expect((await api('/me')).body.takes).toEqual([])
  })

  it('records audio only, and keeps phones to their own takes', async () => {
    const a = phone(await pairPhone('Phone A'))
    const b = phone(await pairPhone('Phone B'))
    const take = await a('/takes', 'POST', { mode: 'audio' })
    const id = take.body.id as string
    expect((await a(`/takes/${id}/tracks`, 'POST', { kind: 'camera', mime: 'video/webm', startedAt: Date.now() })).status).toBe(400)
    expect((await a(`/takes/${id}/tracks`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: Date.now() })).status).toBe(201)
    expect((await a(`/takes/${id}/tracks/phone-mic/chunks?seq=0`, 'POST', Buffer.from('not webm'))).status).toBe(415)
    for (const [p, m] of [[`/takes/${id}`, 'GET'], [`/takes/${id}/control`, 'POST'], [`/takes/${id}/tracks`, 'POST'], [`/takes/${id}/tracks/phone-mic/chunks?seq=0`, 'POST'], [`/takes/${id}/save`, 'POST'], [`/takes/${id}/discard`, 'POST']] as const) {
      const body = p.endsWith('chunks?seq=0') ? WEBM(10) : p.endsWith('control') ? { action: 'stop' } : p.endsWith('save') ? { title: 'Mine now' } : p.endsWith('tracks') ? { kind: 'mic', mime: 'audio/webm', startedAt: 1 } : undefined
      expect((await b(p, m, body)).status, p).toBe(404)
    }
    // The host's studio routes are not reachable from the network, and a phone cannot reach the host's room.
    expect((await request(`${guestBase}/api/sessions/${id}`)).status).not.toBe(200)
    expect((await b('/../api/tracks', 'POST', {})).status).not.toBe(200)
    expect((await a(`/takes/${id}/tracks/phone-mic/chunks?seq=0`, 'POST', WEBM(100))).body.next).toBe(1)
    expect((await a(`/takes/${id}/save`, 'POST', { title: 'Voice memo' })).body.tracks).toEqual(['phone-mic'])
    const rec = await host(`/api/recordings/${id}`)
    expect(rec.body.mode).toBe('audio')
    expect(rec.body.video).toBeUndefined()
  })

  it('discards an unsaved take, and limits how many a phone may keep open', async () => {
    const a = phone(await pairPhone('Tablet'))
    const ids: string[] = []
    for (let i = 0; i < OPEN_TAKES; i += 1) ids.push((await a('/takes', 'POST', { mode: 'audio' })).body.id)
    expect((await a('/takes', 'POST', { mode: 'audio' })).status).toBe(429)
    expect((await a('/me')).body.takes.map((t: any) => t.id).sort()).toEqual([...ids].sort())
    expect((await a(`/takes/${ids[0]}/discard`, 'POST')).body).toEqual({ discarded: ids[0] })
    await expect(stat(path.join(dataDir, 'recordings', ids[0]!))).rejects.toThrow()
    expect((await a('/takes', 'POST', { mode: 'screen' })).status).toBe(201)
    expect((await a('/takes', 'POST', { mode: 'nope' })).status).toBe(400)
  })

  it('is gone when the listener is off', async () => {
    const res = await host('/api/guests', 'PUT', { enabled: false })
    expect(res.body.enabled).toBe(false)
    expect((await host('/api/phone')).body).toMatchObject({ enabled: false, links: [], codeLive: false })
    await expect(request(`${guestBase}/phone/`)).rejects.toThrow()
    const again = await host('/api/guests', 'PUT', { enabled: true })
    guestBase = `https://127.0.0.1:${again.body.port}`
  })
})

describe('formrec_phone', () => {
  it('says when FormRec is not running', async () => {
    expect(await phoneTool(await tempDir(), {})).toMatchObject({ running: false })
  })

  it('returns the phone link, makes a code when asked, and turns the listener on', async () => {
    await writeFile(path.join(dataDir, 'token'), `${TOKEN}\n`, { mode: 0o600 })
    const unpublish = await publishServer(dataDir, { port: (app.server.address() as AddressInfo).port, pid: process.pid, desktop: false, version: 'test', started: new Date().toISOString() })
    const saved = process.env['FORMREC_TOKEN']
    delete process.env['FORMREC_TOKEN']
    // The owner allowed outside agents (Settings, Agents): no window is open to ask here. Asking is mcp-standard-app's.
    await writeConsent(dataDir, { policy: 'allowed', tools: [] })
    try {
      await host('/api/guests', 'PUT', { enabled: false })
      const off = await phoneTool(dataDir, {})
      expect(off).toMatchObject({ running: true, enabled: false, links: [] })
      const on = await phoneTool(dataDir, { enable: true, newCode: true })
      expect(on).toMatchObject({ running: true, enabled: true, codeLive: true, links: [expect.stringMatching(/\/phone\/$/)], code: expect.stringMatching(/^\d{6}$/) })
      guestBase = `https://127.0.0.1:${(await host('/api/guests')).body.port}`
      expect((await request(`${guestBase}/api/pair`, 'POST', { code: on['code'], name: 'Agent paired' })).status).toBe(201)
      expect(await phoneTool(dataDir, {})).toMatchObject({ codeLive: false })
    } finally {
      unpublish()
      if (saved !== undefined) process.env['FORMREC_TOKEN'] = saved
    }
  })
})

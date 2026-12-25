import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { X509Certificate } from 'node:crypto'
import { createApp, type App } from '../src/app.js'
import { BLOCK_MS, DEVICE_MAX_IDLE_MS, Devices, deviceCookie, FAILURES, PAIR_RATE, tokenFromCookie } from '../src/guests/devices.js'
import { MAX_PENDING_PER_SENDER, Room } from '../src/guests/room.js'
import { lanAddresses, loadTls } from '../src/guests/tls.js'
import { tempDir } from './helpers.js'

const TOKEN = 'k'.repeat(40)
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('opus')])
let app: App
let base: string
let guestBase: string
let dataDir: string

interface Reply { status: number; body: any; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  // Browsers send Origin on every POST; the guest listener requires it.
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

async function pairGuest(name: string): Promise<string> {
  const { body } = await host('/api/guests/code', 'POST')
  const res = await request(`${guestBase}/api/pair`, 'POST', { code: body.code, name })
  expect(res.status).toBe(201)
  return String(res.headers['set-cookie']?.[0]).split(';')[0]!
}

beforeAll(async () => {
  dataDir = await tempDir()
  const webDir = await tempDir('formrec-web-')
  await writeFile(path.join(webDir, 'guest.html'), '<!doctype html><title>guest</title>')
  await writeFile(path.join(webDir, 'guest.js'), 'export {}')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html>')
  app = createApp({ dataDir, token: TOKEN, webDir, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['192.0.2.10'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await host('/api/guests', 'PUT', { enabled: true })
  expect(on.body).toMatchObject({ enabled: true, links: [expect.stringMatching(/^https:\/\/192\.0\.2\.10:\d+\/$/)] })
  guestBase = `https://127.0.0.1:${on.body.port}`
})
afterAll(() => app.close())

describe('guest listener', () => {
  it('serves the guest page over HTTPS and nothing from the host', async () => {
    const page = await request(`${guestBase}/`)
    expect(page.status).toBe(200)
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(page.headers['permissions-policy']).toContain('microphone=(self)')
    for (const p of ['/index.html', '/api/recordings', '/api/sessions', '/api/guests', '/../token']) {
      expect((await request(`${guestBase}${p}`)).status, p).not.toBe(200)
    }
    expect((await request(`${guestBase}/api/recordings`, 'GET', undefined, { Authorization: `Bearer ${TOKEN}` })).status).toBe(401)
  })

  it('pairs with a one-time code and sets a secure, http-only cookie', async () => {
    const code = (await host('/api/guests/code', 'POST')).body.code as string
    expect(code).toMatch(/^\d{6}$/)
    const res = await request(`${guestBase}/api/pair`, 'POST', { code, name: 'Ada' })
    expect(res.status).toBe(201)
    const cookie = String(res.headers['set-cookie']?.[0])
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Strict/)
    expect((await request(`${guestBase}/api/pair`, 'POST', { code, name: 'Eve' })).status).toBe(403)
    const room = await request(`${guestBase}/api/room?status=waiting`, 'GET', undefined, { Cookie: cookie.split(';')[0]! })
    expect(room.body).toMatchObject({ me: { name: 'Ada' } })
    expect((await host('/api/guests')).body.devices.map((d: { name: string }) => d.name)).toContain('Ada')
  })

  it('refuses unpaired devices and cross-site posts', async () => {
    expect((await request(`${guestBase}/api/room`)).status).toBe(401)
    const cookie = await pairGuest('Bo')
    const res = await request(`${guestBase}/api/rtc`, 'POST', { data: 1 }, { Cookie: cookie, Origin: 'https://evil.example' })
    expect(res.status).toBe(403)
    const bare = await request(`${guestBase}/api/rtc`, 'POST', { data: 1 }, { Cookie: cookie, Origin: '' })
    expect(bare.status).toBe(403)
  })

  it('lets a guest record only its own tracks in the current session', async () => {
    const cookie = await pairGuest('Cy')
    const session = (await host('/api/sessions', 'POST', { title: 'Show', mode: 'camera' })).body
    const g = (p: string, method = 'GET', body?: unknown) => request(`${guestBase}${p}`, method, body, { Cookie: cookie })
    expect((await g(`/api/tracks?session=${session.id}`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: 1 })).status).toBe(409)
    await host(`/api/sessions/${session.id}/control`, 'POST', { action: 'start' })
    expect((await g(`/api/tracks?session=other`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: 1 })).status).toBe(409)
    const made = await g(`/api/tracks?session=${session.id}`, 'POST', { kind: 'mic', mime: 'audio/webm;codecs=opus', startedAt: Date.now() })
    expect(made.status).toBe(201)
    expect(made.body.id).toMatch(/^g[0-9a-f]{16}-mic$/)
    expect((await g(`/api/tracks?session=${session.id}`, 'POST', { kind: 'mic', mime: 'text/html', startedAt: 1 })).status).toBe(400)
    const chunk = await request(`${guestBase}/api/tracks/${made.body.id}/chunks?session=${session.id}&seq=0`, 'POST', WEBM, { Cookie: cookie })
    expect(chunk.body).toEqual({ accepted: true, next: 1, bytes: WEBM.length })
    await host(`/api/sessions/${session.id}/tracks`, 'POST', { kind: 'camera', mime: 'video/webm', startedAt: Date.now() })
    expect((await request(`${guestBase}/api/tracks/host-camera/chunks?session=${session.id}&seq=0`, 'POST', Buffer.from('x'), { Cookie: cookie })).status).toBe(403)
    expect((await g(`/api/tracks/${made.body.id}/end?session=${session.id}`, 'POST', { durationMs: 1000 })).body).toMatchObject({ ended: true })
    const state = await host(`/api/sessions/${session.id}`)
    expect(state.body.guests.map((x: { name: string }) => x.name)).toEqual(expect.arrayContaining(['Cy']))
    await host(`/api/sessions/${session.id}/control`, 'POST', { action: 'stop' })
  })

  it('relays signalling between host and guest only', async () => {
    const cookie = await pairGuest('Di')
    const me = (await request(`${guestBase}/api/room`, 'GET', undefined, { Cookie: cookie })).body.me.id as string
    await request(`${guestBase}/api/rtc`, 'POST', { data: { type: 'offer' } }, { Cookie: cookie })
    const inbox = await host('/api/rtc?after=0')
    expect(inbox.body.signals).toEqual(expect.arrayContaining([expect.objectContaining({ from: me, to: 'host', data: { type: 'offer' } })]))
    await host('/api/rtc', 'POST', { to: me, data: { type: 'answer' } })
    const back = await request(`${guestBase}/api/rtc?after=0`, 'GET', undefined, { Cookie: cookie })
    expect(back.body.signals).toEqual([expect.objectContaining({ from: 'host', data: { type: 'answer' } })])
  })

  it('forgets a device, and stops listening when turned off', async () => {
    const cookie = await pairGuest('Ed')
    const id = (await request(`${guestBase}/api/room`, 'GET', undefined, { Cookie: cookie })).body.me.id
    expect((await host(`/api/guests/devices/${id}`, 'DELETE')).status).toBe(200)
    expect((await request(`${guestBase}/api/room`, 'GET', undefined, { Cookie: cookie })).status).toBe(401)
    expect((await host(`/api/guests/devices/${id}`, 'DELETE')).status).toBe(404)
    const port = new URL(guestBase).port
    await host('/api/guests', 'PUT', { enabled: false })
    expect((await host('/api/guests/code', 'POST')).status).toBe(409)
    await expect(request(`https://127.0.0.1:${port}/`)).rejects.toThrow()
    const again = await host('/api/guests', 'PUT', { enabled: true })
    guestBase = `https://127.0.0.1:${again.body.port}`
  })
})

describe('studio routes', () => {
  it('records host tracks and saves a recording', async () => {
    const s = (await host('/api/sessions', 'POST', { title: 'Solo', mode: 'audio' })).body
    expect((await host(`/api/sessions/${s.id}/control`, 'POST', { action: 'jump' })).status).toBe(400)
    await host(`/api/sessions/${s.id}/control`, 'POST', { action: 'start' })
    const t = (await host(`/api/sessions/${s.id}/tracks`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: Date.now() })).body
    await request(`${base}/api/sessions/${s.id}/tracks/${t.id}/chunks?seq=0`, 'POST', WEBM, { Authorization: `Bearer ${TOKEN}` })
    expect((await request(`${base}/api/sessions/${s.id}/tracks/${t.id}/chunks?seq=x`, 'POST', Buffer.from('a'), { Authorization: `Bearer ${TOKEN}` })).status).toBe(400)
    await host(`/api/sessions/${s.id}/tracks/${t.id}/end`, 'POST', { durationMs: 500 })
    expect((await host(`/api/sessions/${s.id}/save`, 'POST', { title: 'Solo', durationMs: 0 })).status).toBe(409)
    expect((await request(`${base}/api/sessions/${s.id}/tracks/${t.id}/chunks?seq=5`, 'POST', WEBM, { Authorization: `Bearer ${TOKEN}` })).body).toMatchObject({ next: 1 })
    await host(`/api/sessions/${s.id}/control`, 'POST', { action: 'stop' })
    const [saved, again] = await Promise.all([
      host(`/api/sessions/${s.id}/save`, 'POST', { title: 'Solo take', durationMs: 0 }),
      new Promise<Reply>((r) => setTimeout(() => void host(`/api/sessions/${s.id}/save`, 'POST', { title: 'Twice', durationMs: 0 }).then(r), 5)),
    ])
    expect(again.status).toBe(409)
    expect(saved.body).toMatchObject({ title: 'Solo take', mode: 'audio', tracks: [{ id: 'host-mic', kind: 'mic' }] })
    expect(saved.body.video).toBeUndefined()
    const media = await request(`${base}/api/recordings/${s.id}/track-host-mic.webm?token=${TOKEN}`)
    expect(media.status).toBe(200)
    expect((await host('/api/sessions/bad..id')).status).toBe(404)
    expect((await host('/api/sessions/nope-x')).status).toBe(404)
  })

  it('refuses the API without the token', async () => {
    expect((await request(`${base}/api/sessions`, 'POST', { title: 'x', mode: 'audio' })).status).toBe(401)
    expect((await request(`${base}/api/guests`)).status).toBe(401)
  })
})

describe('pairing rules', () => {
  it('blocks an address after five wrong codes without touching the host code', async () => {
    let now = 0
    const devices = new Devices(await tempDir(), () => now)
    const { code } = devices.newCode()
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < FAILURES; i += 1) await expect(devices.pair(wrong, 'x', 'mallory')).rejects.toThrow('wrong')
    await expect(devices.pair(code, 'x', 'mallory')).rejects.toThrow('wait ten minutes')
    expect(devices.liveCodes()).toBe(1)
    expect((await devices.pair(code, 'Ada', 'ada')).device.name).toBe('Ada')
    expect(devices.liveCodes()).toBe(0)
    now += BLOCK_MS + 1
    const next = devices.newCode()
    expect((await devices.pair(next.code, 'M', 'mallory')).device.name).toBe('M')
  })

  it('counts failures in their own window, so slow guessing still gets blocked', async () => {
    let now = 0
    const devices = new Devices(await tempDir(), () => now)
    const { code } = devices.newCode()
    const wrong = code === '000000' ? '111111' : '000000'
    for (let i = 0; i < FAILURES; i += 1) {
      await expect(devices.pair(wrong, 'x', 'slow')).rejects.toThrow('wrong')
      now += 60_000
    }
    await expect(devices.pair(code, 'x', 'slow')).rejects.toThrow('wait ten minutes')
  })

  it('keeps one code at a time, expires it, and limits attempts overall', async () => {
    let now = 0
    const devices = new Devices(await tempDir(), () => now)
    const old = devices.newCode()
    const fresh = devices.newCode()
    if (old.code !== fresh.code) await expect(devices.pair(old.code, 'x', 'a')).rejects.toThrow('wrong')
    now += 5 * 60_000 + 1
    await expect(devices.pair(fresh.code, 'x', 'b')).rejects.toThrow('expired')
    for (let i = 0; i < PAIR_RATE; i += 1) await devices.pair('999999', 'x', `ip${i}`).catch(() => undefined)
    // a blocked address is refused before it can spend the shared budget
    await expect(devices.pair('999999', 'x', 'last')).rejects.toThrow('too many attempts')
  })

  it('reads the cookie, names a device, expires idle devices and keeps a damaged file', async () => {
    expect(tokenFromCookie('a=b; __Host-formrec_device=tok=en; c=d')).toBe('tok=en')
    expect(tokenFromCookie(undefined)).toBeUndefined()
    expect(deviceCookie('t')).toMatch(/^__Host-formrec_device=t; HttpOnly; Secure; SameSite=Strict; Path=\//)
    let now = 0
    const dir = await tempDir()
    const devices = new Devices(dir, () => now)
    const { device, token } = await devices.pair(devices.newCode().code, '   ')
    expect(device.name).toBe('Guest')
    expect(device.id).toMatch(/^[0-9a-f]{16}$/)
    expect(await devices.deviceFor('wrong')).toBeUndefined()
    expect((await devices.deviceFor(token))?.id).toBe(device.id)
    now += DEVICE_MAX_IDLE_MS + 1
    expect(await devices.deviceFor(token)).toBeUndefined()
    const damaged = await tempDir()
    await writeFile(path.join(damaged, 'devices.json'), '{oops')
    expect(await new Devices(damaged).list()).toEqual([])
    expect((await readdir(damaged)).some((f) => f.startsWith('devices.json.damaged-'))).toBe(true)
  })

  it('does not lose a device when two pair at once', async () => {
    const devices = new Devices(await tempDir())
    const a = devices.newCode()
    const first = devices.pair(a.code, 'A', 'a')
    await first
    const b = devices.newCode()
    await Promise.all([devices.pair(b.code, 'B', 'b'), devices.remove('nothing')])
    expect((await devices.list()).map((d) => d.name).sort()).toEqual(['A', 'B'])
  })
})

describe('room', () => {
  it('tracks presence and refuses guest-to-guest signals and oversized ones', () => {
    let now = 0
    const room = new Room(() => now)
    room.checkIn('a', 'Ada', 'recording')
    room.checkIn('a', 'Ada', 'bogus')
    expect(room.guests()).toEqual([{ id: 'a', name: 'Ada', status: 'recording', seen: 0, online: true }])
    now = 10_000
    expect(room.guests()[0]?.online).toBe(false)
    expect(() => room.send('a', 'b', {})).toThrow('guests signal the host only')
    expect(() => room.send('host', 'a', 'x'.repeat(70_000))).toThrow('too large')
    room.send('host', 'a', 1)
    room.forget('a')
    expect(room.receive('a', 0)).toEqual([])
  })

  it('gives each recipient its own queue and caps what one guest can leave waiting', () => {
    const room = new Room()
    for (let i = 0; i < MAX_PENDING_PER_SENDER; i += 1) room.send('spam', 'host', i)
    expect(() => room.send('spam', 'host', 'more')).toThrow('too many signals waiting')
    room.send('ada', 'host', 'offer')
    room.send('host', 'ada', 'answer')
    expect(room.receive('ada', 0).map((s) => s.data)).toEqual(['answer'])
    const all = room.receive('host', 0)
    expect(all.at(-1)?.data).toBe('offer')
    expect(room.receive('host', all.at(-1)!.n)).toEqual([])
    expect(() => room.send('spam', 'host', 'now there is room')).not.toThrow()
  })

  it('tells the host to hang up on a forgotten guest, and on everyone when guests go off', () => {
    const room = new Room()
    room.checkIn('a', 'Ada')
    room.checkIn('b', 'Bo')
    room.forget('a')
    expect(room.receive('host', 0).map((s) => [s.from, s.data])).toEqual([['a', { type: 'bye' }]])
    room.forgetAll()
    expect(room.receive('host', 1).map((s) => s.from)).toEqual(['b'])
    expect(room.guests()).toEqual([])
  })
})

describe('tls', () => {
  it('makes a certificate for the given addresses, reuses it, and remakes it when they change', async () => {
    const dir = await tempDir()
    const first = await loadTls(dir, ['192.0.2.20'])
    expect(new X509Certificate(first.cert).subjectAltName).toContain('IP Address:192.0.2.20')
    expect((await loadTls(dir, ['192.0.2.20'])).fingerprint).toBe(first.fingerprint)
    expect((await loadTls(dir, ['192.0.2.21'])).fingerprint).not.toBe(first.fingerprint)
    expect(lanAddresses({ en0: [{ address: '192.0.2.5', family: 'IPv4', internal: false } as never, { address: '127.0.0.1', family: 'IPv4', internal: true } as never], x: [{ address: '169.254.1.1', family: 'IPv4', internal: false } as never] })).toEqual(['192.0.2.5'])
  })
})

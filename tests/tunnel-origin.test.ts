/**
 * The tunnel crossed with share: the public origin the tunnel reaches (a PublicShareServer on 127.0.0.1) answers share
 * pages with og:url and oEmbed built on the tunnel's address, lists nothing on its front page while the LAN listener
 * still lists, rate limits viewers by the address the tunnel reports (CF-Connecting-IP, else the last X-Forwarded-For
 * hop) more strictly than the LAN's, and the owner's share API lists the tunnel link before the LAN links. Needs
 * `npm run build` (the share page template is in dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { shareLinks } from '../src/features/share/origin.js'
import { getShare } from '../src/features/share/store.js'
import { tempDir } from './helpers.js'
import { writeFakeCloudflared } from './tunnel-fake.js'

const TOKEN = 'o'.repeat(40)
const WEB = path.resolve('dist/web')
const TUNNEL = 'https://fake-1.trycloudflare.com'
const TUNNEL_HOST = 'fake-1.trycloudflare.com'
let app: App
let base: string
let dataDir: string
let origin: string
let lan: string
let alpha = ''
let bravo = ''
let charlie = ''

interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) })
/** A request as the tunnel makes it: Host and Origin are the public host's; extra headers carry the viewer's address. */
const viaTunnel = (p: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) =>
  request(`${origin}${p}`, method, body, { Host: TUNNEL_HOST, ...(method === 'POST' ? { Origin: TUNNEL } : {}), ...extra })
const onLan = (p: string, method = 'GET', body?: unknown) => request(`${lan}${p}`, method, body, method === 'POST' ? { Origin: lan } : {})

async function recording(id: string, title: string): Promise<void> {
  const library = app.features.library
  await library.prepare(id)
  await writeFile(path.join(library.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await library.save({
    formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
    chapters: [{ stepId: 'a', title: 'Opening', say: 'Hello there', startMs: 0, endMs: 20_000, code: [] }],
  })
}

beforeAll(async () => {
  process.env['FORMREC_TUNNEL_PORT'] = '0'
  process.env['FAKE_CF_DIR'] = await tempDir('formrec-tunnel-fake-')
  dataDir = await tempDir('formrec-tunnel-origin-')
  await writeFakeCloudflared(path.join(dataDir, 'bin'))
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  lan = `https://127.0.0.1:${on.body.listener.port}`
  await recording('alpha', 'Alpha tour')
  await recording('bravo', 'Bravo tour')
  alpha = (await owner('/api/share/recordings/alpha', 'PUT', { privacy: 'link', listed: true })).body.share.shareId
  bravo = (await owner('/api/share/recordings/bravo', 'PUT', { privacy: 'password', password: 'open sesame' })).body.share.shareId
  await recording('charlie', 'Charlie tour')
  charlie = (await owner('/api/share/recordings/charlie', 'PUT', { privacy: 'password', password: 'open sesame' })).body.share.shareId
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
  delete process.env['FORMREC_TUNNEL_PORT']
})

describe('share links with the tunnel', () => {
  it('have no tunnel link while it is off', async () => {
    const view = await owner('/api/share/recordings/alpha')
    expect(view.body.links).toHaveLength(1)
    expect(view.body.links[0]).toMatch(new RegExp(`^https://[0-9.]+:\\d+/v/${alpha}$`))
  })

  it('start the tunnel: its link comes before the LAN links in GET /api/share/recordings/:id, in the Shared list and for other processes', async () => {
    const started = await owner('/api/tunnel/start', 'POST')
    expect(started.status).toBe(200)
    expect(started.body.status.url).toBe(TUNNEL)
    origin = `http://127.0.0.1:${started.body.status.port}`
    const view = await owner('/api/share/recordings/alpha')
    expect(view.body.links[0]).toBe(`${TUNNEL}/v/${alpha}`)
    expect(view.body.links[1]).toMatch(new RegExp(`^https://[0-9.]+:\\d+/v/${alpha}$`))
    expect(view.body.embed.src).toBe(`${TUNNEL}/e/${alpha}`)
    const list = await owner('/api/share/shares')
    expect(list.body.shares.find((s: any) => s.recordingId === 'alpha').links[0]).toBe(`${TUNNEL}/v/${alpha}`)
    // The MCP process has no tunnel object: it answers the same links from state.json.
    const share = (await getShare(app.features.library, 'alpha'))!
    expect((await shareLinks(app.features.library, 'alpha', share, undefined))[0]).toBe(`${TUNNEL}/v/${alpha}`)
  })
})

describe('the public origin', () => {
  it('builds og:url, the oEmbed link and the embed on the tunnel address, not the loopback one', async () => {
    const page = await viaTunnel(`/v/${alpha}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain(`<meta property="og:url" content="${TUNNEL}/v/${alpha}">`)
    expect(page.text).toContain(`${TUNNEL}/oembed?format=json`)
    expect(page.text).toContain(encodeURIComponent(`${TUNNEL}/v/${alpha}`))
    expect(page.text).not.toContain('127.0.0.1')
    const oembed = await viaTunnel(`/oembed?format=json&url=${encodeURIComponent(`${TUNNEL}/v/${alpha}`)}`)
    expect(oembed.status).toBe(200)
    expect(oembed.body.provider_url).toBe(TUNNEL)
    expect(oembed.body.html).toContain(`src="${TUNNEL}/e/${alpha}"`)
    expect(oembed.body.title).toBe('Alpha tour')
    expect((await viaTunnel(`/e/${alpha}`)).status).toBe(200)
  })

  it('lists nothing on its front page, answers a plain page, disallows robots; the LAN listener still lists', async () => {
    const front = await viaTunnel('/')
    expect(front.status).toBe(200)
    expect(front.text).toContain('data-sv-public')
    expect(front.text).not.toContain('Alpha tour')
    expect(front.text).not.toContain(alpha)
    expect((await viaTunnel('/robots.txt')).text).toContain('Disallow: /')
    expect(front.headers['x-robots-tag']).toContain('noindex')
    const lanFront = await onLan('/')
    expect(lanFront.text).toContain('Alpha tour')
    expect(lanFront.text).toContain(`data-sv-listed="${alpha}"`)
  })

  it('shows a signed-in viewer only their own shares on the front page, never the LAN\'s listed ones', async () => {
    await recording('delta', 'Delta tour')
    const delta = (await owner('/api/share/recordings/delta', 'PUT', { privacy: 'people', people: ['ana@example.com'], listed: true })).body.share.shareId
    const stranger = await viaTunnel('/')
    expect(stranger.text).not.toContain('Delta tour')
    expect(stranger.text).not.toContain(delta)
    await viaTunnel('/s-api/verify/start', 'POST', { shareId: delta, email: 'ana@example.com' })
    const codes = (await owner('/api/share/recordings/delta/codes')).body.codes
    expect(codes).toHaveLength(1)
    const fin = await viaTunnel('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code })
    expect(fin.status).toBe(200)
    const cookie = String(fin.headers['set-cookie']?.[0]).split(';')[0]!
    const mine = await viaTunnel('/', 'GET', undefined, { Cookie: cookie })
    expect(mine.text).toContain('data-sv-public')
    expect(mine.text).toContain('Delta tour')
    expect(mine.text).toContain(`data-sv-listed="${delta}"`)
    // Alpha is listed for everyone on the LAN, and is not this viewer's own.
    expect(mine.text).not.toContain('Alpha tour')
    expect((await onLan('/')).text).toContain('Alpha tour')
  })

  it('answers only the share routes: no owner API, no token, no recordings list', async () => {
    for (const p of ['/api/recordings', '/api/tunnel', '/api/share/shares', '/index.html', '/s-api/brand/../../x']) {
      const r = await viaTunnel(p, 'GET', undefined, { Authorization: `Bearer ${TOKEN}` })
      expect(r.status, p).toBe(404)
      expect(r.text).not.toContain(TOKEN)
    }
  })

  it('sets cookies Secure and HttpOnly', async () => {
    const r = await viaTunnel(`/s-api/${bravo}/unlock`, 'POST', { password: 'open sesame' }, { 'CF-Connecting-IP': '198.51.100.200' })
    expect(r.status).toBe(200)
    const cookie = String(r.headers['set-cookie']?.[0])
    expect(cookie).toContain('Secure')
    expect(cookie).toContain('HttpOnly')
    const watched = await viaTunnel(`/s-api/${bravo}/media/video`, 'GET', undefined, { Cookie: cookie.split(';')[0]! })
    expect(watched.status).toBe(200)
  })
})

describe('rate limits on the public origin', () => {
  const wrong = (extra: Record<string, string>) => viaTunnel(`/s-api/${bravo}/unlock`, 'POST', { password: 'nope' }, extra)

  it('key on CF-Connecting-IP and are stricter than the LAN listener\'s', async () => {
    const mine = { 'CF-Connecting-IP': '203.0.113.7' }
    const codes: number[] = []
    for (let i = 0; i < 6; i += 1) codes.push((await wrong(mine)).status)
    expect(codes).toEqual([401, 401, 401, 401, 429, 429])
    // Another viewer behind the same tunnel is not locked out.
    expect((await wrong({ 'CF-Connecting-IP': '203.0.113.8' })).status).toBe(401)
    expect((await wrong({ 'CF-Connecting-IP': '2001:db8::5' })).status).toBe(401)
  })

  it('are looser on the LAN listener, which allows ten tries', async () => {
    const lanCodes: number[] = []
    for (let i = 0; i < 11; i += 1) lanCodes.push((await onLan(`/s-api/${charlie}/unlock`, 'POST', { password: 'nope' })).status)
    expect(lanCodes).toEqual([401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 429])
  })

  it('fall back to the last X-Forwarded-For hop, never the first (the viewer can write that one)', async () => {
    const codes: number[] = []
    for (let i = 0; i < 5; i += 1) codes.push((await wrong({ 'X-Forwarded-For': `10.9.9.${i}, 198.51.100.9` })).status)
    expect(codes).toEqual([401, 401, 401, 401, 429])
    expect((await wrong({ 'X-Forwarded-For': '10.9.9.1, 198.51.100.10' })).status).toBe(401)
    // Junk in the header is not a key: the socket's address stands in.
    expect((await wrong({ 'CF-Connecting-IP': 'not-an-ip', 'X-Forwarded-For': 'junk' })).status).toBe(401)
  })

  it('cover verify, identify and events too', async () => {
    const start = (ip: string) => viaTunnel('/s-api/verify/start', 'POST', { shareId: bravo, email: 'a@example.com' }, { 'CF-Connecting-IP': ip })
    const verify: number[] = []
    for (let i = 0; i < 5; i += 1) verify.push((await start('192.0.2.1')).status)
    expect(verify).toEqual([200, 200, 200, 200, 429])
    const finish = (ip: string) => viaTunnel('/s-api/verify/finish', 'POST', { email: 'a@example.com', code: '000000' }, { 'CF-Connecting-IP': ip })
    const done: number[] = []
    for (let i = 0; i < 9; i += 1) done.push((await finish('192.0.2.2')).status)
    expect(done).toEqual([401, 401, 401, 401, 401, 401, 401, 429, 429])
    const event = (visit: string, ip: string) => viaTunnel(`/s-api/${alpha}/events`, 'POST', { type: 'view', visit }, { 'CF-Connecting-IP': ip })
    const events: number[] = []
    for (let i = 0; i < 41; i += 1) events.push((await event('visitaaaaaa1', '192.0.2.3')).status)
    expect(events.slice(0, 40).every((s) => s === 201)).toBe(true)
    expect(events[40]).toBe(429)
    // Identify (email gate) is capped per address as well, and a visit id the viewer picks does not reset it.
    expect((await viaTunnel(`/s-api/${alpha}/events`, 'POST', { type: 'view', visit: 'visitbbbbbb1' }, { 'CF-Connecting-IP': '192.0.2.3' })).status).toBe(201)
    await owner('/api/share/recordings/alpha', 'PUT', { requireEmail: 'ask' })
    const identify = (ip: string) => viaTunnel(`/s-api/${alpha}/identify`, 'POST', { skip: true }, { 'CF-Connecting-IP': ip })
    const ids: number[] = []
    for (let i = 0; i < 11; i += 1) ids.push((await identify('192.0.2.4')).status)
    expect(ids.slice(0, 10).every((s) => s === 200)).toBe(true)
    expect(ids[10]).toBe(429)
    await owner('/api/share/recordings/alpha', 'PUT', { requireEmail: 'off' })
  }, 30_000)
})

describe('stop', () => {
  it('takes the tunnel link out of the share and out of state.json', async () => {
    const stopped = await owner('/api/tunnel/stop', 'POST')
    expect(stopped.body.status.state).toBe('off')
    const view = await owner('/api/share/recordings/alpha')
    expect(view.body.links.every((l: string) => !l.startsWith(TUNNEL))).toBe(true)
    await expect(viaTunnel(`/v/${alpha}`)).rejects.toThrow()
  })
})

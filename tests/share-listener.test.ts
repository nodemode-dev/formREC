import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { readEvents } from '../src/features/share/store.js'
import { tempDir, TEST_WINDOW, WINDOW_HEADERS } from './helpers.js'

const TOKEN = 's'.repeat(40)
const WEB = path.resolve('dist/web')
let app: App
let base: string
let shareBase: string
let dataDir: string

interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  if (u.protocol === 'https:' && method === 'POST' && !('Origin' in headers)) headers = { ...headers, Origin: u.origin }
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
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

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}`, ...WINDOW_HEADERS })
const viewer = (p: string, method = 'GET', body?: unknown, cookie?: string) => request(`${shareBase}${p}`, method, body, cookie ? { Cookie: cookie } : {})
const cookieOf = (r: Reply): string => String(r.headers['set-cookie']?.[0] ?? '').split(';')[0]!

async function recording(id: string, title: string): Promise<void> {
  await app.features.library.prepare(id)
  await writeFile(path.join(app.features.library.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await app.features.library.save({
    formrec: 1, id, title, summary: `About ${title} <b>bold</b>`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
    chapters: [
      { stepId: 'a', title: 'Opening <script>', say: 'Hello there', startMs: 0, endMs: 8000, code: [] },
      { stepId: 'b', title: 'The second part', say: 'And then this', startMs: 8000, endMs: 20_000, code: [] },
    ],
  })
}

beforeAll(async () => {
  dataDir = await tempDir('formrec-share-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, windowKey: TEST_WINDOW })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  expect(on.status).toBe(200)
  expect(on.body.listener.enabled).toBe(true)
  shareBase = `https://127.0.0.1:${on.body.listener.port}`
  await recording('alpha', 'Alpha tour')
  await recording('bravo', 'Bravo tour')
  await recording('charlie', 'Charlie tour')
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
})

describe('share listener', () => {
  it('serves a link share with its text escaped, previews and no token', async () => {
    const made = await owner('/api/share/recordings/alpha', 'PUT', { privacy: 'link', speed: 1.5, showViews: true })
    expect(made.status).toBe(200)
    const id = made.body.share.shareId as string
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(made.body.links[0]).toMatch(new RegExp(`^https://[0-9.]+:\\d+/v/${id}$`))
    expect(made.body.share.password).toBeUndefined()
    const page = await viewer(`/v/${id}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('<meta property="og:title" content="Alpha tour">')
    expect(page.text).toContain('application/json+oembed')
    expect(page.text).toContain('Opening &lt;script&gt;')
    expect(page.text).not.toContain('<b>bold</b>')
    expect(page.text).toContain('"speed":1.5')
    expect(page.text).toContain('<div class="rv-pc" data-sv-bar></div>')
    expect(page.text).not.toContain(TOKEN)
    expect(page.headers['content-security-policy']).toContain("script-src 'self'")
    expect(page.headers['x-robots-tag']).toContain('noindex')
    expect(page.headers['set-cookie']).toBeUndefined()
    const video = await viewer(`/s-api/${id}/media/video`)
    expect(video.status).toBe(200)
    expect(video.headers['content-type']).toBe('video/webm')
    expect((await viewer(`/s-api/${id}/media/captions.vtt`)).text).toContain('WEBVTT')
    // Downloads are off by default.
    expect((await viewer(`/s-api/${id}/media/download`)).status).toBe(403)
    expect((await viewer('/s/share-view.js')).status).toBe(200)
    // The control bar is the app player's own files, byte for byte, not a copy.
    for (const [name, file] of [['player-controls.js', 'player-controls.js'], ['player-keys.js', 'player-keys.js'], ['view-kit.js', 'view-kit.js'], ['player-bar.css', 'styles/player-bar.css']] as const) {
      const served = await viewer(`/s/${name}`)
      expect(served.status, name).toBe(200)
      expect(served.text, name).toBe(await readFile(path.join(WEB, file), 'utf8'))
    }
  })

  it('answers only its fixed routes', async () => {
    const id = (await owner('/api/share/recordings/alpha')).body.share.shareId
    for (const p of ['/index.html', '/api/recordings', '/api/share/shares', '/s/../app.js', '/s/api.js', '/s/token', `/s-api/${id}/media/recording.json`, `/s-api/${id}/media/..%2Frecording.json`, `/v/${id}/x`, '/v/AAAAAAAAAAAAAAAAAAAAAA', '/demos/self-tour/video.webm']) {
      const r = await viewer(p)
      expect(r.status, p).not.toBe(200)
      expect(r.text).not.toContain(TOKEN)
    }
    expect((await viewer('/api/recordings', 'GET', undefined, undefined)).status).toBe(404)
    expect((await request(`${shareBase}/api/recordings`, 'GET', undefined, { Authorization: `Bearer ${TOKEN}` })).status).toBe(404)
    expect((await viewer('/robots.txt')).text).toContain('Disallow: /')
    // POST without this listener's Origin is refused.
    expect((await request(`${shareBase}/s-api/${id}/events`, 'POST', { type: 'view', visit: 'abcdefgh12' }, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await request(`${shareBase}/v/${id}`, 'DELETE')).status).toBe(405)
  })

  it('password shares need the password, and the cookie it gives', async () => {
    const made = await owner('/api/share/recordings/bravo', 'PUT', { privacy: 'password', password: 'open sesame' })
    expect(made.status).toBe(200)
    expect(made.body.share.hasPassword).toBe(true)
    const id = made.body.share.shareId
    const stored = await readFile(path.join(dataDir, 'recordings/bravo/share.json'), 'utf8')
    expect(stored).not.toContain('open sesame')
    const gate = await viewer(`/v/${id}`)
    expect(gate.text).toContain('data-sv-gate="password"')
    expect(gate.text).not.toContain('Bravo tour')
    expect(gate.text).not.toContain('The second part')
    expect((await viewer(`/s-api/${id}/media/video`)).status).toBe(403)
    expect((await viewer(`/s-api/${id}/media/poster`)).status).toBe(403)
    expect((await viewer(`/s-api/${id}/unlock`, 'POST', { password: 'wrong' })).status).toBe(401)
    const ok = await viewer(`/s-api/${id}/unlock`, 'POST', { password: 'open sesame' })
    expect(ok.status).toBe(200)
    const c = cookieOf(ok)
    expect(String(ok.headers['set-cookie'])).toMatch(/HttpOnly; Secure; SameSite=Lax/)
    expect((await viewer(`/v/${id}`, 'GET', undefined, c)).text).toContain('The second part')
    expect((await viewer(`/s-api/${id}/media/video`, 'GET', undefined, c)).status).toBe(200)
    // oEmbed hides protected shares unless private previews are on.
    const link = encodeURIComponent(`${shareBase}/v/${id}`)
    expect((await viewer(`/oembed?url=${link}`)).status).toBe(401)
  })

  it('people shares verify an email with a one-time code the owner sees', async () => {
    const made = await owner('/api/share/recordings/charlie', 'PUT', { privacy: 'people', people: ['Ana@Example.com'], message: 'For Ana' })
    expect(made.status).toBe(200)
    const id = made.body.share.shareId
    expect((await viewer(`/v/${id}`)).text).toContain('data-sv-gate="people"')
    const stranger = await viewer('/s-api/verify/start', 'POST', { shareId: id, email: 'eve@evil.example' })
    expect(stranger.status).toBe(200)
    expect((await owner('/api/share/recordings/charlie/codes')).body.codes).toEqual([])
    const start = await viewer('/s-api/verify/start', 'POST', { shareId: id, email: 'ana@example.com' })
    expect(start.body.note).toBe(stranger.body.note)
    const codes = (await owner('/api/share/recordings/charlie/codes')).body.codes
    expect(codes).toHaveLength(1)
    expect(codes[0].email).toBe('ana@example.com')
    expect((await viewer('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code === '000000' ? '111111' : '000000' })).status).toBe(401)
    const fin = await viewer('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code })
    expect(fin.status).toBe(200)
    const c = cookieOf(fin)
    expect((await viewer(`/v/${id}`, 'GET', undefined, c)).text).toContain('Charlie tour')
    // The front page lists it as shared with her.
    expect((await viewer('/', 'GET', undefined, c)).text).toContain(`data-sv-listed="${id}"`)
    expect((await viewer('/')).text).not.toContain(`data-sv-listed="${id}"`)
    // A code works once.
    expect((await viewer('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code })).status).toBe(401)
  })

  it('the email gate asks or requires, and anon_email names the viewer', async () => {
    const made = await owner('/api/share/recordings/alpha', 'PUT', { requireEmail: 'require' })
    const id = made.body.share.shareId
    expect((await viewer(`/v/${id}`)).text).toContain('data-sv-gate="email"')
    expect((await viewer(`/s-api/${id}/media/video`)).status).toBe(403)
    expect((await viewer(`/s-api/${id}/identify`, 'POST', { skip: true })).status).toBe(403)
    const named = await viewer(`/v/${id}?anon_email=sam%40example.org`)
    expect(named.text).toContain('data-sv-video')
    const c = cookieOf(named)
    const ev = await viewer(`/s-api/${id}/events`, 'POST', { type: 'view', visit: 'visit-one-1', atMs: 0 }, c)
    expect(ev.status).toBe(201)
    await owner('/api/share/recordings/alpha', 'PUT', { requireEmail: 'ask' })
    const skip = await viewer(`/s-api/${id}/identify`, 'POST', { skip: true })
    expect(skip.status).toBe(200)
    expect((await viewer(`/v/${id}`, 'GET', undefined, cookieOf(skip))).text).toContain('data-sv-video')
    const events = await readEvents(app.features.library, 'alpha')
    expect(events.at(-1)).toMatchObject({ type: 'view', shareId: id, email: 'sam@example.org', visit: 'visit-one-1' })
    const line = (await readFile(path.join(dataDir, 'recordings/alpha/share-events.jsonl'), 'utf8')).trim().split('\n').at(-1)!
    expect(Object.keys(JSON.parse(line)).sort()).toEqual(['atMs', 'email', 'shareId', 'ts', 'type', 'visit'])
    expect((await owner('/api/share/recordings/alpha')).body.views).toBe(1)
    expect((await viewer(`/s-api/${id}/events`, 'POST', { type: 'nope', visit: 'visit-one-1' })).status).toBe(400)
    await owner('/api/share/recordings/alpha', 'PUT', { requireEmail: 'off' })
  })

  it('expired and stopped links stop working', async () => {
    const id = (await owner('/api/share/recordings/alpha', 'PUT', { expiresAt: '2020-01-01T00:00:00.000Z' })).body.share.shareId
    const page = await viewer(`/v/${id}`)
    expect(page.status).toBe(410)
    expect(page.text).toContain('data-sv-gate="expired"')
    expect((await viewer(`/s-api/${id}/media/video`)).status).toBe(403)
    await owner('/api/share/recordings/alpha', 'PUT', { expiresInDays: 0 })
    expect((await viewer(`/v/${id}`)).status).toBe(200)
    const stop = await owner('/api/share/recordings/alpha', 'DELETE')
    expect(stop.body.stopped).toBe(true)
    expect((await viewer(`/v/${id}`)).status).toBe(404)
    const again = await owner('/api/share/recordings/alpha', 'PUT', { privacy: 'link' })
    expect(again.body.share.shareId).not.toBe(id)
  })

  it('downloads follow the share and the policy', async () => {
    const id = (await owner('/api/share/recordings/alpha', 'PUT', { download: true })).body.share.shareId
    const dl = await viewer(`/s-api/${id}/media/download`)
    expect(dl.status).toBe(200)
    expect(dl.headers['content-disposition']).toBe('attachment; filename="alpha-tour.webm"')
    await owner('/api/share/settings', 'PUT', { policy: { downloads: false } })
    expect((await viewer(`/s-api/${id}/media/download`)).status).toBe(403)
    expect((await viewer(`/v/${id}`)).text).toMatch(/data-sv-download [^>]*hidden/)
    await owner('/api/share/settings', 'PUT', { policy: { downloads: true } })
  })

  it('oEmbed answers for link shares with an iframe on this listener', async () => {
    const id = (await owner('/api/share/recordings/alpha')).body.share.shareId
    const r = await viewer(`/oembed?format=json&maxwidth=480&url=${encodeURIComponent(`https://evil.example:1/v/${id}`)}`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ version: '1.0', type: 'video', title: 'Alpha tour', width: 480, height: 270 })
    expect(r.body.html).toMatch(new RegExp(`^<iframe src="https://[0-9.]+:\\d+/e/${id}"`))
    expect(r.body.html).not.toContain('evil.example')
    expect((await viewer(`/oembed?url=${encodeURIComponent(`${shareBase}/v/nope`)}`)).status).toBe(404)
    expect((await viewer(`/oembed?format=xml&url=x`)).status).toBe(404)
    expect((await viewer(`/oembed?format=yaml&url=x`)).status).toBe(501)
    const embed = await viewer(`/e/${id}?hide_title=1&hide_speed=1`)
    expect(embed.headers['content-security-policy']).toContain('frame-ancestors *')
    expect(embed.text).not.toContain('data-sv-head')
    expect(embed.text).toContain('"hideSpeed":true')
  })

  it('the policy can keep agents (or everyone) from making link-only shares', async () => {
    await owner('/api/share/settings', 'PUT', { policy: { linkPrivacy: 'nobody' } })
    await owner('/api/share/recordings/bravo', 'DELETE')
    const r = await owner('/api/share/recordings/bravo', 'PUT', { privacy: 'link' })
    expect(r.status).toBe(403)
    await owner('/api/share/settings', 'PUT', { policy: { linkPrivacy: 'everyone' } })
  })

  it('branding: an accent stylesheet, a logo, and hiding FormRec branding', async () => {
    const png = await readFile(path.join(WEB, 'brand/icon-dark-32.png'))
    expect((await request(`${base}/api/share/logo`, 'PUT', png, { Authorization: `Bearer ${TOKEN}`, ...WINDOW_HEADERS })).status).toBe(200)
    expect((await request(`${base}/api/share/logo`, 'PUT', Buffer.from('not a png at all, really not'), { Authorization: `Bearer ${TOKEN}`, ...WINDOW_HEADERS })).status).toBe(400)
    await owner('/api/share/settings', 'PUT', { branding: { accent: '#3366ff', name: 'Team <x>', hideBranding: true } })
    const id = (await owner('/api/share/recordings/alpha')).body.share.shareId
    const page = await viewer(`/v/${id}`)
    expect(page.text).toContain(`/s-api/${id}/brand.css`)
    expect(page.text).toContain('Team &lt;x&gt;')
    expect(page.text).toMatch(/data-sv-made hidden/)
    expect(page.text).toContain('data-sv-logo')
    expect((await viewer(`/s-api/${id}/brand.css`)).text).toContain('--accent-color: #3366ff')
    expect((await viewer('/s-api/brand/logo')).headers['content-type']).toBe('image/png')
    expect((await owner('/api/share/settings', 'PUT', { branding: { accent: 'red;}' } })).status).toBe(400)
  })

  it('lists shares for the Shared list and filters them', async () => {
    const all = await owner('/api/share/shares')
    expect(all.body.shares.map((s: any) => s.recordingId).sort()).toEqual(['alpha', 'charlie'])
    expect((await owner('/api/share/shares?q=charlie')).body.shares).toHaveLength(1)
    expect(all.body.shares[0].embed.responsive).toContain('/e/')
  })
})

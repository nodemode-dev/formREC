/**
 * The live link on the share servers: the gates answer as /v/ does (a password, people with a one-time code, nobody
 * else), the picture's files are served by their fixed names only and a traversal is refused, an ended link says it
 * ended (or goes to the recording's share page when that is open to the viewer), the tunnel's public server answers it
 * too, and a relay never takes the live files. Real servers on port 0; the files are placed by the test, so no FFmpeg.
 * Needs `npm run build` (the page template is served from dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { PublicShareServer } from '../src/features/share/listener.js'
import { listenerDepsFor, runtimeFor } from '../src/features/share/runtime.js'
import { Sessions } from '../src/store/sessions.js'
import { allowed } from '../src/relay/allow.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'a'.repeat(40)

let app: App
let base: string
let share: string
let sessions: Sessions

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'live-view.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-live-http-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  share = `https://127.0.0.1:${on.listener.port}`
  sessions = new Sessions(app.features.library)
}, 60_000)
afterAll(async () => {
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

async function owner(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

/** A request to a share server (self-signed on the LAN listener), with cookies and an Origin when it posts. */
function ask(url: string, o: { method?: string; cookie?: string; body?: unknown } = {}): Promise<Reply> {
  const target = new URL(url)
  const client = target.protocol === 'https:' ? https : http
  const payload = o.body === undefined ? undefined : JSON.stringify(o.body)
  return new Promise((resolve, reject) => {
    const req = client.request(target, {
      method: o.method ?? 'GET', rejectUnauthorized: false,
      headers: { ...(o.cookie ? { Cookie: o.cookie } : {}), ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Origin: target.origin } : {}) },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const cookieOf = (r: Reply): string => (r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ')

/** A take that is ready to record, with a live link on it. */
async function linked(input: Record<string, unknown>): Promise<{ sessionId: string; liveId: string }> {
  const session = await sessions.create('Live link http', 'screen')
  const made = await owner(`/api/live/${session.id}/link`, 'POST', input)
  expect(made.error, JSON.stringify(made)).toBeUndefined()
  return { sessionId: session.id, liveId: made.link.liveId }
}

describe('the live link on the share servers', () => {
  it('answers a password link as /v/ does: a gate, a refusal, the password, then the page for that browser only', async () => {
    const a = await linked({ privacy: 'password', password: 'hunter22', title: 'Secret demo' })
    const b = await linked({ privacy: 'password', password: 'hunter22' })
    const gate = await ask(`${share}/l/${a.liveId}`)
    expect(gate.status).toBe(200)
    expect(gate.body).toContain('data-sv-gate="password"')
    expect(gate.body).toContain(`data-share-id="${a.liveId}"`)
    expect(gate.body).not.toContain('data-live-view')
    expect(gate.body).not.toContain('Secret demo')
    expect(gate.headers['content-security-policy']).toContain("script-src 'self'")
    for (const f of ['state', 'index.m3u8', 'init.mp4', 'seg-0.m4s']) expect((await ask(`${share}/s-api/${a.liveId}/live/${f}`)).status, f).toBe(403)
    const wrong = await ask(`${share}/s-api/${a.liveId}/unlock`, { method: 'POST', body: { password: 'nope' } })
    expect(wrong.status).toBe(401)
    const right = await ask(`${share}/s-api/${a.liveId}/unlock`, { method: 'POST', body: { password: 'hunter22' } })
    expect(right.status).toBe(200)
    expect(String(right.headers['set-cookie'])).toContain(`frs_pw_${a.liveId}=`)
    expect(String(right.headers['set-cookie'])).toMatch(/HttpOnly/)
    const cookie = cookieOf(right)
    const page = await ask(`${share}/l/${a.liveId}`, { cookie })
    expect(page.body).toContain('data-live-view')
    expect(page.body).toContain('Secret demo')
    expect(page.body).toContain('data-lv="waiting"')
    expect(JSON.parse((await ask(`${share}/s-api/${a.liveId}/live/state`, { cookie })).body)).toEqual({ state: 'waiting' })
    // The password of one link does not open another.
    expect((await ask(`${share}/l/${b.liveId}`, { cookie })).body).toContain('data-sv-gate="password"')
    // The same try limit as /v/: the eleventh wrong password in a minute is refused.
    let last = 0
    for (let i = 0; i < 12; i += 1) last = (await ask(`${share}/s-api/${b.liveId}/unlock`, { method: 'POST', body: { password: `wrong-${i}` } })).status
    expect(last).toBe(429)
  })

  it('answers a people link as /v/ does: only the people it names get a code, and the code opens it', async () => {
    const { liveId } = await linked({ privacy: 'people', people: ['ana@example.com'], domains: ['team.example.org'] })
    const gate = await ask(`${share}/l/${liveId}`)
    expect(gate.body).toContain('data-sv-gate="people"')
    const access = runtimeFor(app.features).access
    // An email the link does not name gets the same answer and no code.
    const eve = await ask(`${share}/s-api/verify/start`, { method: 'POST', body: { shareId: liveId, email: 'eve@example.net' } })
    expect(eve.status).toBe(200)
    expect(access.pending(liveId)).toEqual([])
    const ana = await ask(`${share}/s-api/verify/start`, { method: 'POST', body: { shareId: liveId, email: 'ana@example.com' } })
    expect(ana.body).toBe(eve.body)
    const [pending] = access.pending(liveId)
    expect(pending?.email).toBe('ana@example.com')
    const bad = await ask(`${share}/s-api/verify/finish`, { method: 'POST', body: { email: 'ana@example.com', code: pending!.code === '000000' ? '000001' : '000000' } })
    expect(bad.status).toBe(401)
    const done = await ask(`${share}/s-api/verify/finish`, { method: 'POST', body: { email: 'ana@example.com', code: pending!.code } })
    expect(done.status).toBe(200)
    const page = await ask(`${share}/l/${liveId}`, { cookie: cookieOf(done) })
    expect(page.body).toContain('data-live-view')
    // A domain the link names is let in too; a verified stranger is not.
    const bo = access.setIdentity('bo@team.example.org', true)
    expect((await ask(`${share}/l/${liveId}`, { cookie: `frs_id=${bo}` })).body).toContain('data-live-view')
    const stranger = access.setIdentity('eve@example.net', true)
    expect((await ask(`${share}/l/${liveId}`, { cookie: `frs_id=${stranger}` })).body).toContain('data-sv-gate=')
  })

  it('serves the picture by its fixed names only, and refuses a traversal and every other name', async () => {
    const { sessionId, liveId } = await linked({ privacy: 'link' })
    const dir = path.join(app.features.library.folder(sessionId), 'live')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'index.m3u8'), '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\nseg-3.m4s\n')
    await writeFile(path.join(dir, 'init.mp4'), Buffer.from('init-bytes'))
    await writeFile(path.join(dir, 'seg-3.m4s'), Buffer.from('segment-bytes'))
    await writeFile(path.join(dir, 'other.txt'), 'not for viewers')
    await writeFile(path.join(app.features.library.folder(sessionId), 'secret.txt'), 'the recording folder')
    const at = (name: string) => `${share}/s-api/${liveId}/live/${name}`
    const playlist = await ask(at('index.m3u8'))
    expect([playlist.status, playlist.headers['content-type']]).toEqual([200, 'application/vnd.apple.mpegurl'])
    expect(playlist.body).toContain('seg-3.m4s')
    const init = await ask(at('init.mp4'))
    expect([init.status, init.headers['content-type'], init.body]).toEqual([200, 'video/mp4', 'init-bytes'])
    expect((await ask(at('seg-3.m4s'))).body).toBe('segment-bytes')
    expect((await ask(at('seg-3.m4s'))).headers['x-content-type-options']).toBe('nosniff')
    expect((await ask(at('seg-4.m4s'))).status).toBe(404)
    for (const bad of ['other.txt', '..%2Fsecret.txt', '..%2F..%2Frecording.json', '%2e%2e%2fsecret.txt', '..', 'seg-3.m4s%00', 'seg-3.m4s%2F', 'seg-%2e%2e.m4s', 'track-host-screen.webm', 'session.json', 'SEG-3.M4S', 'seg-3.m4s.tmp', 'index.m3u8%20']) {
      const r = await ask(at(bad))
      expect([404, 400], bad).toContain(r.status)
      expect(r.body, bad).not.toContain('the recording folder')
      expect(r.body, bad).not.toContain('not for viewers')
    }
    // A longer path is not a live file either.
    expect((await ask(`${share}/s-api/${liveId}/live/index.m3u8/extra`)).status).toBe(404)
    expect((await ask(`${share}/s-api/${liveId}/live/..%2f..%2f..%2fsecret.txt/x`)).status).toBe(404)
    // With the playlist there, the page says live.
    expect(JSON.parse((await ask(at('state'))).body)).toEqual({ state: 'live' })
    expect((await ask(`${share}/l/${liveId}`)).body).toContain('data-lv="live"')
    // Only GET and HEAD read the picture; a post is refused by the server's own rules.
    expect((await ask(at('index.m3u8'), { method: 'POST', body: {} })).status).toBeGreaterThanOrEqual(400)
  })

  it('says it ended when the link is turned off, serves nothing more, and goes to the share page only when the recording is shared and open to the viewer', async () => {
    const { sessionId, liveId } = await linked({ privacy: 'link' })
    const dir = path.join(app.features.library.folder(sessionId), 'live')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'index.m3u8'), '#EXTM3U\n')
    expect((await ask(`${share}/s-api/${liveId}/live/index.m3u8`)).status).toBe(200)
    expect((await owner(`/api/live/${sessionId}/link`, 'DELETE')).link.ended).toBe(true)
    // The take went on and the link ended: its files are not served any more, and the record says ended.
    expect((await ask(`${share}/s-api/${liveId}/live/index.m3u8`)).status).toBe(404)
    const ended = await ask(`${share}/l/${liveId}`)
    expect(ended.status).toBe(200)
    expect(ended.body).toContain('data-lv="ended"')
    expect(ended.body).toContain('This live has ended')
    expect(JSON.parse((await ask(`${share}/s-api/${liveId}/live/state`)).body)).toEqual({ state: 'ended' })
    expect((await owner(`/api/live/${sessionId}/link`, 'DELETE')).error).toMatch(/no live link/)
    // The take is saved as a recording and shared with a password: the live link does not hand out that share.
    const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
    const lib = app.features.library
    await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder(sessionId), 'video.webm'))
    await lib.save({ ...rec, id: sessionId, video: 'video.webm' })
    const locked = await owner(`/api/share/recordings/${sessionId}`, 'PUT', { privacy: 'password', password: 'swordfish' })
    expect((await ask(`${share}/l/${liveId}`)).body).toContain('data-lv="ended"')
    const open = await owner(`/api/share/recordings/${sessionId}`, 'PUT', { privacy: 'link' })
    expect(open.share.shareId).toBe(locked.share.shareId)
    const moved = await ask(`${share}/l/${liveId}`)
    expect([moved.status, moved.headers['location']]).toEqual([302, `/v/${open.share.shareId}`])
    expect(JSON.parse((await ask(`${share}/s-api/${liveId}/live/state`)).body)).toEqual({ state: 'ended', next: `/v/${open.share.shareId}` })
  })

  it('is answered by the tunnel\'s public server as well, and the relay never takes a live file', async () => {
    const { liveId } = await linked({ privacy: 'link', title: 'Through the tunnel' })
    const server = new PublicShareServer(listenerDepsFor(app.features, runtimeFor(app.features).access), { origin: () => 'https://live.example.test' })
    const info = await server.start('127.0.0.1', 0)
    try {
      const page = await ask(`http://127.0.0.1:${info.port}/l/${liveId}`)
      expect(page.status).toBe(200)
      expect(page.body).toContain('Through the tunnel')
      expect(page.body).toContain('/s/live-view.js')
      expect((await ask(`http://127.0.0.1:${info.port}/s/live-view.js`)).status).toBe(200)
      expect((await ask(`http://127.0.0.1:${info.port}/s/live-hls.js`)).status).toBe(200)
      expect((await ask(`http://127.0.0.1:${info.port}/s/live-view.css`)).status).toBe(200)
      expect((await ask(`http://127.0.0.1:${info.port}/l/not-a-live-id`)).status).toBe(404)
    } finally {
      await server.stop()
    }
    // What may be pushed to a relay is the recording's files by name: the live folder's are none of them.
    for (const name of ['index.m3u8', 'seg-0.m4s', 'seg-12.m4s', 'live/index.m3u8', 'live/init.mp4', 'live']) expect(allowed(name), name).toBeUndefined()
    // init.mp4 fits the rule for a recording's own exported video, which a publish checks against what the recording names
    // as its video: a take's recording never does, and the live folder (a folder, so no name at all) is gone by then.
    expect(allowed('init.mp4')?.main).toBe(true)
  })
})

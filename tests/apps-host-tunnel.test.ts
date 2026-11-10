/**
 * The integration apps on the tunnel's public origin, with no relay: the tunnel (a fake cloudflared) reaches the
 * PublicShareServer on 127.0.0.1, which mounts /apps/<id>/ over this computer's data folder with the real AppContext;
 * its events come from the local share and engage events. A Slack DM on a viewer's comment, a Salesforce Task and a
 * HubSpot timeline event on an identified view, Figma frames, the /brand/ marks, and the settings kept locally (0600).
 * Needs `npm run build` (dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tunnelFor } from '../src/features/tunnel/runtime.js'
import { hubspotApp } from '../src/apps/hubspot.js'
import { salesforceApp } from '../src/apps/salesforce.js'
import type { AppEvent } from '../src/apps/types.js'
import { fakeApi, waitFor } from './apps-crm-helpers.js'
import { fakeSlack, TEAM, type FakeSlack } from './apps-slack-kit.js'
import { tempDir } from './helpers.js'
import { writeFakeCloudflared } from './tunnel-fake.js'

const TOKEN = 'u'.repeat(40)
const WEB = path.resolve('dist/web')
const TUNNEL = 'https://fake-1.trycloudflare.com'
const TUNNEL_HOST = 'fake-1.trycloudflare.com'
let app: App
let base: string
let origin: string
let dataDir: string
let slack: FakeSlack
let sf: Awaited<ReturnType<typeof fakeApi>>
let hs: Awaited<ReturnType<typeof fakeApi>>
const events: AppEvent[] = []
const shares: Record<string, string> = {}

interface Reply { status: number; body: any; headers: http.IncomingHttpHeaders; raw: Buffer }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = http.request(u, { method, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        let parsed: unknown = raw.toString('utf8')
        try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers, raw })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
/** A request as the tunnel makes it: Host and Origin are the public host's. */
const viaTunnel = (p: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) =>
  request(`${origin}${p}`, method, body, { Host: TUNNEL_HOST, ...(method === 'POST' ? { Origin: TUNNEL } : {}), ...extra })

async function recording(id: string, title: string): Promise<void> {
  const library = app.features.library
  await library.prepare(id)
  await writeFile(path.join(library.folder(id), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await library.save({
    formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
    chapters: [{ stepId: 'a', title: 'Opening', say: 'Hello there', startMs: 0, endMs: 8000, code: [] }, { stepId: 'b', title: 'Second part', say: 'Then this', startMs: 8000, endMs: 20_000, code: [] }],
  })
}

beforeAll(async () => {
  process.env['FORMREC_TUNNEL_PORT'] = '0'
  process.env['FAKE_CF_DIR'] = await tempDir('formrec-apps-tunnel-fake-')
  dataDir = await tempDir('formrec-apps-tunnel-')
  await writeFakeCloudflared(path.join(dataDir, 'bin'))
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  slack = await fakeSlack()
  sf = await fakeApi((q) => {
    const url = new URL(q.url, 'http://x')
    if (q.url === '/services/oauth2/token') return { body: { access_token: 'sf-access', refresh_token: 'sf-refresh', instance_url: sf.base } }
    if (url.pathname.endsWith('/query')) return { body: { totalSize: 1, done: true, records: (url.searchParams.get('q') ?? '').includes('FROM Contact') ? [] : [{ Id: '00Q000000000042AAA' }] } }
    if (q.method === 'POST' && url.pathname.endsWith('/sobjects/Task')) return { status: 201, body: { id: '00T000000000042AAA', success: true } }
    if (q.method === 'PATCH') return { status: 204 }
    return undefined
  })
  hs = await fakeApi((q) => {
    if (q.url === '/oauth/v1/token') return { body: { access_token: 'hs-access', refresh_token: 'hs-refresh', expires_in: 1800 } }
    if (q.url === '/crm/v3/timeline/events') return { status: 201, body: {} }
    return undefined
  })
  await recording('tun-main', 'Tunnel tour')
  await recording('tun-crm', 'Tunnel CRM tour')
  shares.main = (await owner('/api/share/recordings/tun-main', 'PUT', { privacy: 'link', listed: true })).body.share.shareId
  shares.crm = (await owner('/api/share/recordings/tun-crm', 'PUT', { privacy: 'link', requireEmail: 'require' })).body.share.shareId
  await owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })
  const started = await owner('/api/tunnel/start', 'POST')
  expect(started.status).toBe(200)
  expect(started.body.status.url).toBe(TUNNEL)
  origin = `http://127.0.0.1:${started.body.status.port}`
  tunnelFor(app.features).apps.context.on((e) => events.push(e))
})
afterAll(async () => {
  await owner('/api/tunnel/stop', 'POST').catch(() => undefined)
  await runtimeFor(app.features).stop()
  await app.close()
  await Promise.all([slack.close(), sf.close(), hs.close()])
  delete process.env['FORMREC_TUNNEL_PORT']
})

describe('apps on the tunnel origin', () => {
  it('mounts /apps/<id>/ and keeps the settings on this computer, 0600, with no relay to push to', async () => {
    expect((await viaTunnel('/apps/nope/x')).status).toBe(404)
    expect((await viaTunnel('/apps/slack/unknown')).status).toBe(404)
    const saved = await owner('/api/integrations/apps/slack', 'PUT', { values: { client_id: 'cid', client_secret: 'csecret', signing_secret: 'sign-it', api_base: `${slack.url}/api` } })
    expect(saved.status).toBe(200)
    expect(saved.body.pushed).toBeUndefined()
    expect(((await stat(path.join(dataDir, 'apps', 'slack.json'))).mode & 0o777).toString(8)).toBe('600')
    const listed = (await owner('/api/integrations/apps')).body
    expect(listed.base).toMatchObject({ kind: 'tunnel', url: TUNNEL })
    expect(JSON.stringify(listed)).not.toContain('csecret')
  })

  it('looks up shares on the tunnel address with their chapters', async () => {
    const info = await tunnelFor(app.features).apps.context.lookup(`${TUNNEL}/v/${shares.main}`)
    expect(info).toMatchObject({ preview: true, url: `${TUNNEL}/v/${shares.main}`, embedUrl: `${TUNNEL}/e/${shares.main}` })
    expect(info?.chapters).toEqual([{ title: 'Opening', atMs: 0 }, { title: 'Second part', atMs: 8000 }])
  })

  it('Slack: a viewer\'s comment on the tunnel becomes a DM with a tunnel link at its time', async () => {
    await tunnelFor(app.features).apps.context.writeState('slack', 'installations', z.any(), { teams: { T1: TEAM } })
    slack.replies['conversations.open'] = { ok: true, channel: { id: 'D123' } }
    const posted = await viaTunnel(`/s-api/${shares.main}/engage/comments`, 'POST', { text: 'Ship it?', atMs: 4000 })
    expect(posted.status).toBe(201)
    const [msg] = await slack.waitFor('/api/chat.postMessage')
    expect(msg!.body.text).toContain('commented on Tunnel tour at 0:04')
    expect(msg!.body.text).toContain('Ship it?')
    expect(msg!.body.text).toContain(`${TUNNEL}/v/${shares.main}?t=4s`)
    expect(events.find((e) => e.type === 'commented')).toMatchObject({ detail: 'Ship it?', atMs: 4000 })
  })

  it('Salesforce and HubSpot: an identified view writes a Task and a timeline event', async () => {
    expect((await owner('/api/integrations/apps/salesforce', 'PUT', { values: { clientId: 'K', clientSecret: 'S', loginUrl: sf.base, engagementSecret: 'e' } })).status).toBe(200)
    expect((await owner('/api/integrations/apps/hubspot', 'PUT', { values: { clientId: 'H', clientSecret: 'HS', eventTemplateId: 'tpl-7', apiBase: hs.base, authBase: hs.base } })).status).toBe(200)
    for (const a of [salesforceApp, hubspotApp]) {
      const start = await viaTunnel(`/apps/${a.id}/connect`)
      const state = new URL(String(start.headers['location'])).searchParams.get('state')
      expect((await viaTunnel(`/apps/${a.id}/callback?code=c&state=${state}`)).status).toBe(200)
    }
    const named = await viaTunnel(`/v/${shares.crm}?anon_email=Ana%40Example.com`)
    const cookie = String(named.headers['set-cookie']?.[0] ?? '').split(';')[0]!
    const post = (event: Record<string, unknown>) => viaTunnel(`/s-api/${shares.crm}/events`, 'POST', { visit: 'tunnel-visit-1', ...event }, { Cookie: cookie })
    expect((await post({ type: 'view', atMs: 0 })).status).toBe(201)
    expect((await post({ type: 'progress', atMs: 10_000, percent: 50 })).status).toBe(201)
    expect((await post({ type: 'complete', atMs: 20_000, percent: 100 })).status).toBe(201)
    const tasks = () => sf.seen.filter((q) => q.url.includes('/sobjects/Task'))
    const timeline = () => hs.seen.filter((q) => q.url === '/crm/v3/timeline/events')
    await waitFor(() => tasks().length >= 3 && timeline().length >= 2)
    expect(JSON.parse(tasks()[0]!.body)).toMatchObject({ Subject: 'Watched Tunnel CRM tour (0%)', WhoId: '00Q000000000042AAA' })
    expect(JSON.parse(timeline()[0]!.body)).toMatchObject({ eventTemplateId: 'tpl-7', email: 'ana@example.com' })
    expect(events.filter((e) => e.type === 'viewed').map((e) => [e.who, e.detail])).toEqual([['ana@example.com', '0%'], ['ana@example.com', '50%'], ['ana@example.com', '100%']])
  })

  it('Figma: frames for a share on the tunnel, and the brand marks', async () => {
    expect((await owner('/api/integrations/apps/figma', 'PUT', { values: { token: 'figma-plugin-token-0123456789' } })).status).toBe(200)
    const auth = { Authorization: 'Bearer figma-plugin-token-0123456789' }
    const steps = await viaTunnel(`/apps/figma/frames/${shares.main}`, 'GET', undefined, auth)
    expect(steps.status).toBe(200)
    expect(steps.body.steps.map((s: { title: string }) => s.title)).toEqual(['Opening', 'Second part'])
    expect((await viaTunnel('/brand/mark-dark-128.png')).status).toBe(200)
  })

  it('stops answering the apps when the tunnel stops', async () => {
    expect((await owner('/api/tunnel/stop', 'POST')).status).toBe(200)
    await expect(viaTunnel('/apps/slack/unknown')).rejects.toThrow()
  })
})

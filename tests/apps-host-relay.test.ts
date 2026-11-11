/**
 * The integration apps on a real relay with its real AppContext (src/apps/context.ts) and AppBus, no test-local
 * context: a FormRec install publishes recordings to the relay, the owner configures the apps through Settings'
 * route (which pushes with the signed PUT /relay-api/apps/:id), and viewers use the relay's public share pages.
 * One cross test per app family: a Slack DM on a comment, a HubSpot timeline event and a Salesforce Task on an
 * identified view, a GitHub preview on a webhook link, Figma frames. Also the chapters in AppShareInfo and the
 * /brand/ marks the Linear app points at. Needs `npm run build` (dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { z } from 'zod'
import { hubspotApp } from '../src/apps/hubspot.js'
import { salesforceApp } from '../src/apps/salesforce.js'
import type { AppEvent } from '../src/apps/types.js'
import { fakeApi, waitFor } from './apps-crm-helpers.js'
import { fakeSlack, TEAM, type FakeSlack } from './apps-slack-kit.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
let slack: FakeSlack
let sf: Awaited<ReturnType<typeof fakeApi>>
let hs: Awaited<ReturnType<typeof fakeApi>>
let gh: Awaited<ReturnType<typeof fakeApi>>
const events: AppEvent[] = []
const ids = { main: 'host-main-2026-11-10-aaaaaa', crm: 'host-crm-2026-11-10-bbbbbb', secret: 'host-secret-2026-11-10-cccccc' }
const shares: Record<string, string> = {}
const WEBHOOK_SECRET = 'github-webhook-secret'

const configure = (id: string, values: Record<string, string>) => t.owner(`/api/integrations/apps/${id}`, 'PUT', { values })

beforeAll(async () => {
  r = await startTestRelay()
  r.relay.appContext.on((e) => events.push(e))
  t = await startTestApp()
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
  gh = await fakeApi((q) => {
    if (q.method === 'POST' && q.url === '/app/installations/9/access_tokens') return { status: 201, body: { token: 'ghs_install', expires_at: new Date(Date.now() + 3_600_000).toISOString() } }
    if (q.method === 'POST' && q.url === '/repos/acme/shop/issues/5/comments') return { status: 201, body: { id: 77 } }
    return undefined
  })
  for (const [key, title] of Object.entries({ main: 'Main tour', crm: 'CRM tour', secret: 'Secret tour' })) await makeRecording(t, ids[key as keyof typeof ids], title)
  await connect(t, r)
  shares.main = (await t.owner(`/api/share/recordings/${ids.main}`, 'PUT', { privacy: 'link', listed: true })).body.share.shareId
  shares.crm = (await t.owner(`/api/share/recordings/${ids.crm}`, 'PUT', { privacy: 'link', requireEmail: 'require' })).body.share.shareId
  shares.secret = (await t.owner(`/api/share/recordings/${ids.secret}`, 'PUT', { privacy: 'password', password: 'hunter22' })).body.share.shareId
  for (const id of Object.values(ids)) await t.owner(`/api/relay/recordings/${id}`, 'PUT')
  // Viewers may comment without signing in (the default asks them to), so the comment needs no sign-in method here.
  await t.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })
  await t.owner('/api/relay/sync', 'POST')
})
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
  await Promise.all([slack.close(), sf.close(), hs.close(), gh.close()])
})

describe('AppShareInfo on the relay', () => {
  it('carries the chapters when the share may be previewed, and none when it may not', async () => {
    const open = await r.relay.appContext.lookup(`${r.base}/v/${shares.main}`)
    expect(open?.preview).toBe(true)
    expect(open?.chapters).toEqual([{ title: 'Opening', atMs: 0 }, { title: 'The second part', atMs: 8000 }])
    const hidden = await r.relay.appContext.lookup(`${r.base}/v/${shares.secret}`)
    expect(hidden?.preview).toBe(false)
    expect(hidden?.chapters).toBeUndefined()
  })
})

describe('the apps are set up from Settings and reach the relay', () => {
  it('pushes each app\'s fields with the signed request and keeps secrets write-only', async () => {
    const put = await configure('slack', { client_id: 'cid', client_secret: 'csecret', signing_secret: 'sign-it', api_base: `${slack.url}/api` })
    expect(put.status).toBe(200)
    expect(put.body.pushed).toEqual({ ok: true })
    expect((await r.relay.appContext.config('slack')).signing_secret).toBe('sign-it')
    const listed = (await t.owner('/api/integrations/apps')).body
    const row = listed.apps.find((a: { id: string }) => a.id === 'slack')
    expect(row.configured).toBe(true)
    expect(row.fields.find((f: { key: string }) => f.key === 'client_secret')).toMatchObject({ secret: true, set: true })
    expect(JSON.stringify(listed)).not.toContain('csecret')
    expect(listed.base).toMatchObject({ kind: 'relay', url: r.base })
  })
})

describe('Slack: a comment on the relay becomes a DM', () => {
  it('sends the comment text with a link at its time', async () => {
    await r.relay.appContext.writeState('slack', 'installations', z.any(), { teams: { T1: TEAM } })
    slack.replies['conversations.open'] = { ok: true, channel: { id: 'D123' } }
    const posted = await request(`${r.base}/s-api/${shares.main}/engage/comments`, 'POST', { text: 'Is this ready?', atMs: 4000 })
    expect(posted.status).toBe(201)
    const [msg] = await slack.waitFor('/api/chat.postMessage')
    expect(msg!.body.channel).toBe('D123')
    expect(msg!.body.text).toContain('commented on Main tour at 0:04')
    expect(msg!.body.text).toContain('Is this ready?')
    expect(msg!.body.text).toContain(`${r.base}/v/${shares.main}?t=4s`)
    expect(events.find((e) => e.type === 'commented')).toMatchObject({ detail: 'Is this ready?', atMs: 4000, shareId: shares.main })
  })
})

describe('HubSpot and Salesforce: an identified view', () => {
  it('writes a timeline event and a Task from the viewer\'s email and progress', async () => {
    expect((await configure('salesforce', { clientId: 'K', clientSecret: 'S', loginUrl: sf.base, engagementSecret: 'e' })).body.pushed.ok).toBe(true)
    expect((await configure('hubspot', { clientId: 'H', clientSecret: 'HS', eventTemplateId: 'tpl-7', apiBase: hs.base, authBase: hs.base })).body.pushed.ok).toBe(true)
    for (const a of [salesforceApp, hubspotApp]) {
      const start = await fetch(`${r.base}/apps/${a.id}/connect`, { redirect: 'manual' })
      const state = new URL(start.headers.get('location')!).searchParams.get('state')
      expect((await fetch(`${r.base}/apps/${a.id}/callback?code=c&state=${state}`)).status).toBe(200)
    }
    const named = await request(`${r.base}/v/${shares.crm}?anon_email=Ana%40Example.com`)
    const cookie = String(named.headers['set-cookie']?.[0] ?? '').split(';')[0]!
    expect(cookie).toContain('frs_id=')
    const post = (event: Record<string, unknown>) => request(`${r.base}/s-api/${shares.crm}/events`, 'POST', { visit: 'host-visit-1', ...event }, { Cookie: cookie })
    expect((await post({ type: 'view', atMs: 0 })).status).toBe(201)
    expect((await post({ type: 'progress', atMs: 10_000, percent: 50 })).status).toBe(201)
    expect((await post({ type: 'complete', atMs: 20_000, percent: 100 })).status).toBe(201)
    const tasks = () => sf.seen.filter((q) => q.url.includes('/sobjects/Task'))
    const timeline = () => hs.seen.filter((q) => q.url === '/crm/v3/timeline/events')
    await waitFor(() => tasks().length >= 3 && timeline().length >= 2)
    expect(JSON.parse(tasks()[0]!.body)).toMatchObject({ Subject: 'Watched CRM tour (0%)', Status: 'Completed', WhoId: '00Q000000000042AAA' })
    expect(JSON.parse(tasks().at(-1)!.body).Subject).toBe('Watched CRM tour (100%)')
    expect(JSON.parse(timeline()[0]!.body)).toMatchObject({ eventTemplateId: 'tpl-7', email: 'ana@example.com' })
    const viewed = events.filter((e) => e.type === 'viewed' && e.shareId === shares.crm)
    expect(viewed.map((e) => [e.who, e.detail])).toEqual([['ana@example.com', '0%'], ['ana@example.com', '50%'], ['ana@example.com', '100%']])
  })
})

describe('GitHub: a link in a webhook gets a preview comment', () => {
  it('posts the title, duration, summary and chapters as timestamped links', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect((await configure('github', { appId: '1234', privateKey: pem, webhookSecret: WEBHOOK_SECRET, apiBase: gh.base })).body.pushed.ok).toBe(true)
    const payload = Buffer.from(JSON.stringify({
      action: 'opened', installation: { id: 9 }, repository: { full_name: 'acme/shop' }, sender: { type: 'User' },
      issue: { number: 5, body: `Repro: ${r.base}/v/${shares.main}` },
    }))
    const sig = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex')}`
    const bad = await request(`${r.base}/apps/github/webhook`, 'POST', payload, { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': 'sha256=00' })
    expect(bad.status).toBe(401)
    const ok = await request(`${r.base}/apps/github/webhook`, 'POST', payload, { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': sig })
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ result: 'created' })
    const comment = gh.seen.find((q) => q.url === '/repos/acme/shop/issues/5/comments')!
    const body = JSON.parse(comment.body).body as string
    expect(body).toContain('**[Main tour]')
    expect(body).toContain('Chapters')
    expect(body).toContain('[0:08 The second part]')
    expect(body).toContain(`${r.base}/v/${shares.main}?t=8s`)
  })
})

describe('Figma: the plugin lists shares and cuts frames', () => {
  it('answers steps from the chapters and a PNG per step, only with a token', async () => {
    expect((await configure('figma', { token: 'figma-plugin-token-0123456789' })).body.pushed.ok).toBe(true)
    const auth = { Authorization: 'Bearer figma-plugin-token-0123456789' }
    expect((await request(`${r.base}/apps/figma/recent`)).status).toBe(401)
    const recent = await request(`${r.base}/apps/figma/recent`, 'GET', undefined, auth)
    expect(recent.body.recordings.map((x: { shareId: string }) => x.shareId)).toContain(shares.main)
    const steps = await request(`${r.base}/apps/figma/frames/${shares.main}`, 'GET', undefined, auth)
    expect(steps.status).toBe(200)
    expect(steps.body.steps.map((s: { title: string }) => s.title)).toEqual(['Opening', 'The second part'])
    const png = await request(`${r.base}/apps/figma/frames/${shares.main}/2.png`, 'GET', undefined, auth)
    expect(png.status).toBe(200)
    expect(png.raw.subarray(0, 4).toString('hex')).toBe('89504e47')
    expect((await request(`${r.base}/apps/figma/frames/${shares.secret}`, 'GET', undefined, auth)).status).toBe(403)
  })
})

describe('brand marks', () => {
  it('serves /brand/ marks (the Linear app\'s iconUrl) and nothing else from there', async () => {
    const mark = await request(`${r.base}/brand/mark-dark-128.png`)
    expect(mark.status).toBe(200)
    expect(mark.headers['content-type']).toBe('image/png')
    expect(mark.raw.subarray(1, 4).toString()).toBe('PNG')
    expect((await request(`${r.base}/brand/phone-icon-512.png`)).status).toBe(404)
    expect((await request(`${r.base}/brand/..%2Fapp.css`)).status).toBe(404)
  })
})

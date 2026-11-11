/**
 * Crosses share, engage's viewer identity and the two CRM apps: a recording shared through the real share listener
 * with the email gate on, a viewer identified by email watches it (view, progress, complete events written by share's
 * appendEvent), and the viewed events reach a Salesforce Task and a HubSpot timeline event on the matching person.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { readEvents } from '../src/features/share/store.js'
import { hubspotApp } from '../src/apps/hubspot.js'
import { salesforceApp } from '../src/apps/salesforce.js'
import { fakeApi, makeCtx, serveApp, waitFor, type TestCtx } from './apps-crm-helpers.js'
import { tempDir } from './helpers.js'

const TOKEN = 's'.repeat(40)
let app: App
let base: string
let shareBase: string
let sf: Awaited<ReturnType<typeof fakeApi>>
let hs: Awaited<ReturnType<typeof fakeApi>>
let relay: Awaited<ReturnType<typeof serveApp>>
let ctx: TestCtx

function viewer(p: string, method = 'GET', body?: unknown, cookie?: string): Promise<{ status: number; text: string; cookie: string }> {
  const u = new URL(shareBase + p)
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  const headers: Record<string, string> = { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(method === 'POST' ? { Origin: u.origin } : {}) }
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method, headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), cookie: String(res.headers['set-cookie']?.[0] ?? '').split(';')[0]! }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function owner(p: string, method: string, body?: unknown): Promise<any> {
  const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return r.json()
}

beforeAll(async () => {
  const dataDir = await tempDir('formrec-crm-cross-')
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve('dist/web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`

  const lib = app.features.library
  await lib.prepare('demo-cross')
  await writeFile(path.join(lib.folder('demo-cross'), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await lib.save({ formrec: 1, id: 'demo-cross', title: 'Quarterly demo', summary: '', source: 'person', createdAt: '2026-11-10T09:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 20_000, chapters: [] })

  sf = await fakeApi((r) => {
    const url = new URL(r.url, 'http://x')
    if (r.url === '/services/oauth2/token') return { body: { access_token: 'sf-access', refresh_token: 'sf-refresh', instance_url: sf.base } }
    if (url.pathname.endsWith('/query')) {
      const q = url.searchParams.get('q') ?? ''
      return { body: { totalSize: 1, done: true, records: q.includes('FROM Contact') ? [] : [{ Id: '00Q000000000042AAA' }] } }
    }
    if (r.method === 'POST' && url.pathname.endsWith('/sobjects/Task')) return { status: 201, body: { id: '00T000000000042AAA', success: true } }
    if (r.method === 'PATCH') return { status: 204 }
    return undefined
  })
  hs = await fakeApi((r) => {
    if (r.url === '/oauth/v1/token') return { body: { access_token: 'hs-access', refresh_token: 'hs-refresh', expires_in: 1800 } }
    if (r.url === '/crm/v3/timeline/events') return { status: 201, body: {} }
    return undefined
  })
  let relayBase = ''
  ctx = makeCtx(lib, () => relayBase)
  relay = await serveApp([salesforceApp, hubspotApp], ctx)
  relayBase = relay.base
  ctx.setConfig('salesforce', { clientId: 'K', clientSecret: 'S', loginUrl: sf.base, engagementSecret: 'e' })
  ctx.setConfig('hubspot', { clientId: 'H', clientSecret: 'HS', eventTemplateId: 'tpl-7', apiBase: hs.base, authBase: hs.base })
  for (const a of [salesforceApp, hubspotApp]) {
    a.start?.(ctx)
    const r = await fetch(`${relayBase}/apps/${a.id}/connect`, { redirect: 'manual' })
    const state = new URL(r.headers.get('location')!).searchParams.get('state')
    await fetch(`${relayBase}/apps/${a.id}/callback?code=c&state=${state}`)
  }
  ctx.bridgeShareEvents()
})

afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
  await relay.close()
  await sf.close()
  await hs.close()
})

describe('an identified share view reaches Salesforce and HubSpot', () => {
  it('logs a Task on the Lead and a timeline event on the contact', async () => {
    const made = await owner('/api/share/recordings/demo-cross', 'PUT', { privacy: 'link', requireEmail: 'require' })
    const id = made.share.shareId as string
    expect((await viewer(`/v/${id}`)).text).toContain('data-sv-gate="email"')
    const named = await viewer(`/v/${id}?anon_email=Ana%40Example.com`)
    expect(named.text).toContain('data-sv-video')
    const post = (event: Record<string, unknown>) => viewer(`/s-api/${id}/events`, 'POST', { visit: 'cross-visit-1', ...event }, named.cookie)
    expect((await post({ type: 'view', atMs: 0 })).status).toBe(201)
    expect((await post({ type: 'progress', atMs: 10_000, percent: 50 })).status).toBe(201)
    expect((await post({ type: 'complete', atMs: 20_000, percent: 100 })).status).toBe(201)
    expect((await readEvents(app.features.library, 'demo-cross')).every((e) => e.email === 'ana@example.com')).toBe(true)

    const tasks = () => sf.seen.filter((r) => r.url.includes('/sobjects/Task'))
    const timeline = () => hs.seen.filter((r) => r.url === '/crm/v3/timeline/events')
    await waitFor(() => tasks().length >= 3 && timeline().length >= 2)

    expect(tasks()[0]!.method).toBe('POST')
    expect(JSON.parse(tasks()[0]!.body)).toMatchObject({ Subject: 'Watched Quarterly demo (0%)', Status: 'Completed', WhoId: '00Q000000000042AAA' })
    expect(tasks().at(-1)!.method).toBe('PATCH')
    expect(JSON.parse(tasks().at(-1)!.body).Subject).toBe('Watched Quarterly demo (100%)')

    expect(timeline().map((t) => JSON.parse(t.body))).toMatchObject([
      { eventTemplateId: 'tpl-7', email: 'ana@example.com', tokens: { title: 'Quarterly demo', percent: 0, shareId: id } },
      { eventTemplateId: 'tpl-7', email: 'ana@example.com', tokens: { title: 'Quarterly demo', percent: 100, shareId: id } },
    ])

    const eng = await (await fetch(`${relay.base}/apps/salesforce/engagement?email=ana%40example.com`, { headers: { 'x-formrec-secret': 'e' } })).json()
    expect(eng).toMatchObject({ views: 1, completionPct: 100, recordings: [{ shareId: id, title: 'Quarterly demo', durationMs: 20_000 }] })
  })
})

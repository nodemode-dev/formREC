/**
 * The HubSpot app: OAuth (authorization code, refresh), the timeline event body, the X-HubSpot-Signature-v3 check on
 * the card endpoint (method + URI + body + timestamp, HMAC-SHA256, base64, five-minute window), the card's data and
 * "send a recording" note, and the project's files. The fake HubSpot checks the shapes HubSpot documents.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { decodeSignedUri, hubspotApp, signV3, timelineBody, verifyV3 } from '../src/apps/hubspot.js'
import type { AppEvent } from '../src/apps/types.js'
import { fakeApi, makeCtx, serveApp, shared, waitFor, type TestCtx } from './apps-crm-helpers.js'
import { tempDir } from './helpers.js'

const SECRET = 'hubspot-client-secret'
type Api = Awaited<ReturnType<typeof fakeApi>>
let hs: Api
let relay: Awaited<ReturnType<typeof serveApp>>
let ctx: TestCtx
let share: { shareId: string }
let tokenForms: URLSearchParams[]
let accessToken: string

beforeEach(async () => {
  tokenForms = []
  accessToken = 'access-1'
  hs = await fakeApi((r) => {
    if (r.url === '/oauth/v1/token') {
      const form = new URLSearchParams(r.body)
      tokenForms.push(form)
      accessToken = form.get('grant_type') === 'refresh_token' ? 'access-2' : 'access-1'
      return { status: 200, body: { token_type: 'bearer', access_token: accessToken, refresh_token: 'refresh-1', expires_in: 1800 } }
    }
    if (r.headers.authorization !== `Bearer ${accessToken}`) return { status: 401, body: { status: 'error', category: 'INVALID_AUTHENTICATION' } }
    if (r.method === 'POST' && r.url === '/crm/v3/timeline/events') return { status: 201, body: { eventTemplateId: 'tpl-1' } }
    if (r.url.startsWith('/crm/v3/objects/contacts/501')) return { body: { id: '501', properties: { email: 'Ana@Example.com' } } }
    if (r.url.startsWith('/crm/v3/objects/contacts/502')) return { body: { id: '502', properties: { email: 'bo@example.com' } } }
    if (r.url === '/crm/v4/objects/deals/900/associations/contacts') return { body: { results: [{ toObjectId: 501 }, { toObjectId: 502 }] } }
    if (r.method === 'POST' && r.url === '/crm/v3/objects/notes') return { status: 201, body: { id: '7001' } }
    if (r.method === 'PUT' && r.url.startsWith('/crm/v4/objects/notes/7001/associations/default/')) return { body: {} }
    return undefined
  })
  const library = new Library(await tempDir('formrec-hs-'))
  share = await shared(library, 'hs-tour-2026-11-10-bbb222', 'Pricing walk')
  let base = ''
  ctx = makeCtx(library, () => base)
  relay = await serveApp(hubspotApp, ctx)
  base = relay.base
  ctx.setConfig('hubspot', { clientId: 'CLIENT_ID', clientSecret: SECRET, eventTemplateId: 'tpl-1', apiBase: hs.base, authBase: hs.base })
  hubspotApp.start?.(ctx)
})

afterEach(async () => {
  await relay.close()
  await hs.close()
})

async function connect(): Promise<void> {
  const r = await fetch(`${relay.base}/apps/hubspot/connect`, { redirect: 'manual' })
  const state = new URL(r.headers.get('location')!).searchParams.get('state')
  expect((await fetch(`${relay.base}/apps/hubspot/callback?code=CODE-9&state=${state}`)).status).toBe(200)
}

const viewed = (who: string, detail: string): AppEvent => ({ type: 'viewed', shareId: share.shareId, url: `${relay.base}/v/${share.shareId}`, title: 'Pricing walk', who, detail, ts: new Date().toISOString() })
const timeline = () => hs.seen.filter((r) => r.url === '/crm/v3/timeline/events')

function signedHeaders(method: string, pathAndQuery: string, body: string, opts: { ts?: number; secret?: string } = {}): Record<string, string> {
  const ts = String(opts.ts ?? Date.now())
  const sig = createHmac('sha256', opts.secret ?? SECRET).update(`${method}${decodeSignedUri(relay.base + pathAndQuery)}${body}${ts}`).digest('base64')
  return { 'x-hubspot-signature-v3': sig, 'x-hubspot-request-timestamp': ts, 'content-type': 'application/json' }
}

describe('HubSpot OAuth', () => {
  it('sends the owner to the authorize page and exchanges the code with the documented form', async () => {
    const r = await fetch(`${relay.base}/apps/hubspot/connect`, { redirect: 'manual' })
    expect(r.status).toBe(302)
    const loc = new URL(r.headers.get('location')!)
    expect(loc.pathname).toBe('/oauth/authorize')
    expect(loc.searchParams.get('client_id')).toBe('CLIENT_ID')
    expect(loc.searchParams.get('redirect_uri')).toBe(`${relay.base}/apps/hubspot/callback`)
    expect(loc.searchParams.get('scope')!.split(' ')).toContain('timeline')
    const cb = await fetch(`${relay.base}/apps/hubspot/callback?code=CODE-9&state=${loc.searchParams.get('state')}`)
    expect(cb.status).toBe(200)
    expect(Object.fromEntries(tokenForms[0]!)).toEqual({ grant_type: 'authorization_code', client_id: 'CLIENT_ID', client_secret: SECRET, redirect_uri: `${relay.base}/apps/hubspot/callback`, code: 'CODE-9' })
    expect(hs.seen[0]!.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect((await fetch(`${relay.base}/apps/hubspot/callback?code=x&state=bad`)).status).toBe(400)
  })

  it('refreshes when HubSpot answers 401 and repeats the call', async () => {
    await connect()
    accessToken = 'rotated-elsewhere'
    ctx.emit(viewed('ana@example.com', '0%'))
    await waitFor(() => timeline().length >= 2)
    const refresh = tokenForms.find((f) => f.get('grant_type') === 'refresh_token')!
    expect(Object.fromEntries(refresh)).toEqual({ grant_type: 'refresh_token', refresh_token: 'refresh-1', client_id: 'CLIENT_ID', client_secret: SECRET })
    expect(timeline().at(-1)!.headers.authorization).toBe('Bearer access-2')
  })
})

describe('timeline events', () => {
  it('posts a Watched a FormRec event with the contact email and the template tokens', async () => {
    ctx.setNow(new Date('2026-11-10T15:29:00Z'))
    await connect()
    ctx.setNow(new Date('2026-11-10T15:30:00Z'))
    ctx.emit(viewed('Ana@Example.com', '0%'))
    await waitFor(() => timeline().length >= 1)
    const [ev] = timeline()
    expect(ev!.method).toBe('POST')
    expect(ev!.headers.authorization).toBe('Bearer access-1')
    expect(ev!.headers['content-type']).toBe('application/json')
    expect(JSON.parse(ev!.body)).toEqual({
      eventTemplateId: 'tpl-1',
      email: 'ana@example.com',
      timestamp: '2026-11-10T15:30:00.000Z',
      tokens: { title: 'Pricing walk', url: `${relay.base}/v/${share.shareId}`, percent: 0, shareId: share.shareId },
    })
    expect(timelineBody('t', 'a@b.co', { title: 'T', url: 'u', shareId: 's' }, 33.4, new Date(0)).tokens).toMatchObject({ percent: 33 })
  })

  it('sends once per visit and again when the visit reaches the end; ignores unidentified viewers', async () => {
    ctx.setNow(new Date('2026-11-10T09:59:00Z'))
    await connect()
    ctx.setNow(new Date('2026-11-10T10:00:00Z'))
    ctx.emit(viewed('ana@example.com', '0%'))
    await waitFor(() => timeline().length >= 1)
    ctx.setNow(new Date('2026-11-10T10:02:00Z'))
    ctx.emit(viewed('ana@example.com', '50%'))
    ctx.emit(viewed('Someone', '50%'))
    ctx.setNow(new Date('2026-11-10T10:04:00Z'))
    ctx.emit(viewed('ana@example.com', '100%'))
    await waitFor(() => timeline().length >= 2)
    await new Promise((r) => setTimeout(r, 100))
    expect(timeline().map((t) => JSON.parse(t.body).tokens.percent)).toEqual([0, 100])
  })
})

describe('X-HubSpot-Signature-v3', () => {
  it('signs method + URI + body + timestamp (HMAC-SHA256, base64) with the listed characters decoded', () => {
    const ts = '1700000000000'
    const uri = 'https://relay.example.com/apps/hubspot/card?objectId=1&email=a%40b.co&x=%3Ay'
    const expected = createHmac('sha256', SECRET).update(`POSThttps://relay.example.com/apps/hubspot/card?objectId=1&email=a@b.co&x=:y{"a":1}${ts}`).digest('base64')
    expect(signV3(SECRET, { method: 'POST', uri, body: '{"a":1}', timestamp: ts })).toBe(expected)
    expect(decodeSignedUri('a%3Ab%2Fc%3Fd%40e%21f%24g%27h%28i%29j%2Ak%2Cl%3Bm%2fn%20o')).toBe("a:b/c?d@e!f$g'h(i)j*k,l;m/n%20o")
  })

  it('accepts a fresh matching signature and rejects stale, future, tampered or missing ones', () => {
    const now = 1_700_000_000_000
    const req = { method: 'GET', uri: 'https://r.example/apps/hubspot/card?objectId=5', body: '', timestamp: String(now - 60_000), signature: '' }
    req.signature = signV3(SECRET, req as typeof req & { timestamp: string })
    expect(verifyV3(SECRET, req, now)).toBe(true)
    expect(verifyV3(SECRET, { ...req, timestamp: String(now - 6 * 60_000), signature: signV3(SECRET, { ...req, timestamp: String(now - 6 * 60_000) }) }, now)).toBe(false)
    expect(verifyV3(SECRET, { ...req, timestamp: String(now - 4 * 60_000), signature: signV3(SECRET, { ...req, timestamp: String(now - 4 * 60_000) }) }, now)).toBe(true)
    expect(verifyV3(SECRET, { ...req, timestamp: String(now + 6 * 60_000), signature: signV3(SECRET, { ...req, timestamp: String(now + 6 * 60_000) }) }, now)).toBe(false)
    expect(verifyV3(SECRET, { ...req, body: 'x' }, now)).toBe(false)
    expect(verifyV3(SECRET, { ...req, uri: req.uri + '1' }, now)).toBe(false)
    expect(verifyV3('other', req, now)).toBe(false)
    expect(verifyV3(SECRET, { ...req, signature: undefined }, now)).toBe(false)
    expect(verifyV3(SECRET, { ...req, timestamp: undefined }, now)).toBe(false)
    expect(verifyV3('', req, now)).toBe(false)
  })
})

describe('the card endpoint', () => {
  it('refuses requests without a valid signature', async () => {
    const p = '/apps/hubspot/card?objectId=501&objectTypeId=0-1'
    expect((await fetch(relay.base + p)).status).toBe(401)
    expect((await fetch(relay.base + p, { headers: signedHeaders('GET', p, '', { secret: 'wrong' }) })).status).toBe(401)
    expect((await fetch(relay.base + p, { headers: signedHeaders('GET', p, '', { ts: Date.now() - 6 * 60_000 }) })).status).toBe(401)
    expect((await fetch(relay.base + p.replace('501', '502'), { headers: signedHeaders('GET', p, '') })).status).toBe(401)
  })

  it('lists what the contact watched, and the deal shows its contacts', async () => {
    await connect()
    ctx.emit(viewed('ana@example.com', '80%'))
    await waitFor(() => timeline().length >= 1)
    const contactPath = `/apps/hubspot/card?objectId=501&objectTypeId=0-1&portalId=1&userId=2&userEmail=rep%40example.com&appId=3`
    const r = await fetch(relay.base + contactPath, { headers: signedHeaders('GET', contactPath, '') })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.emails).toEqual(['ana@example.com'])
    expect(body.watched).toMatchObject([{ shareId: share.shareId, title: 'Pricing walk', url: `${relay.base}/v/${share.shareId}`, views: 1, completionPct: 80 }])
    expect(Date.parse(body.watched[0].lastViewedAt)).toBeGreaterThan(Date.now() - 60_000)
    expect(body.recent[0]).toMatchObject({ shareId: share.shareId, title: 'Pricing walk' })
    const dealPath = '/apps/hubspot/card?objectId=900&objectTypeId=0-3'
    const deal = await (await fetch(relay.base + dealPath, { headers: signedHeaders('GET', dealPath, '') })).json()
    expect(deal.emails).toEqual(['ana@example.com', 'bo@example.com'])
    expect(deal.watched).toHaveLength(1)
    const bad = '/apps/hubspot/card?objectId=abc'
    expect((await fetch(relay.base + bad, { headers: signedHeaders('GET', bad, '') })).status).toBe(400)
  })

  it('"Send a recording" logs a note with the link on the record', async () => {
    await connect()
    const p = '/apps/hubspot/card?objectId=501&objectTypeId=0-1'
    const body = JSON.stringify({ action: 'send', objectId: 501, objectTypeId: '0-1', shareId: share.shareId })
    const r = await fetch(relay.base + p, { method: 'POST', body, headers: signedHeaders('POST', p, body) })
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: true, noteId: '7001', url: `${relay.base}/v/${share.shareId}` })
    const note = hs.seen.find((x) => x.url === '/crm/v3/objects/notes')!
    const parsed = JSON.parse(note.body)
    expect(parsed.properties.hs_note_body).toBe(`Sent Pricing walk: ${relay.base}/v/${share.shareId}`)
    expect(parsed.properties.hs_timestamp).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(hs.seen.some((x) => x.method === 'PUT' && x.url === '/crm/v4/objects/notes/7001/associations/default/contacts/501')).toBe(true)
    const tampered = body.replace('501', '502')
    expect((await fetch(relay.base + p, { method: 'POST', body: tampered, headers: signedHeaders('POST', p, body) })).status).toBe(401)
    const unknown = JSON.stringify({ action: 'send', objectId: 501, objectTypeId: '0-1', shareId: 'AAAAAAAAAAAAAAAAAAAAAA' })
    expect((await fetch(relay.base + p, { method: 'POST', body: unknown, headers: signedHeaders('POST', p, unknown) })).status).toBe(404)
  })
})

describe('the HubSpot project', () => {
  const root = path.resolve('apps/hubspot')
  const json = async (p: string) => JSON.parse(await readFile(path.join(root, p), 'utf8'))

  it('has hsproject.json, the app config and a CRM card on Contact and Deal records', async () => {
    const project = await json('hsproject.json')
    expect(project).toMatchObject({ srcDir: 'src' })
    expect(project.platformVersion).toMatch(/^\d{4}\.\d+$/)
    const app = await json('src/app/app-hsmeta.json')
    expect(app).toMatchObject({ type: 'app', config: { auth: { type: 'oauth' } } })
    expect(app.config.auth.requiredScopes).toEqual(expect.arrayContaining(['timeline', 'crm.objects.contacts.read']))
    expect(app.config.permittedUrls.fetch[0]).toMatch(/^https:\/\/.+\/apps\/hubspot\/$/)
    expect(app.config.auth.redirectUrls[0]).toMatch(/\/apps\/hubspot\/callback$/)
    const card = await json('src/app/cards/formrec-card-hsmeta.json')
    expect(card).toMatchObject({ type: 'card', config: { entrypoint: '/app/cards/FormRecCard.jsx', location: 'crm.record.tab', objectTypes: ['contacts', 'deals'] } })
    const code = await readFile(path.join(root, 'src/app/cards/FormRecCard.jsx'), 'utf8')
    expect(code).toContain("from '@hubspot/ui-extensions'")
    expect(code).toContain('hubspot.extend(')
    expect(code).toContain('Send a recording')
    expect(code).toContain('hubspot.fetch(')
    const pkg = await json('src/app/cards/package.json')
    expect(pkg.dependencies['@hubspot/ui-extensions']).toBeTruthy()
  })

  it('ships the Watched a FormRec timeline event template, and its tokens are the ones the server sends', async () => {
    const tpl = await json('timeline/watched-a-formrec.template.json')
    expect(tpl).toMatchObject({ name: 'Watched a FormRec', objectType: 'contacts' })
    const names = tpl.tokens.map((t: { name: string }) => t.name).sort()
    expect(names).toEqual(Object.keys(timelineBody('t', 'a@b.co', { title: '', url: '', shareId: '' }, 0, new Date()).tokens as object).sort())
    for (const n of ['title', 'url', 'percent']) expect(tpl.headerTemplate).toContain(`{{${n}}}`)
  })
})

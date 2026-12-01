/**
 * The Salesforce app: the OAuth web server flow with PKCE and refresh, the SOQL lookup (Contact, then Lead), the Task
 * body, the engagement endpoint's shared-secret check, and the SFDX project's files. The fake Salesforce checks the
 * request shapes Salesforce documents (token form parameters, GET /services/data/vXX.X/query?q=, POST/PATCH sobjects/Task).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { codeChallenge, salesforceApp, soqlFor, soqlString, taskBody } from '../src/apps/salesforce.js'
import { safeEqual } from '../src/apps/crm-common.js'
import type { AppEvent } from '../src/apps/types.js'
import { fakeApi, makeCtx, serveApp, shared, waitFor, type TestCtx } from './apps-crm-helpers.js'
import { tempDir } from './helpers.js'

type Api = Awaited<ReturnType<typeof fakeApi>>
let sf: Api
let relay: Awaited<ReturnType<typeof serveApp>>
let ctx: TestCtx
let library: Library
let share: { shareId: string }
let known: Record<string, string>
let expireFirstAccessToken = false
let tokenCalls: URLSearchParams[]

beforeEach(async () => {
  known = {}
  tokenCalls = []
  expireFirstAccessToken = false
  sf = await fakeApi((r) => {
    const url = new URL(r.url, 'http://x')
    if (r.url === '/services/oauth2/token') {
      const form = new URLSearchParams(r.body)
      tokenCalls.push(form)
      const refresh = form.get('grant_type') === 'refresh_token'
      return { status: 200, body: { access_token: refresh ? 'fresh-token' : expireFirstAccessToken ? 'old-token' : 'access-1', refresh_token: refresh ? undefined : 'refresh-1', instance_url: sf.base, token_type: 'Bearer' } }
    }
    const authed = r.headers.authorization
    if (authed === 'Bearer old-token') return { status: 401, body: [{ message: 'Session expired or invalid', errorCode: 'INVALID_SESSION_ID' }] }
    if (url.pathname === '/services/data/v62.0/query') {
      const q = url.searchParams.get('q') ?? ''
      const email = /Email = '((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\(.)/g, '$1') ?? ''
      const table = /FROM (\w+)/.exec(q)?.[1] ?? ''
      const id = known[`${table}:${email}`]
      return { status: 200, body: { totalSize: id ? 1 : 0, done: true, records: id ? [{ attributes: { type: table }, Id: id }] : [] } }
    }
    if (r.method === 'POST' && url.pathname === '/services/data/v62.0/sobjects/Task') return { status: 201, body: { id: '00T000000000001AAA', success: true, errors: [] } }
    if (r.method === 'PATCH' && url.pathname === '/services/data/v62.0/sobjects/Task/00T000000000001AAA') return { status: 204 }
    return undefined
  })
  library = new Library(await tempDir('formrec-sf-'))
  share = await shared(library, 'sf-tour-2026-11-10-aaa111', 'Product tour')
  let base = ''
  ctx = makeCtx(library, () => base)
  relay = await serveApp(salesforceApp, ctx)
  base = relay.base
  ctx.setConfig('salesforce', { clientId: 'CONSUMER_KEY', clientSecret: 'CONSUMER_SECRET', loginUrl: sf.base, engagementSecret: 'org-secret-123' })
  salesforceApp.start?.(ctx)
})

afterEach(async () => {
  await relay.close()
  await sf.close()
})

async function connect(): Promise<void> {
  const r = await fetch(`${relay.base}/apps/salesforce/connect`, { redirect: 'manual' })
  const loc = new URL(r.headers.get('location')!)
  const cb = await fetch(`${relay.base}/apps/salesforce/callback?code=CODE-1&state=${loc.searchParams.get('state')}`)
  expect(cb.status).toBe(200)
}

const viewed = (who: string, detail: string, extra: Partial<AppEvent> = {}): AppEvent => ({ type: 'viewed', shareId: share.shareId, url: `${relay.base}/v/${share.shareId}`, title: 'Product tour', who, detail, ts: new Date().toISOString(), ...extra })
const tasks = () => sf.seen.filter((r) => r.url.includes('/sobjects/Task'))

describe('Salesforce OAuth (web server flow with PKCE)', () => {
  it('sends the owner to authorize with a code_challenge and trades the code with the matching code_verifier', async () => {
    const r = await fetch(`${relay.base}/apps/salesforce/connect`, { redirect: 'manual' })
    expect(r.status).toBe(302)
    const loc = new URL(r.headers.get('location')!)
    expect(`${loc.origin}${loc.pathname}`).toBe(`${sf.base}/services/oauth2/authorize`)
    expect(loc.searchParams.get('response_type')).toBe('code')
    expect(loc.searchParams.get('client_id')).toBe('CONSUMER_KEY')
    expect(loc.searchParams.get('redirect_uri')).toBe(`${relay.base}/apps/salesforce/callback`)
    const challenge = loc.searchParams.get('code_challenge')!
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const cb = await fetch(`${relay.base}/apps/salesforce/callback?code=CODE-1&state=${loc.searchParams.get('state')}`)
    expect(cb.status).toBe(200)
    const form = tokenCalls[0]!
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'CODE-1',
      client_id: 'CONSUMER_KEY',
      client_secret: 'CONSUMER_SECRET',
      redirect_uri: `${relay.base}/apps/salesforce/callback`,
    })
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(challenge)
    expect(codeChallenge(form.get('code_verifier')!)).toBe(challenge)
    expect(sf.seen[0]!.headers['content-type']).toBe('application/x-www-form-urlencoded')
  })

  it('refuses a callback with an unknown state and uses a state only once', async () => {
    expect((await fetch(`${relay.base}/apps/salesforce/callback?code=x&state=nope`)).status).toBe(400)
    const r = await fetch(`${relay.base}/apps/salesforce/connect`, { redirect: 'manual' })
    const state = new URL(r.headers.get('location')!).searchParams.get('state')
    expect((await fetch(`${relay.base}/apps/salesforce/callback?code=x&state=${state}`)).status).toBe(200)
    expect((await fetch(`${relay.base}/apps/salesforce/callback?code=x&state=${state}`)).status).toBe(400)
  })

  it('refreshes the access token with the refresh token when Salesforce answers 401, then repeats the call', async () => {
    expireFirstAccessToken = true
    await connect()
    known['Contact:ana@example.com'] = '003000000000001AAA'
    ctx.emit(viewed('ana@example.com', '40%'))
    await waitFor(() => tasks().length >= 1)
    const refresh = tokenCalls.find((f) => f.get('grant_type') === 'refresh_token')!
    expect(Object.fromEntries(refresh)).toEqual({ grant_type: 'refresh_token', refresh_token: 'refresh-1', client_id: 'CONSUMER_KEY', client_secret: 'CONSUMER_SECRET' })
    expect(tasks()[0]!.headers.authorization).toBe('Bearer fresh-token')
  })
})

describe('logging a Task', () => {
  it('looks the viewer up as a Contact, then a Lead, with the documented query encoding, and creates a completed Task', async () => {
    await connect()
    known['Lead:ana@example.com'] = '00Q000000000001AAA'
    ctx.setNow(new Date('2026-11-10T15:30:00Z'))
    ctx.emit(viewed('Ana@Example.com', '75%'))
    await waitFor(() => tasks().length >= 1)

    const queries = sf.seen.filter((r) => r.url.startsWith('/services/data/v62.0/query'))
    expect(queries).toHaveLength(2)
    expect(queries[0]!.method).toBe('GET')
    expect(queries[0]!.headers.authorization).toBe('Bearer access-1')
    expect(queries[0]!.url).toContain('?q=SELECT+Id+FROM+Contact+WHERE+Email+%3D+%27ana%40example.com%27+ORDER+BY+LastModifiedDate+DESC+LIMIT+1')
    expect(new URL(queries[1]!.url, 'http://x').searchParams.get('q')).toBe("SELECT Id FROM Lead WHERE Email = 'ana@example.com' AND IsConverted = false ORDER BY LastModifiedDate DESC LIMIT 1")

    const [task] = tasks()
    expect(task!.method).toBe('POST')
    expect(task!.url).toBe('/services/data/v62.0/sobjects/Task')
    expect(task!.headers['content-type']).toBe('application/json')
    expect(JSON.parse(task!.body)).toEqual({
      Subject: 'Watched Product tour (75%)',
      Status: 'Completed',
      Priority: 'Normal',
      ActivityDate: '2026-11-10',
      WhoId: '00Q000000000001AAA',
      Description: `Watched 75% of Product tour in FormREC.\n${relay.base}/v/${share.shareId}`,
    })
  })

  it('prefers a Contact over a Lead, and escapes quotes in the SOQL literal', async () => {
    await connect()
    known["Contact:o'brien@example.com"] = '003000000000009AAA'
    known["Lead:o'brien@example.com"] = '00Q000000000009AAA'
    ctx.emit(viewed("o'brien@example.com", '100%'))
    await waitFor(() => tasks().length >= 1)
    expect(sf.seen.filter((r) => r.url.includes('/query'))).toHaveLength(1)
    expect(new URL(sf.seen.find((r) => r.url.includes('/query'))!.url, 'http://x').searchParams.get('q')).toContain("Email = 'o\\'brien@example.com'")
    expect(JSON.parse(tasks()[0]!.body).WhoId).toBe('003000000000009AAA')
    expect(soqlString("a'b\\c")).toBe("a\\'b\\\\c")
    expect(soqlFor('Contact', 'x@y.co')).toBe("SELECT Id FROM Contact WHERE Email = 'x@y.co' ORDER BY LastModifiedDate DESC LIMIT 1")
    expect(taskBody('003X', { title: 'T', url: 'https://u' }, 49.6, '2026-01-02').Subject).toBe('Watched T (50%)')
  })

  it('updates the same Task during a visit and starts a new one after the visit window', async () => {
    await connect()
    known['Contact:ana@example.com'] = '003000000000001AAA'
    ctx.setNow(new Date('2026-11-10T10:00:00Z'))
    ctx.emit(viewed('ana@example.com', '0%'))
    await waitFor(() => tasks().length >= 1)
    ctx.setNow(new Date('2026-11-10T10:05:00Z'))
    ctx.emit(viewed('ana@example.com', '100%'))
    await waitFor(() => tasks().length >= 2)
    expect(tasks()[1]!.method).toBe('PATCH')
    expect(tasks()[1]!.url).toBe('/services/data/v62.0/sobjects/Task/00T000000000001AAA')
    expect(JSON.parse(tasks()[1]!.body)).toMatchObject({ Subject: 'Watched Product tour (100%)' })
    ctx.setNow(new Date('2026-11-10T12:00:00Z'))
    ctx.emit(viewed('ana@example.com', '10%'))
    await waitFor(() => tasks().length >= 3)
    expect(tasks()[2]!.method).toBe('POST')
  })

  it('logs nothing for an unidentified viewer, other events, or an email with no Contact or Lead', async () => {
    await connect()
    ctx.emit(viewed('Someone', '50%'))
    ctx.emit(viewed('Sam Rivera', '50%'))
    ctx.emit({ ...viewed('ana@example.com', 'hi'), type: 'commented' })
    ctx.emit(viewed('nobody@example.com', '50%'))
    await waitFor(() => ctx.logs.some((l) => l.includes('no Contact or Lead')))
    expect(tasks()).toHaveLength(0)
    expect(sf.seen.filter((r) => r.url.includes('/query'))).toHaveLength(2)
  })
})

describe('GET /apps/salesforce/engagement', () => {
  it('needs the org secret header, compared in constant time, and answers views, completion and last viewed', async () => {
    await connect()
    known['Contact:ana@example.com'] = '003000000000001AAA'
    ctx.setNow(new Date('2026-11-10T10:00:00Z'))
    ctx.emit(viewed('ana@example.com', '60%'))
    await waitFor(() => tasks().length >= 1)
    const url = `${relay.base}/apps/salesforce/engagement?email=Ana%40example.com`
    expect((await fetch(url)).status).toBe(401)
    expect((await fetch(url, { headers: { 'x-formrec-secret': 'org-secret-124' } })).status).toBe(401)
    expect((await fetch(url, { headers: { 'x-formrec-secret': 'short' } })).status).toBe(401)
    const ok = await fetch(url, { headers: { 'x-formrec-secret': 'org-secret-123' } })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({
      email: 'ana@example.com',
      views: 1,
      completionPct: 60,
      lastViewedAt: '2026-11-10T10:00:00.000Z',
      recordings: [{ shareId: share.shareId, title: 'Product tour', durationMs: 90_000, views: 1, completionPct: 60, embedUrl: `${relay.base}/e/${share.shareId}` }],
    })
    expect((await fetch(`${relay.base}/apps/salesforce/engagement?email=nope`, { headers: { 'x-formrec-secret': 'org-secret-123' } })).status).toBe(400)
    const none = await (await fetch(`${relay.base}/apps/salesforce/engagement?email=zed%40example.com`, { headers: { 'x-formrec-secret': 'org-secret-123' } })).json()
    expect(none).toMatchObject({ views: 0, recordings: [], lastViewedAt: null })
  })

  it('is closed until the owner sets a secret', async () => {
    ctx.setConfig('salesforce', { clientId: 'k' })
    const r = await fetch(`${relay.base}/apps/salesforce/engagement?email=a%40b.co`, { headers: { 'x-formrec-secret': '' } })
    expect(r.status).toBe(503)
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcd')).toBe(false)
  })
})

describe('the SFDX project', () => {
  const root = path.resolve('apps/salesforce')
  const main = path.join(root, 'force-app/main/default')
  const read = (p: string) => readFile(path.join(main, p), 'utf8')

  it('has a project file pointing at force-app', async () => {
    const project = JSON.parse(await readFile(path.join(root, 'sfdx-project.json'), 'utf8'))
    expect(project.packageDirectories).toEqual([{ path: 'force-app', default: true }])
    expect(project.sourceApiVersion).toMatch(/^\d+\.0$/)
  })

  it('exposes formrecPlayer on the record page of Lead, Contact, Opportunity and Account', async () => {
    const meta = await read('lwc/formrecPlayer/formrecPlayer.js-meta.xml')
    expect(meta).toContain('<LightningComponentBundle xmlns="http://soap.sforce.com/2006/04/metadata">')
    expect(meta).toContain('<isExposed>true</isExposed>')
    expect(meta).toContain('<target>lightning__RecordPage</target>')
    for (const o of ['Lead', 'Contact', 'Opportunity', 'Account']) expect(meta).toContain(`<object>${o}</object>`)
    const js = await read('lwc/formrecPlayer/formrecPlayer.js')
    expect(js).toContain('@api recordId')
    expect(js).toContain("startsWith('https://')")
    const html = await read('lwc/formrecPlayer/formrecPlayer.html')
    expect(html).toContain('<iframe')
    for (const id of ['views', 'completion', 'last-viewed', 'title']) expect(html).toContain(`data-id="${id}"`)
  })

  it('allows frames from the relay, and calls it through a Named Credential with the secret in an External Credential header', async () => {
    const csp = await read('cspTrustedSites/FormRec_Relay.cspTrustedSite-meta.xml')
    expect(csp).toContain('<isApplicableToFrameSrc>true</isApplicableToFrameSrc>')
    expect(csp).toMatch(/<endpointUrl>https:\/\/[^<]+<\/endpointUrl>/)
    expect(csp).toContain('<isActive>true</isActive>')
    const named = await read('namedCredentials/FormRec_Relay.namedCredential-meta.xml')
    expect(named).toContain('<namedCredentialType>SecuredEndpoint</namedCredentialType>')
    expect(named).toContain('<externalCredential>FormRec_Relay</externalCredential>')
    expect(named).toMatch(/<parameterType>Url<\/parameterType>\s*<parameterValue>https:\/\//)
    const external = await read('externalCredentials/FormRec_Relay.externalCredential-meta.xml')
    expect(external).toContain('<authenticationProtocol>Custom</authenticationProtocol>')
    expect(external).toContain('<parameterName>X-FormRec-Secret</parameterName>')
    expect(external).toContain('<parameterType>AuthHeader</parameterType>')
    const apex = await read('classes/FormRecEngagement.cls')
    expect(apex).toContain('callout:FormRec_Relay/apps/salesforce/engagement?email=')
    expect(apex).not.toMatch(/setHeader/)
    const install = await readFile(path.join(root, 'INSTALL.md'), 'utf8')
    expect(install).toContain('sf project deploy start')
  })
})

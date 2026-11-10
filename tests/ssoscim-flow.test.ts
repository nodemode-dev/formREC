/**
 * SSO and SCIM on a real relay with a real FormRec app (R4-42, R4-35, R4-24 Domain Capture): domain verification by DNS
 * TXT (injected resolver) and by email, SSO through a fake OpenID Connect provider with just-in-time provisioning and the
 * role claim, Enforce SSO refusing an email link, and SCIM 2.0 (RFC 7643, 7644): create, filter, paging, patch active
 * false (sessions ended on the relay, the person deactivated on the computer after a sync), groups with a role mapping,
 * a bad token, and the owner's push never undoing a deprovision. Crosses relay, workspace and share sign-in. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createSession, findSession } from '../src/features/share/auth-store.js'
import { readPeople } from '../src/features/workspace/people.js'
import { mergePushed } from '../src/relay/api.js'
import { parseFilter } from '../src/relay/scim/filter.js'
import { PeopleSchema } from '../src/features/workspace/people.js'
import { connect, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'
import { cookieOf, fakeProvider, type FakeProvider } from './viewer-auth-helpers.js'

let r: TestRelay
let t: TestApp
let p: FakeProvider
const sent: { to: string[]; text: string }[] = []
const txt = new Map<string, string[][]>()
let token = ''
let providerId = ''

const sso = (path_: string, method = 'GET', body?: unknown): Promise<Reply> => t.owner(`/api/relay/sso${path_}`, method, body)
const scim = (path_: string, method = 'GET', body?: unknown, auth = `Bearer ${token}`): Promise<Reply> =>
  request(`${r.base}/scim/v2${path_}`, method, body, { Authorization: auth, 'Content-Type': 'application/scim+json' })
const sync = async (): Promise<any> => (await t.owner('/api/relay/sync', 'POST')).body
const relayPerson = async (email: string) => (await readPeople(r.dataDir)).people.find((x) => x.email === email)
const localPerson = async (email: string) => (await readPeople(t.dataDir)).people.find((x) => x.email === email)
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User'
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'
const EXT = 'urn:formrec:params:scim:schemas:extension:workspace:2.0:User'

beforeAll(async () => {
  p = await fakeProvider()
  r = await startTestRelay({
    viewerAuth: { mail: { ready: async () => true, send: async (_d, m) => { sent.push({ to: m.to as string[], text: m.text ?? '' }); return { id: 'x', via: 'smtp' } } } },
    resolveTxt: async (name) => {
      const found = txt.get(name)
      if (!found) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' })
      return found
    },
  })
  t = await startTestApp()
  await t.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  expect((await connect(t, r)).status).toBe(200)
}, 120_000)
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
  await p.close()
})

describe('domain verification', () => {
  it('refuses a public mail provider and a non-domain', async () => {
    expect((await sso('/domains', 'POST', { domain: 'gmail.com' })).status).toBe(400)
    expect((await sso('/domains', 'POST', { domain: 'not a domain' })).status).toBe(400)
  })

  it('verifies by a DNS TXT record the relay reads with its resolver, and lists method and date', async () => {
    const claim = await sso('/domains', 'POST', { domain: 'Acme.test' })
    expect(claim.status).toBe(200)
    const { dnsName, dnsValue } = claim.body.challenge
    expect(dnsName).toBe('_formrec-challenge.acme.test')
    expect(dnsValue).toMatch(/^formrec-domain-verification=[A-Za-z0-9_-]{20,}$/)
    const notYet = await sso('/domains/acme.test/verify', 'POST', { method: 'dns' })
    expect(notYet.body.verified).toBe(false)
    txt.set(dnsName, [['some other record'], [dnsValue.slice(0, 30), dnsValue.slice(30)]])
    const done = await sso('/domains/acme.test/verify', 'POST', { method: 'dns' })
    expect(done.body.verified).toBe(true)
    const state = (await sso('')).body
    expect(state.domains[0]).toMatchObject({ domain: 'acme.test', status: 'verified', method: 'dns' })
    expect(state.domains[0].verifiedAt).toMatch(/^\d{4}-/)
    expect(state.domains[0].challenge).toBeUndefined()
  })

  it('verifies by an email link to a role address, once', async () => {
    await sso('/domains', 'POST', { domain: 'corp.test' })
    expect((await sso('/domains/corp.test/verify', 'POST', { method: 'email', address: 'sales' })).status).toBe(400)
    const mailed = await sso('/domains/corp.test/verify', 'POST', { method: 'email', address: 'admin' })
    expect(mailed.body.sentTo).toBe('admin@corp.test')
    expect(sent.at(-1)!.to).toEqual(['admin@corp.test'])
    const link = /https?:\/\/\S+\/relay-api\/sso\/verify-email\/[A-Za-z0-9_-]+/.exec(sent.at(-1)!.text)![0]
    expect((await request(link)).status).toBe(200)
    expect((await request(link)).status).toBe(410)
    const row = (await sso('')).body.domains.find((d: { domain: string }) => d.domain === 'corp.test')
    expect(row).toMatchObject({ status: 'verified', method: 'email', verifiedBy: 'admin@corp.test' })
  })

  it('a non-owner reaches none of it', async () => {
    const out = await request(`${r.base}/relay-api/sso`)
    expect(out.status).toBe(401)
  })
})

describe('SSO through a fake OpenID Connect provider', () => {
  const signIn = async (email: string, claims: Record<string, unknown> = {}): Promise<Reply> => {
    const start = await request(`${r.base}/s-api/auth/oidc/${providerId}/start?return=/`)
    expect(start.status).toBe(302)
    const state = cookieOf(start, 'frs_oidc')
    p.next = { claims }
    const back = p.authorize(start.headers.location!, email)
    return request(back.replace(/^https?:\/\/[^/]+/, '').replace(/^/, r.base), 'GET', undefined, { Cookie: state })
  }

  it('configures the connection per verified domain, write-only secret, discovery checked', async () => {
    const unverified = await sso('/domains', 'POST', { domain: 'later.test' })
    expect(unverified.status).toBe(200)
    const refused = await sso('/domains/later.test/sso', 'PUT', { name: 'X', issuer: p.issuer, clientId: p.clientId })
    expect(refused.status).toBe(409)
    const bad = await sso('/domains/acme.test/sso', 'PUT', { name: 'X', issuer: 'http://127.0.0.1:9', clientId: 'c' })
    expect(bad.status).toBe(400)
    const ok = await sso('/domains/acme.test/sso', 'PUT', { kind: 'okta', name: 'Acme Okta', issuer: p.issuer, clientId: p.clientId, clientSecret: p.clientSecret, roleClaim: 'formrecRole', defaultRole: 'creator', capture: true })
    expect(ok.status).toBe(200)
    expect(ok.text).not.toContain(p.clientSecret)
    const row = ok.body.domains.find((d: { domain: string }) => d.domain === 'acme.test')
    providerId = row.sso.providerId
    expect(row.sso).toMatchObject({ configured: true, hasSecret: true, roleClaim: 'formrecRole', enforce: false })
    expect(row.redirectUri).toBe(`${r.base}/s-api/auth/oidc/${providerId}/callback`)
    const file = path.join(r.dataDir, 'sso', 'config.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const kept = await sso('/domains/acme.test/sso', 'PUT', { kind: 'okta', name: 'Acme Okta', issuer: p.issuer, clientId: p.clientId, roleClaim: 'formrecRole', defaultRole: 'creator', capture: true })
    expect(kept.body.domains.find((d: { domain: string }) => d.domain === 'acme.test').sso.hasSecret).toBe(true)
  })

  it('provisions a person just in time with the role from the claim, or the domain default', async () => {
    const admin = await signIn('dana@acme.test', { formrecRole: 'admin' })
    expect(admin.status).toBe(302)
    expect(cookieOf(admin, 'frs_sess')).toMatch(/^frs_sess=/)
    expect(await relayPerson('dana@acme.test')).toMatchObject({ role: 'admin', via: 'idp', active: true })
    const plain = await signIn('eli@acme.test')
    expect(plain.status).toBe(302)
    expect(await relayPerson('eli@acme.test')).toMatchObject({ role: 'creator', via: 'idp' })
    const list = await signIn('fay@acme.test', { formrecRole: ['viewer', 'creator'] })
    expect(list.status).toBe(302)
    expect(await relayPerson('fay@acme.test')).toMatchObject({ role: 'creator' })
  })

  it('refuses another domain, and the person reaches the computer through the pull', async () => {
    const other = await signIn('mallory@other.test', { formrecRole: 'admin' })
    expect(other.status).toBe(403)
    expect(await relayPerson('mallory@other.test')).toBeUndefined()
    await sync()
    expect(await localPerson('dana@acme.test')).toMatchObject({ role: 'admin', via: 'idp', active: true })
    expect(await localPerson('eli@acme.test')).toMatchObject({ role: 'creator' })
  })

  it('looks up the SSO connection for an address', async () => {
    const hit = await request(`${r.base}/s-api/auth/sso?email=zed@acme.test`)
    expect(hit.body).toMatchObject({ sso: true, name: 'Acme Okta', enforced: false })
    expect(hit.body.start).toContain(`/s-api/auth/oidc/${providerId}/start`)
    expect((await request(`${r.base}/s-api/auth/sso?email=zed@elsewhere.test`)).body).toEqual({ sso: false })
  })

  it('Enforce SSO needs a first sign-in, then refuses the email link and ends the domain\'s other sessions', async () => {
    const body = { kind: 'okta', name: 'Acme Okta', issuer: p.issuer, clientId: p.clientId, roleClaim: 'formrecRole', defaultRole: 'creator', capture: true, enforce: true }
    const emailSession = await createSession(r.dataDir, { email: 'bob@acme.test', name: 'Bob', via: 'email' }, new Date())
    const ssoSession = cookieOf(await signIn('dana@acme.test'), 'frs_sess').split('=')[1]!
    expect((await sso('/domains/acme.test/sso', 'PUT', body)).status).toBe(200)
    expect(await findSession(r.dataDir, emailSession, new Date())).toBeUndefined()
    expect(await findSession(r.dataDir, ssoSession, new Date())).toBeDefined()
    const link = await request(`${r.base}/s-api/auth/email`, 'POST', { email: 'ann@acme.test', return: '/' })
    expect(link.status).toBe(403)
    expect(link.body.error).toMatch(/single sign-on/i)
    expect(link.body.sso.start).toContain(providerId)
    expect(sent.some((m) => m.to.includes('ann@acme.test'))).toBe(false)
    const elsewhere = await request(`${r.base}/s-api/auth/email`, 'POST', { email: 'ann@elsewhere.test', return: '/' })
    expect(elsewhere.status).not.toBe(403)
    expect((await sso('')).body.domains[0].sso.enforce).toBe(true)
    expect((await t.owner('/api/relay/sso/domains/acme.test/sso', 'PUT', { ...body, enforce: false })).status).toBe(200)
    expect((await request(`${r.base}/s-api/auth/email`, 'POST', { email: 'ann@acme.test', return: '/' })).status).not.toBe(403)
    expect((await t.owner('/api/relay/sso/domains/acme.test/sso', 'PUT', { ...body, enforce: true })).status).toBe(200)
  })

  it('a deactivated person stays out of SSO', async () => {
    await t.owner(`/api/workspace/people/${(await localPerson('eli@acme.test'))!.id}`, 'PATCH', { active: false })
    await sync()
    expect((await relayPerson('eli@acme.test'))?.active).toBe(false)
    expect((await signIn('eli@acme.test')).status).toBe(403)
  })
})

describe('SCIM 2.0', () => {
  it('is off without a token, and a token is shown once and kept as a hash', async () => {
    expect((await scim('/Users', 'GET', undefined, 'Bearer nothing-nothing-nothing-1')).status).toBe(401)
    const made = await sso('/scim/token', 'POST', {})
    expect(made.status).toBe(200)
    token = made.body.token
    expect(token).toMatch(/^frscim_/)
    const config = await readFile(path.join(r.dataDir, 'sso', 'config.json'), 'utf8')
    expect(config).not.toContain(token)
    const state = (await sso('')).body
    expect(state.scim).toMatchObject({ enabled: true, baseUrl: `${r.base}/scim/v2` })
    expect(JSON.stringify(state)).not.toContain(token)
  })

  it('answers a bad token with the RFC 7644 error shape', async () => {
    const bad = await scim('/Users', 'GET', undefined, 'Bearer frscim_wrongwrongwrongwrongwrong')
    expect(bad.status).toBe(401)
    expect(bad.headers['content-type']).toContain('application/scim+json')
    expect(bad.body).toMatchObject({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '401' })
    expect((await scim('/Users', 'GET', undefined, 'Basic abc')).status).toBe(401)
  })

  it('publishes ServiceProviderConfig, ResourceTypes and Schemas', async () => {
    const spc = (await scim('/ServiceProviderConfig')).body
    expect(spc).toMatchObject({ patch: { supported: true }, bulk: { supported: false }, filter: { supported: true, maxResults: 200 }, authenticationSchemes: [{ type: 'oauthbearertoken' }] })
    expect((await scim('/ResourceTypes')).body.Resources.map((x: { id: string }) => x.id)).toEqual(['User', 'Group'])
    expect((await scim('/ResourceTypes/User')).body).toMatchObject({ endpoint: '/Users', schema: USER })
    const schemas = (await scim('/Schemas')).body.Resources.map((x: { id: string }) => x.id)
    expect(schemas).toContain(USER)
    expect(schemas).toContain(EXT)
    expect((await scim('/Schemas/nope')).status).toBe(404)
  })

  let ids: Record<string, string> = {}

  it('creates users (201, Location), refuses a duplicate and an unverified domain', async () => {
    for (const n of ['one', 'two', 'three']) {
      const made = await scim('/Users', 'POST', { schemas: [USER], userName: `${n}@acme.test`, externalId: `ext-${n}`, name: { givenName: n, familyName: 'Person' }, emails: [{ value: `${n}@acme.test`, type: 'work', primary: true }], active: true })
      expect(made.status).toBe(201)
      expect(made.headers.location).toBe(`${r.base}/scim/v2/Users/${made.body.id}`)
      expect(made.body).toMatchObject({ userName: `${n}@acme.test`, active: true, meta: { resourceType: 'User' } })
      ids[n] = made.body.id
    }
    const dup = await scim('/Users', 'POST', { schemas: [USER], userName: 'ONE@acme.test' })
    expect(dup.status).toBe(409)
    expect(dup.body.scimType).toBe('uniqueness')
    const unverified = await scim('/Users', 'POST', { schemas: [USER], userName: 'x@unverified.test' })
    expect(unverified.status).toBe(400)
    expect(unverified.body.scimType).toBe('invalidValue')
    expect((await scim('/Users', 'POST', { schemas: [USER], userName: 'not-an-email' })).status).toBe(400)
    expect(await relayPerson('one@acme.test')).toMatchObject({ role: 'viewer', via: 'idp', name: 'one Person' })
  })

  it('filters and pages', async () => {
    const hit = await scim(`/Users?filter=${encodeURIComponent('userName eq "TWO@acme.test"')}`)
    expect(hit.body).toMatchObject({ schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 1, startIndex: 1, itemsPerPage: 1 })
    expect(hit.body.Resources[0].id).toBe(ids['two'])
    expect((await scim(`/Users?filter=${encodeURIComponent('userName eq "none@acme.test"')}`)).body.totalResults).toBe(0)
    const both = await scim(`/Users?filter=${encodeURIComponent('externalId eq "ext-one" or (userName sw "three" and active eq true)')}`)
    expect(both.body.totalResults).toBe(2)
    const page = await scim('/Users?startIndex=2&count=1')
    expect(page.body).toMatchObject({ totalResults: 3, startIndex: 2, itemsPerPage: 1 })
    expect((await scim('/Users?count=0')).body.Resources ?? []).toEqual([])
    const bad = await scim(`/Users?filter=${encodeURIComponent('userName xx "a"')}`)
    expect(bad.status).toBe(400)
    expect(bad.body.scimType).toBe('invalidFilter')
    expect(() => parseFilter('not (active eq false)')).not.toThrow()
    expect((await scim('/Users/' + ids['one'])).body.userName).toBe('one@acme.test')
    expect((await scim('/Users/nope')).status).toBe(404)
  })

  it('PUT replaces, PATCH sets the role by extension attribute', async () => {
    const put = await scim(`/Users/${ids['one']}`, 'PUT', { schemas: [USER], userName: 'one@acme.test', displayName: 'One Renamed', active: true })
    expect(put.body.displayName).toBe('One Renamed')
    expect((await scim(`/Users/${ids['one']}`, 'PUT', { schemas: [USER], userName: 'other@acme.test' })).status).toBe(400)
    const patched = await scim(`/Users/${ids['one']}`, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'Add', path: `${EXT}:role`, value: 'creator' }] })
    expect(patched.status).toBe(200)
    expect(patched.body[EXT]).toEqual({ role: 'creator' })
    expect(await relayPerson('one@acme.test')).toMatchObject({ role: 'creator', name: 'One Renamed' })
    const noPath = await scim(`/Users/${ids['one']}`, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'replace', value: { [EXT]: { role: 'default' } } }] })
    expect(noPath.body[EXT]).toBeUndefined()
    expect(await relayPerson('one@acme.test')).toMatchObject({ role: 'viewer' })
  })

  it('patch active false deprovisions at once: sessions end on the relay, and the computer follows after a sync', async () => {
    await sync()
    expect(await localPerson('two@acme.test')).toMatchObject({ active: true, via: 'idp' })
    const session = await createSession(r.dataDir, { email: 'two@acme.test', name: 'Two', via: 'email' }, new Date())
    expect(await findSession(r.dataDir, session, new Date())).toBeDefined()
    const off = await scim(`/Users/${ids['two']}`, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'replace', path: 'active', value: 'False' }] })
    expect(off.status).toBe(200)
    expect(off.body.active).toBe(false)
    expect(await findSession(r.dataDir, session, new Date())).toBeUndefined()
    expect(await relayPerson('two@acme.test')).toMatchObject({ active: false })
    // The computer still has her active until it syncs; its push must not bring her back on the relay.
    const pushed = await sync()
    expect(pushed.pulled).toBeGreaterThanOrEqual(0)
    expect(await localPerson('two@acme.test')).toMatchObject({ active: false })
    expect(await relayPerson('two@acme.test')).toMatchObject({ active: false })
    const again = await request(`${r.base}/s-api/auth/me`, 'GET', undefined, { Cookie: `frs_sess=${session}` })
    expect(again.body.viewer).toBeNull()
    const on = await scim(`/Users/${ids['two']}`, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'replace', value: { active: true } }] })
    expect(on.body.active).toBe(true)
    await sync()
    expect(await localPerson('two@acme.test')).toMatchObject({ active: true })
  })

  it('mergePushed keeps the identity provider\'s newer version over a stale push', () => {
    const person = { id: 'a', name: 'A', email: 'a@acme.test', groups: [], active: false, addedAt: 'x', role: 'viewer' as const, via: 'idp' as const }
    const stale = PeopleSchema.parse({ people: [{ ...person, active: true }] })
    const relay = PeopleSchema.parse({ people: [person] })
    expect(mergePushed(stale, relay, [], { people: [person], groups: [], goneGroups: [] }).people[0]!.active).toBe(false)
    expect(mergePushed(stale, relay, []).people[0]!.active).toBe(true)
  })

  it('DELETE deprovisions and the resource is gone', async () => {
    const gone = await scim(`/Users/${ids['three']}`, 'DELETE')
    expect(gone.status).toBe(204)
    expect((await scim(`/Users/${ids['three']}`)).status).toBe(404)
    expect(await relayPerson('three@acme.test')).toMatchObject({ active: false })
    await sync()
    expect(await localPerson('three@acme.test')).toMatchObject({ active: false })
  })

  it('groups: members added and removed, mapped to a role and to a workspace group on the computer', async () => {
    expect((await sso('/scim', 'PUT', { defaultRole: 'viewer', groupRoles: { 'FormRec Admins': 'admin' } })).status).toBe(200)
    const made = await scim('/Groups', 'POST', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'FormRec Admins', members: [{ value: ids['one'] }] })
    expect(made.status).toBe(201)
    const gid = made.body.id
    expect((await scim('/Groups', 'POST', { displayName: 'formrec admins' })).status).toBe(409)
    expect((await scim('/Groups', 'POST', { displayName: 'Ghosts', members: [{ value: 'nobody' }] })).status).toBe(400)
    expect(await relayPerson('one@acme.test')).toMatchObject({ role: 'admin' })
    const found = await scim(`/Groups?filter=${encodeURIComponent('displayName eq "formrec admins"')}`)
    expect(found.body.totalResults).toBe(1)
    const add = await scim(`/Groups/${gid}`, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'add', path: 'members', value: [{ value: ids['two'] }] }] })
    expect(add.body.members.map((m: { value: string }) => m.value).sort()).toEqual([ids['one'], ids['two']].sort())
    expect((await scim(`/Users/${ids['two']}`)).body.groups[0]).toMatchObject({ value: gid, display: 'FormRec Admins' })
    await sync()
    const wsGroup = (await readPeople(t.dataDir)).groups.find((g) => g.name === 'FormRec Admins')
    expect(wsGroup).toBeDefined()
    expect(await localPerson('two@acme.test')).toMatchObject({ role: 'admin', groups: [wsGroup!.id] })
    const rm = await scim(`/Groups/${gid}`, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'remove', path: `members[value eq "${ids['two']}"]` }] })
    expect(rm.body.members.map((m: { value: string }) => m.value)).toEqual([ids['one']])
    expect(await relayPerson('two@acme.test')).toMatchObject({ role: 'viewer', groups: [] })
    await sync()
    expect(await localPerson('two@acme.test')).toMatchObject({ role: 'viewer', groups: [] })
    expect((await scim(`/Groups/${gid}`, 'DELETE')).status).toBe(204)
    await sync()
    expect((await readPeople(t.dataDir)).groups.some((g) => g.name === 'FormRec Admins')).toBe(false)
    expect(await localPerson('one@acme.test')).toMatchObject({ role: 'viewer', groups: [] })
  })

  it('rotating the token stops the old one; the MCP policy tool reports the state without a secret', async () => {
    const old = token
    token = (await sso('/scim/token', 'POST', {})).body.token
    expect((await scim('/Users', 'GET', undefined, `Bearer ${old}`)).status).toBe(401)
    expect((await scim('/Users')).status).toBe(200)
    await sync()
    const cached = JSON.parse(await readFile(path.join(t.dataDir, 'relay', 'sso-state.json'), 'utf8'))
    expect(cached.scim).toMatchObject({ enabled: true })
    expect(cached.domains.find((d: { domain: string }) => d.domain === 'acme.test').sso).toMatchObject({ configured: true, enforce: true, hasSecret: true })
    const text = JSON.stringify(cached)
    for (const secret of [token, old, p.clientSecret]) expect(text).not.toContain(secret)
    expect((await sso('/scim/token', 'DELETE')).body.scim.enabled).toBe(false)
    expect((await scim('/Users')).status).toBe(401)
  })
})

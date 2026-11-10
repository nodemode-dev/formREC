/**
 * SAML 2.0 single sign-on on a real relay with a real FormRec app (R4-42): SP metadata, IdP metadata imported from an
 * https address or pasted XML, the owner's connection routes, SP-initiated login over the HTTP-Redirect binding, the
 * Assertion Consumer Service over the HTTP-POST binding with responses signed by an identity provider built in the test
 * (xml-crypto), just-in-time provisioning with the role from an attribute, certificate rotation, Domain Capture, a
 * deactivated person, and the crossing features: the person and role reach the computer after the sync like an OpenID
 * Connect sign-in does, and Enforce SSO with a SAML connection refuses an email link and ends the domain's other
 * sessions. The attacks are in tests/saml-attacks.test.ts. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createSession, findSession } from '../src/features/share/auth-store.js'
import { request } from './relay-kit.js'
import { cookieOf, fakeProvider, type FakeProvider } from './viewer-auth-helpers.js'
import { buildResponse, idpMetadata, makeKey, type IdpKey } from './saml-idp.js'
import { IDP_ENTITY, IDP_SSO, startSamlWorld, type SamlWorld } from './saml-world.js'

let w: SamlWorld
let oidc: FakeProvider

beforeAll(async () => {
  oidc = await fakeProvider()
  w = await startSamlWorld()
}, 120_000)
afterAll(async () => {
  await w?.close()
  await oidc?.close()
})

describe('service provider metadata and the connection', () => {
  it('shows the entity id and the Assertion Consumer Service to copy, before and after the connection is saved', async () => {
    const row = (await w.sso('')).body.domains[0]
    expect(row.saml.entityId).toBe(`${w.r.base}/s-api/auth/saml/${w.providerId}/metadata`)
    expect(row.saml.acsUrl).toBe(`${w.r.base}/s-api/auth/saml/${w.providerId}/acs`)
    expect(row.sso).toMatchObject({ configured: true, protocol: 'saml', kind: 'saml', name: 'Acme SAML', issuer: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: 1, roleClaim: 'formrecRole', defaultRole: 'creator', capture: true, enforce: false })
    expect(row.saml.certificates[0].subject).toContain('Test IdP')
    expect(row.saml.certificates[0].fingerprint).toMatch(/^[0-9A-F:]{95}$/)
  })

  it('serves the SP metadata: entity id, HTTP-POST Assertion Consumer Service, signed assertions wanted, email NameID', async () => {
    const res = await request(w.sp.metadataUrl)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('application/samlmetadata+xml')
    expect(res.text).toContain(`entityID="${w.sp.entityId}"`)
    expect(res.text).toMatch(new RegExp(`<(?:md:)?AssertionConsumerService[^>]*Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"[^>]*Location="${w.sp.acsUrl}"|<(?:md:)?AssertionConsumerService[^>]*Location="${w.sp.acsUrl}"[^>]*Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"`))
    expect(res.text).toContain('WantAssertionsSigned="true"')
    expect(res.text).toContain('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress')
    expect((await request(`${w.r.base}/s-api/auth/saml/sso-00000000/metadata`)).status).toBe(404)
  })

  it('keeps the connection file private and holds no secret', async () => {
    const file = path.join(w.r.dataDir, 'sso', 'config.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const config = JSON.parse(await readFile(file, 'utf8'))
    expect(config.domains[0].saml).toMatchObject({ idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO })
    expect(config.domains[0].sso).toBeUndefined()
  })

  it('imports the identity provider from an https metadata address (an http loopback address in this test)', async () => {
    const key = await makeKey('Fetched IdP')
    const xml = idpMetadata('https://idp2.acme.test/e', 'https://idp2.acme.test/sso', [key.cert])
    const server = http.createServer((req, res) => {
      if (req.url === '/metadata') res.writeHead(200, { 'Content-Type': 'application/samlmetadata+xml' }).end(xml)
      else res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const missing = await w.saveSaml({ name: 'Fetched', metadataUrl: `${base}/nothing` })
      expect(missing.status).toBe(400)
      expect(missing.body.error).toMatch(/metadata was not accepted.*answered 404/)
      const ok = await w.saveSaml({ name: 'Fetched', metadataUrl: `${base}/metadata`, roleAttribute: 'formrecRole', defaultRole: 'creator' })
      expect(ok.status).toBe(200)
      expect(ok.body.domains[0].sso).toMatchObject({ protocol: 'saml', issuer: 'https://idp2.acme.test/e', ssoUrl: 'https://idp2.acme.test/sso', certificates: 1 })
    } finally {
      server.close()
    }
    const back = await w.saveSaml({ name: 'Acme SAML', metadataXml: idpMetadata(IDP_ENTITY, IDP_SSO, [w.idp.cert]), roleAttribute: 'formrecRole', defaultRole: 'creator' })
    expect(back.status).toBe(200)
  })

  it('refuses metadata that is not usable, with the reason', async () => {
    const bad = async (metadataXml: string): Promise<string> => {
      const out = await w.saveSaml({ name: 'X', metadataXml })
      expect(out.status).toBe(400)
      return out.body.error as string
    }
    expect(await bad('<nope/>')).toMatch(/no identity provider/)
    expect(await bad('not xml at all <<<')).toMatch(/well-formed|no identity provider/)
    expect(await bad(`<!DOCTYPE x [<!ENTITY y "z">]>${idpMetadata('e', IDP_SSO, [w.idp.cert])}`)).toMatch(/not SAML metadata/)
    expect(await bad(idpMetadata('e', IDP_SSO, []))).toMatch(/no signing certificate/)
    expect(await bad(idpMetadata('e', 'http://idp.acme.test/sso', [w.idp.cert]))).toMatch(/not https/)
    expect(await bad(idpMetadata('e', IDP_SSO, [w.idp.cert]).replace('WantAuthnRequestsSigned="false"', 'WantAuthnRequestsSigned="true"'))).toMatch(/signed sign-in requests/)
    expect(await bad(idpMetadata('e', IDP_SSO, ['AAAA']))).toMatch(/cannot be read/)
    const typed = await w.saveSaml({ name: 'X', idpEntityId: 'e', ssoUrl: IDP_SSO, certificates: ['not a certificate'] })
    expect(typed.status).toBe(400)
    // Only the policy given: the provider already saved stays as it is.
    expect((await w.saveSaml({ name: 'Acme SAML', roleAttribute: 'formrecRole', defaultRole: 'creator' })).status).toBe(200)
    const state = (await w.sso('')).body.domains[0].sso
    expect(state).toMatchObject({ issuer: IDP_ENTITY, certificates: 1 })
  })

  it('needs a verified domain, and a domain has one connection', async () => {
    await w.sso('/domains', 'POST', { domain: 'later.test' })
    const unverified = await w.sso('/domains/later.test/saml', 'PUT', { name: 'X', metadataXml: idpMetadata('e', IDP_SSO, [w.idp.cert]) })
    expect(unverified.status).toBe(409)
    const oidcSave = await w.sso('/domains/acme.test/sso', 'PUT', { kind: 'okta', name: 'Acme Okta', issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret })
    expect(oidcSave.status).toBe(200)
    const row = oidcSave.body.domains.find((d: { domain: string }) => d.domain === 'acme.test')
    expect(row.sso).toMatchObject({ protocol: 'oidc', kind: 'okta' })
    expect(row.redirectUri).toContain('/s-api/auth/oidc/')
    expect((await request(`${w.r.base}/s-api/auth/saml/${w.providerId}/login`)).status).toBe(404)
    const config = JSON.parse(await readFile(path.join(w.r.dataDir, 'sso', 'config.json'), 'utf8'))
    expect(config.domains.find((d: { domain: string }) => d.domain === 'acme.test').saml).toBeUndefined()
    const again = await w.saveSaml({ name: 'Acme SAML', metadataXml: idpMetadata(IDP_ENTITY, IDP_SSO, [w.idp.cert]), roleAttribute: 'formrecRole', defaultRole: 'creator' })
    expect(again.status).toBe(200)
    const after = JSON.parse(await readFile(path.join(w.r.dataDir, 'sso', 'config.json'), 'utf8'))
    expect(after.domains.find((d: { domain: string }) => d.domain === 'acme.test').sso).toBeUndefined()
    await w.sso('/domains/later.test', 'DELETE')
  })
})

describe('SP-initiated sign-in', () => {
  it('sends the browser to the identity provider with an AuthnRequest over the HTTP-Redirect binding', async () => {
    const begun = await w.begin('/')
    expect(begun.reply.headers.location!.startsWith(`${IDP_SSO}?`)).toBe(true)
    expect(begun.req).toMatchObject({ destination: IDP_SSO, acsUrl: w.sp.acsUrl, issuer: w.sp.entityId })
    expect(begun.req.id).toMatch(/^_/)
    expect(begun.req.relayState).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(begun.req.xml).toContain('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress')
    const setCookie = (begun.reply.headers['set-cookie'] ?? []).join(';')
    expect(setCookie).toMatch(/frs_saml=/)
    expect(setCookie).toMatch(/HttpOnly/)
    expect(setCookie).toMatch(/Secure/)
    expect(setCookie).toMatch(/SameSite=None/)
    expect(begun.cookie).toBe(`frs_saml=${begun.req.relayState}`)
  })

  it('looks up the connection for an address and says it is SAML', async () => {
    const hit = await request(`${w.r.base}/s-api/auth/sso?email=zed@acme.test&return=/`)
    expect(hit.body).toMatchObject({ sso: true, name: 'Acme SAML', kind: 'saml', enforced: false })
    expect(hit.body.start).toBe(`${w.r.base}/s-api/auth/saml/${w.providerId}/login?return=%2F`)
    expect((await request(`${w.r.base}/s-api/auth/sso?email=zed@elsewhere.test`)).body).toEqual({ sso: false })
  })

  it('provisions a person just in time with the role from the attribute, or the default, and starts a session', async () => {
    const admin = await w.signIn('dana@acme.test', { attributes: { formrecRole: 'admin', displayName: 'Dana Admin' } })
    expect(admin.status).toBe(303)
    expect(admin.headers.location).toBe('/')
    const sid = cookieOf(admin, 'frs_sess').split('=')[1]!
    expect(sid).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await w.relayPerson('dana@acme.test')).toMatchObject({ name: 'Dana Admin', role: 'admin', via: 'idp', active: true })
    const session = await findSession(w.r.dataDir, sid, new Date())
    expect(session).toMatchObject({ email: 'dana@acme.test', via: 'saml', provider: w.providerId })
    expect((await request(`${w.r.base}/s-api/auth/me`, 'GET', undefined, { Cookie: `frs_sess=${sid}` })).body.viewer).toMatchObject({ email: 'dana@acme.test', via: 'saml' })
    const plain = await w.signIn('eli@acme.test')
    expect(plain.status).toBe(303)
    expect(await w.relayPerson('eli@acme.test')).toMatchObject({ role: 'creator', via: 'idp' })
    const list = await w.signIn('fay@acme.test', { attributes: { formrecRole: ['viewer', 'creator'] } })
    expect(list.status).toBe(303)
    expect(await w.relayPerson('fay@acme.test')).toMatchObject({ role: 'creator' })
    const lastSignIn = (await w.sso('')).body.domains[0].sso.lastSignInAt
    expect(lastSignIn).toMatch(/^\d{4}-/)
  })

  it('returns to the page the person was opening, and never to an address the request chose', async () => {
    const page = await w.begin('/v/' + 'a'.repeat(22))
    const back = await w.post(buildResponseFor(page, 'gus@acme.test'), page)
    expect(back.status).toBe(303)
    expect(back.headers.location).toBe('/v/' + 'a'.repeat(22))
    const evil = await w.begin('https://evil.example/steal')
    const out = await w.post(buildResponseFor(evil, 'hal@acme.test'), evil)
    expect(out.headers.location).toBe('/')
  })

  it('takes the email address from a named attribute when the connection says so', async () => {
    const saved = await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert], emailAttribute: 'mail', roleAttribute: 'formrecRole', defaultRole: 'creator' })
    expect(saved.status).toBe(200)
    const begun = await w.begin()
    const xml = buildResponse(w.options(begun.req, 'opaque-id-123', { nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent', attributes: { mail: 'Ivy@Acme.test', displayName: 'Ivy' } }))
    const out = await w.post(xml, begun)
    expect(out.status).toBe(303)
    expect(await w.relayPerson('ivy@acme.test')).toMatchObject({ name: 'Ivy', via: 'idp' })
    const noAttr = await w.signIn('jo@acme.test', { nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent' })
    expect(noAttr.status).toBe(403)
    expect(noAttr.text).toMatch(/no single value for the email attribute mail/)
    const back = await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert], roleAttribute: 'formrecRole', defaultRole: 'creator' })
    expect(back.status).toBe(200)
  })

  const buildResponseFor = (begun: Awaited<ReturnType<SamlWorld['begin']>>, email: string): string => buildResponse(w.options(begun.req, email))

  it('follows a certificate rotation: both listed, then the old one removed', async () => {
    const second = await makeKey('Rotated IdP')
    const both = await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert, second.cert], roleAttribute: 'formrecRole', defaultRole: 'creator' })
    expect(both.body.domains[0].sso.certificates).toBe(2)
    expect((await w.signIn('kim@acme.test', { key: second })).status).toBe(303)
    expect((await w.signIn('lee@acme.test')).status).toBe(303)
    const onlySecond = await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [second.cert], roleAttribute: 'formrecRole', defaultRole: 'creator' })
    expect(onlySecond.body.domains[0].sso.certificates).toBe(1)
    const old = await w.signIn('mo@acme.test')
    expect(old.status).toBe(403)
    expect(old.text).toMatch(/not signed by one of the certificates/)
    expect(await w.relayPerson('mo@acme.test')).toBeUndefined()
    expect((await w.signIn('ned@acme.test', { key: second })).status).toBe(303)
    await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert], roleAttribute: 'formrecRole', defaultRole: 'creator' })
  })
})

describe('the person reaches the computer, like an OpenID Connect sign-in', () => {
  it('appears on the owner computer after the sync with the role the attribute named', async () => {
    expect(await w.localPerson('dana@acme.test')).toBeUndefined()
    await w.sync()
    expect(await w.localPerson('dana@acme.test')).toMatchObject({ role: 'admin', via: 'idp', active: true })
    expect(await w.localPerson('eli@acme.test')).toMatchObject({ role: 'creator', via: 'idp' })
    expect(await w.localPerson('fay@acme.test')).toMatchObject({ role: 'creator' })
  })

  it('keeps out an address at another domain and, without Domain Capture, a stranger; a deactivated person stays out', async () => {
    const other = await w.signIn('mallory@other.test')
    expect(other.status).toBe(403)
    expect(other.text).toMatch(/another email domain/)
    expect(await w.relayPerson('mallory@other.test')).toBeUndefined()
    await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert], roleAttribute: 'formrecRole', defaultRole: 'creator', capture: false })
    const stranger = await w.signIn('nobody@acme.test')
    expect(stranger.status).toBe(403)
    expect(stranger.text).toMatch(/not part of this workspace/)
    expect(await w.relayPerson('nobody@acme.test')).toBeUndefined()
    expect((await w.signIn('eli@acme.test')).status).toBe(303)
    await w.saveSaml({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert], roleAttribute: 'formrecRole', defaultRole: 'creator', capture: true })
    await w.t.owner(`/api/workspace/people/${(await w.localPerson('eli@acme.test'))!.id}`, 'PATCH', { active: false })
    await w.sync()
    expect((await w.relayPerson('eli@acme.test'))?.active).toBe(false)
    const gone = await w.signIn('eli@acme.test')
    expect(gone.status).toBe(403)
    expect(gone.text).toMatch(/deactivated/)
  })
})

describe('Enforce SSO with a SAML connection', () => {
  const body = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name: 'Acme SAML', idpEntityId: IDP_ENTITY, ssoUrl: IDP_SSO, certificates: [w.idp.cert], roleAttribute: 'formrecRole', defaultRole: 'creator', capture: true, ...extra })

  it('is refused until someone has signed in through the connection, then refuses the email link and ends the other sessions', async () => {
    // A new identity provider has no sign-in yet.
    const fresh = await makeKey('Fresh IdP')
    await w.saveSaml(body({ certificates: [fresh.cert], idpEntityId: 'https://idp3.acme.test/e' }))
    const early = await w.saveSaml(body({ certificates: [fresh.cert], idpEntityId: 'https://idp3.acme.test/e', enforce: true }))
    expect(early.status).toBe(409)
    expect(early.body.error).toMatch(/one successful sign-in/)
    const back = await w.saveSaml(body())
    expect(back.body.domains[0].sso.lastSignInAt).toBeUndefined()
    const emailSession = await createSession(w.r.dataDir, { email: 'bob@acme.test', name: 'Bob', via: 'email' }, new Date())
    const ssoSession = cookieOf(await w.signIn('dana@acme.test'), 'frs_sess').split('=')[1]!
    const on = await w.saveSaml(body({ enforce: true }))
    expect(on.status).toBe(200)
    expect(on.body.domains[0].sso.enforce).toBe(true)
    expect(await findSession(w.r.dataDir, emailSession, new Date())).toBeUndefined()
    expect(await findSession(w.r.dataDir, ssoSession, new Date())).toBeDefined()
    const link = await request(`${w.r.base}/s-api/auth/email`, 'POST', { email: 'ann@acme.test', return: '/' })
    expect(link.status).toBe(403)
    expect(link.body.error).toMatch(/single sign-on/i)
    expect(link.body.sso.start).toBe(`${w.r.base}/s-api/auth/saml/${w.providerId}/login?return=%2F`)
    expect(w.sent.some((m) => m.to.includes('ann@acme.test'))).toBe(false)
    expect((await request(`${w.r.base}/s-api/auth/email`, 'POST', { email: 'ann@elsewhere.test', return: '/' })).status).not.toBe(403)
    expect((await w.saveSaml(body({ enforce: false }))).status).toBe(200)
    expect((await request(`${w.r.base}/s-api/auth/email`, 'POST', { email: 'ann@acme.test', return: '/' })).status).not.toBe(403)
    expect((await w.saveSaml(body({ enforce: true }))).status).toBe(200)
  })

  it('is reported to the page, and turning it on again ends the sessions made another way in the meantime', async () => {
    expect((await request(`${w.r.base}/s-api/auth/sso?email=zed@acme.test`)).body).toMatchObject({ sso: true, kind: 'saml', enforced: true })
    // Saving again with it still on changes nothing for sessions; only the switch from off to on ends them.
    const sid = await createSession(w.r.dataDir, { email: 'cy@acme.test', name: 'Cy', via: 'email' }, new Date())
    expect((await w.saveSaml(body({ enforce: true, defaultRole: 'viewer' }))).status).toBe(200)
    expect(await findSession(w.r.dataDir, sid, new Date())).toBeDefined()
    expect((await w.saveSaml(body({ enforce: false }))).status).toBe(200)
    expect((await w.saveSaml(body({ enforce: true }))).status).toBe(200)
    expect(await findSession(w.r.dataDir, sid, new Date())).toBeUndefined()
  })

  it('removing the connection removes it, whichever kind', async () => {
    const gone = await w.sso('/domains/acme.test/saml', 'DELETE')
    expect(gone.status).toBe(200)
    expect(gone.body.domains[0].sso.configured).toBe(false)
    expect((await request(`${w.r.base}/s-api/auth/sso?email=zed@acme.test`)).body).toEqual({ sso: false })
    expect((await request(`${w.r.base}/s-api/auth/saml/${w.providerId}/login`)).status).toBe(404)
  })
})

/**
 * Independent audit of SAML sign-in from the provider and single logout (R4-42, 0.7.0). Attacks the builder's suites do not
 * run: two connections on one relay that trust the same identity provider key (an assertion or a logout meant for one is
 * posted at the other), RelayState in encoded and mixed forms, a cross-site POST anywhere but the two SAML doors, and a
 * signed LogoutResponse used to try to end a session. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { request } from './relay-kit.js'
import { b64, buildLogoutRequest, buildLogoutResponse, buildResponse, idpMetadata, newId, redirectLogout, signLogout } from './saml-idp.js'
import { IDP_ENTITY, IDP_ORIGIN, IDP_SLO, IDP_SSO, startSamlWorld, type SamlWorld } from './saml-world.js'

let w: SamlWorld
let other: { providerId: string; acsUrl: string; entityId: string; logoutUrl: string }

beforeAll(async () => {
  w = await startSamlWorld('acme.test', {}, { idpInitiated: true })
  const claim = await w.sso('/domains', 'POST', { domain: 'other.test' })
  w.txt.set(claim.body.challenge.dnsName, [[claim.body.challenge.dnsValue]])
  const verified = await w.sso('/domains/other.test/verify', 'POST', { method: 'dns' })
  expect(verified.body.verified).toBe(true)
  const saved = await w.sso('/domains/other.test/saml', 'PUT', { name: 'Other', metadataXml: idpMetadata(IDP_ENTITY, IDP_SSO, [w.idp.cert], '', IDP_SLO), defaultRole: 'creator', capture: true, idpInitiated: true })
  expect(saved.status).toBe(200)
  const row = (await w.sso('')).body.domains.find((d: { domain: string }) => d.domain === 'other.test')
  other = { providerId: /sso-[0-9a-f]{8}/.exec(row.saml.entityId)![0], acsUrl: row.saml.acsUrl, entityId: row.saml.entityId, logoutUrl: row.saml.logoutUrl }
}, 180_000)
afterAll(async () => {
  await w?.close()
})

const form = (fields: Record<string, string>): Buffer => Buffer.from(Object.entries(fields).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&'))
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN }

describe('two connections that trust the same identity provider key', () => {
  it('does not take an assertion meant for one connection at the other, in either direction, tile or not', async () => {
    const before = await w.sessionCount()
    // meant for acme, posted at other
    const forAcme = buildResponse(w.tileOptions('x1@other.test'))
    const a = await request(`${w.r.base}/s-api/auth/saml/${other.providerId}/acs`, 'POST', form({ SAMLResponse: b64(forAcme) }), FORM)
    expect(a.status).toBe(403)
    // meant for other, posted at acme
    const forOther = buildResponse({ ...w.tileOptions('x2@acme.test'), acsUrl: other.acsUrl, audience: other.entityId })
    const b = await w.tilePost(forOther)
    expect(b.status).toBe(403)
    // meant for other but with acme's destination, an address at acme
    const c = await w.tilePost(buildResponse({ ...w.tileOptions('x3@acme.test'), audience: other.entityId }))
    expect(c.status).toBe(403)
    expect(await w.sessionCount()).toBe(before)
  })

  it('takes the same assertion at its own connection once, and a person of the other domain is not let in there', async () => {
    const cookie = await w.tileSession('ok1@acme.test')
    expect(cookie).toMatch(/^frs_sess=/)
    const wrong = await w.tilePost(buildResponse(w.tileOptions('ok2@other.test')))
    expect(wrong.status).toBe(403)
  })

  it('does not let a LogoutRequest destined for one connection end the sessions of the other', async () => {
    await w.tileSession('lo1@acme.test', { sessionIndex: 'LO-1' })
    const before = (await w.sessions()).length
    const msg = buildLogoutRequest({ issuer: IDP_ENTITY, destination: other.logoutUrl, nameId: 'lo1@acme.test', sessionIndexes: ['LO-1'] })
    const out = await request(`${w.r.base}/s-api/auth/saml/${other.providerId}/slo?${redirectLogout(other.logoutUrl, 'request', msg.xml, w.idp, '').split('?').slice(1).join('?')}`)
    expect(out.status).toBe(303)
    expect((await w.sessions()).length).toBe(before)
    const wrongDest = buildLogoutRequest({ issuer: IDP_ENTITY, destination: other.logoutUrl, nameId: 'lo1@acme.test', sessionIndexes: ['LO-1'] })
    const atAcme = await w.sloGet(redirectLogout(other.logoutUrl, 'request', wrongDest.xml, w.idp, '').split('?').slice(1).join('?'))
    expect(atAcme.status).toBe(400)
    expect((await w.sessions()).length).toBe(before)
  })
})

describe('RelayState in encoded and mixed forms', () => {
  const bad = ['%2F%2Fevil.example', '/%5Cevil.example', '/%2Fevil.example', '/v/' + 'A'.repeat(22) + '\n', '/v/' + 'A'.repeat(22) + '?a=%0d%0aLocation:%20https://evil.example', '/v/' + 'A'.repeat(22) + '?next=https://evil.example', ' /v/' + 'A'.repeat(22), '/v/' + 'A'.repeat(22) + '#//evil.example', '/\t/evil.example', '/‮/evil.example', '/oauth/authorize?req=' + 'a'.repeat(22) + '\r\nX: y']
  it.each(bad)('ignores %j on a tile sign-in', async (relayState) => {
    const out = await w.tilePost(buildResponse(w.tileOptions(`enc.${Math.random().toString(16).slice(2, 9)}@acme.test`)), relayState)
    expect(out.status).toBe(303)
    const loc = String(out.headers.location)
    expect(loc.startsWith('/')).toBe(true)
    expect(loc.startsWith('//')).toBe(false)
    expect(loc).not.toMatch(/evil|\\|[\r\n]/)
  })

  it('sends a signed LogoutResponse only to a path on this server', async () => {
    for (const rs of ['https://evil.example', '//evil.example', '/\\evil.example', '%2F%2Fevil.example']) {
      const out = await w.sloGet(redirectLogout(w.sp.logoutUrl, 'response', buildLogoutResponse({ issuer: IDP_ENTITY, destination: w.sp.logoutUrl, inResponseTo: newId() }).xml, w.idp, rs).split('?').slice(1).join('?'))
      expect(String(out.headers.location ?? '/')).not.toMatch(/evil/)
    }
  })
})

describe('doors', () => {
  it('still refuses a cross-site POST to every other route, with the SAML doors the only exception', async () => {
    for (const p of ['/s-api/auth/signout', '/s-api/auth/saml/' + other.providerId + '/login', '/s-api/auth/saml/' + other.providerId + '/metadata', '/s-api/auth/saml/' + other.providerId + '/acs/x', '/s-api/auth/saml/' + other.providerId + '/slo/x']) {
      const out = await request(`${w.r.base}${p}`, 'POST', form({ SAMLResponse: 'x' }), FORM)
      expect(out.status).toBe(403)
    }
  })

  it('does not end a session when a signed LogoutResponse is posted with its cookie', async () => {
    const cookie = await w.tileSession('keep@acme.test', { sessionIndex: 'KEEP-1' })
    const before = (await w.sessions()).length
    const reply = buildLogoutResponse({ issuer: IDP_ENTITY, destination: w.sp.logoutUrl, inResponseTo: newId() })
    const out = await w.sloPost({ SAMLResponse: b64(signLogout(reply.xml, reply.id, w.idp)) }, cookie)
    expect(out.status).toBe(400)
    const unsigned = await w.sloPost({ SAMLResponse: b64(buildLogoutResponse({ issuer: IDP_ENTITY, destination: w.sp.logoutUrl }).xml) }, cookie)
    expect(unsigned.status).toBe(400)
    expect((await w.sessions()).length).toBe(before)
  })
})

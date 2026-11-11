/**
 * SAML single logout (R4-42) against a real relay and the test identity provider (saml-idp.ts), which signs and verifies
 * with xml-crypto and node:crypto, independent of node-saml. Signing out at FormRec ends the local session and gives a
 * signed LogoutRequest (HTTP-Redirect binding) that the test provider verifies against the certificate in the SP metadata,
 * and the provider's signed LogoutResponse to it is checked. A signed LogoutRequest from the provider, over either binding,
 * ends exactly the sessions it names (this NameID and these SessionIndex values on this connection) and is answered with a
 * signed LogoutResponse. An unsigned message, one signed by another key or changed after signing, one for another
 * address, from another issuer, stale, replayed, with markup in the NameID, with no SessionIndex or naming a session
 * this relay does not know changes nothing. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { X509Certificate } from 'node:crypto'
import { createSession } from '../src/features/share/auth-store.js'
import { request, type Reply } from './relay-kit.js'
import { b64, buildLogoutRequest, buildLogoutResponse, idpMetadata, makeKey, readSpLogout, redirectLogout, signLogout, verifyRedirectSignature, type IdpKey, type LogoutOptions } from './saml-idp.js'
import { IDP_ENTITY, IDP_SLO, IDP_SSO, startSamlWorld, type SamlWorld } from './saml-world.js'

let w: SamlWorld
let attacker: IdpKey
let spCertPem = ''

/** The relay answers on 127.0.0.1; the metadata addresses in the owner's view are its public origin, which is the same here. */
const metadataText = async (): Promise<string> => (await request(w.sp.metadataUrl.replace(/^https?:\/\/[^/]+/, w.r.base))).text
const certOf = (xml: string): X509Certificate => new X509Certificate(Buffer.from(/<ds:X509Certificate>([^<]+)</.exec(xml)![1]!, 'base64'))

beforeAll(async () => {
  w = await startSamlWorld('acme.test', {}, { idpInitiated: true })
  attacker = await makeKey('Attacker IdP')
  spCertPem = certOf(await metadataText()).toString()
}, 180_000)
afterAll(async () => {
  await w?.close()
})

const message = (over: Partial<LogoutOptions> = {}): LogoutOptions => ({ issuer: IDP_ENTITY, destination: w.sp.logoutUrl, ...over })
const queryOf = (url: string): string => url.split('?').slice(1).join('?')

/** A LogoutRequest over the Redirect binding (signed with `key`, or not at all), given to the relay. */
const viaRedirect = (over: Partial<LogoutOptions>, key: IdpKey | null = w.idp, relayState = ''): Promise<Reply> =>
  w.sloGet(queryOf(redirectLogout(w.sp.logoutUrl, 'request', buildLogoutRequest(message(over)).xml, key, relayState)))

/** The same over the POST binding (an enveloped signature). */
function viaPost(over: Partial<LogoutOptions>, key: IdpKey | null = w.idp, relayState = ''): Promise<Reply> {
  const { id, xml } = buildLogoutRequest(message(over))
  return w.sloPost({ SAMLRequest: b64(key ? signLogout(xml, id, key) : xml), ...(relayState ? { RelayState: relayState } : {}) })
}

/** Sessions the way a test reads them back: email and SessionIndex, in a stable order. */
async function sessionKeys(): Promise<string[]> {
  return (await w.sessions()).map((s) => `${s.email}|${s.sessionIndex ?? ''}`).sort()
}

/** A message that must change nothing: no session ends, no redirect back to the provider. */
async function changesNothing(send: () => Promise<Reply>, status = 400): Promise<Reply> {
  const before = await sessionKeys()
  const out = await send()
  expect(out.status).toBe(status)
  expect(out.headers.location).toBeUndefined()
  expect(await sessionKeys()).toEqual(before)
  return out
}

describe('the service provider metadata', () => {
  it('carries a SingleLogoutService for both bindings and the certificate that signs our logout messages, in schema order', async () => {
    const xml = await metadataText()
    expect(xml).toContain(`Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${w.sp.logoutUrl}"`)
    expect(xml).toContain(`Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${w.sp.logoutUrl}"`)
    expect(xml).toMatch(/<KeyDescriptor use="signing">/)
    expect(xml).toContain('AuthnRequestsSigned="false"')
    const order = [/<KeyDescriptor/, /<SingleLogoutService[^>]*HTTP-Redirect/, /<SingleLogoutService[^>]*HTTP-POST/, /<NameIDFormat/, /<AssertionConsumerService/].map((re) => xml.search(re))
    expect(order.every((n) => n > 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(xml).not.toMatch(/PRIVATE KEY/)
    expect(spCertPem).toMatch(/BEGIN CERTIFICATE/)
  })

  it('keeps the same certificate every time and never shows the private key to the owner', async () => {
    expect(certOf(await metadataText()).fingerprint256).toBe(new X509Certificate(spCertPem).fingerprint256)
    expect(JSON.stringify((await w.sso('')).body)).not.toMatch(/PRIVATE KEY/)
  })
})

describe('signing out at FormRec', () => {
  it('ends the local session first and gives a LogoutRequest the provider can verify, with the NameID and SessionIndex of the sign-in', async () => {
    const cookie = await w.tileSession('out.one@acme.test', { sessionIndex: 'SESSION-OUT-1' })
    expect((await request(`${w.r.base}/s-api/auth/me`, 'GET', undefined, { Cookie: cookie })).body.viewer.email).toBe('out.one@acme.test')
    const out = await request(`${w.r.base}/s-api/auth/signout`, 'POST', {}, { Cookie: cookie })
    expect(out.status).toBe(200)
    expect(out.headers['set-cookie']?.join(';')).toMatch(/frs_sess=;/)
    expect((await request(`${w.r.base}/s-api/auth/me`, 'GET', undefined, { Cookie: cookie })).body.viewer).toBeNull()
    expect(await sessionKeys()).not.toContain('out.one@acme.test|SESSION-OUT-1')
    const url = out.body.logout as string
    expect(url.startsWith(`${IDP_SLO}?`)).toBe(true)
    expect(readSpLogout(url)).toMatchObject({ kind: 'request', destination: IDP_SLO, issuer: w.sp.entityId, nameId: 'out.one@acme.test', sessionIndex: 'SESSION-OUT-1' })
    expect(verifyRedirectSignature(url, spCertPem)).toBe(true)
    expect(verifyRedirectSignature(url, (await makeKey('Other')).certPem)).toBe(false)
  })

  it('takes the provider\'s signed LogoutResponse once, and not an unsigned, wrong-key, unanswered, misaddressed or replayed one', async () => {
    const cookie = await w.tileSession('out.two@acme.test', { sessionIndex: 'SESSION-OUT-2' })
    const sent = readSpLogout((await request(`${w.r.base}/s-api/auth/signout`, 'POST', {}, { Cookie: cookie })).body.logout)
    const answer = (key: IdpKey | null, over: Partial<LogoutOptions> = {}): string => queryOf(redirectLogout(w.sp.logoutUrl, 'response', buildLogoutResponse(message({ inResponseTo: sent.id, ...over })).xml, key))
    await changesNothing(() => w.sloGet(answer(null)))
    await changesNothing(() => w.sloGet(answer(attacker)))
    await changesNothing(() => w.sloGet(queryOf(redirectLogout(w.sp.logoutUrl, 'response', buildLogoutResponse(message({ inResponseTo: '_neverasked0123456789' })).xml, w.idp))))
    const good = await w.sloGet(answer(w.idp))
    expect(good.status).toBe(303)
    expect(good.headers.location).toBe('/')
    await changesNothing(() => w.sloGet(answer(w.idp)))
  })

  it('refuses a signed LogoutResponse for another address or reporting a failure, each retiring the request it answers', async () => {
    for (const over of [{ destination: 'https://evil.example/slo' }, { success: false }]) {
      const cookie = await w.tileSession(`out.bad${over.success === false ? 'f' : 'd'}@acme.test`, { sessionIndex: 'SESSION-OUT-B' })
      const sent = readSpLogout((await request(`${w.r.base}/s-api/auth/signout`, 'POST', {}, { Cookie: cookie })).body.logout)
      await changesNothing(() => w.sloGet(queryOf(redirectLogout(w.sp.logoutUrl, 'response', buildLogoutResponse(message({ inResponseTo: sent.id, ...over })).xml, w.idp))))
    }
  })

  it('takes the provider\'s LogoutResponse over the POST binding too, only when signed', async () => {
    const cookie = await w.tileSession('out.post@acme.test', { sessionIndex: 'SESSION-OUT-P' })
    const sent = readSpLogout((await request(`${w.r.base}/s-api/auth/signout`, 'POST', {}, { Cookie: cookie })).body.logout)
    const { id, xml } = buildLogoutResponse(message({ inResponseTo: sent.id }))
    await changesNothing(() => w.sloPost({ SAMLResponse: b64(xml) }))
    expect((await w.sloPost({ SAMLResponse: b64(signLogout(xml, id, w.idp)) })).status).toBe(303)
    await changesNothing(() => w.sloPost({ SAMLResponse: b64(signLogout(xml, id, w.idp)) }))
  })

  it('has nothing to send when there is no session, and answers ok', async () => {
    expect((await request(`${w.r.base}/s-api/auth/signout`, 'POST', {})).body).toEqual({ ok: true })
  })
})

describe('a signed LogoutRequest from the identity provider', () => {
  it('ends exactly the sessions of that NameID and SessionIndex over the Redirect binding, and answers with a signed LogoutResponse', async () => {
    await w.tileSession('ann@acme.test', { sessionIndex: 'ANN-1' })
    await w.tileSession('ann@acme.test', { sessionIndex: 'ANN-2' })
    await w.tileSession('ben@acme.test', { sessionIndex: 'BEN-1' })
    const asked = buildLogoutRequest(message({ nameId: 'ann@acme.test', sessionIndexes: ['ANN-1'] }))
    const out = await w.sloGet(queryOf(redirectLogout(w.sp.logoutUrl, 'request', asked.xml, w.idp, 'rs-ann-1')))
    expect(out.status).toBe(303)
    expect(out.headers['set-cookie']?.join(';')).toMatch(/frs_sess=;/)
    const back = out.headers.location!
    expect(back.startsWith(`${IDP_SLO}?`)).toBe(true)
    expect(verifyRedirectSignature(back, spCertPem)).toBe(true)
    expect(readSpLogout(back)).toMatchObject({ kind: 'response', inResponseTo: asked.id, destination: IDP_SLO, issuer: w.sp.entityId, relayState: 'rs-ann-1', status: 'urn:oasis:names:tc:SAML:2.0:status:Success' })
    const left = await sessionKeys()
    expect(left).not.toContain('ann@acme.test|ANN-1')
    expect(left).toContain('ann@acme.test|ANN-2')
    expect(left).toContain('ben@acme.test|BEN-1')
  })

  it('does the same over the POST binding, and ends every session of a request that names several', async () => {
    for (const n of [1, 2, 3]) await w.tileSession('cat@acme.test', { sessionIndex: `CAT-${n}` })
    expect((await viaRedirect({ nameId: 'cat@acme.test', sessionIndexes: ['CAT-1', 'CAT-3'] })).status).toBe(303)
    expect((await sessionKeys()).filter((k) => k.startsWith('cat@'))).toEqual(['cat@acme.test|CAT-2'])
    const post = await viaPost({ nameId: 'cat@acme.test', sessionIndexes: ['CAT-2'] }, w.idp, 'rs-cat')
    expect(post.status).toBe(303)
    expect(readSpLogout(post.headers.location!)).toMatchObject({ kind: 'response', relayState: 'rs-cat', status: 'urn:oasis:names:tc:SAML:2.0:status:Success' })
    expect((await sessionKeys()).filter((k) => k.startsWith('cat@'))).toEqual([])
    expect(await sessionKeys()).toContain('ben@acme.test|BEN-1')
  })

  it('answers UnknownPrincipal, signed, for a session it does not know, and ends nothing', async () => {
    await w.tileSession('dan@acme.test', { sessionIndex: 'DAN-1' })
    const before = await sessionKeys()
    for (const over of [{ nameId: 'nobody@acme.test', sessionIndexes: ['NOPE-1'] }, { nameId: 'dan@acme.test', sessionIndexes: ['NOPE-2'] }, { nameId: 'ben@acme.test', sessionIndexes: ['DAN-1'] }, { nameId: 'DAN@acme.test', sessionIndexes: ['DAN-1'] }]) {
      const out = await viaRedirect(over)
      expect(out.status).toBe(303)
      expect(verifyRedirectSignature(out.headers.location!, spCertPem)).toBe(true)
      expect(readSpLogout(out.headers.location!).xml).toContain('UnknownPrincipal')
      expect(await sessionKeys()).toEqual(before)
    }
  })

  it('does not end the sessions made another way for the same address', async () => {
    await createSession(w.r.dataDir, { email: 'eve@acme.test', name: 'Eve', via: 'email' }, new Date())
    await w.tileSession('eve@acme.test', { sessionIndex: 'EVE-1' })
    await viaRedirect({ nameId: 'eve@acme.test', sessionIndexes: ['EVE-1'] })
    expect((await w.sessions()).filter((s) => s.email === 'eve@acme.test').map((s) => s.via)).toEqual(['email'])
  })
})

describe('logout messages that change nothing', () => {
  const fay = { nameId: 'fay@acme.test', sessionIndexes: ['FAY-1'] }
  const seedFay = async (): Promise<void> => {
    if (!(await sessionKeys()).includes('fay@acme.test|FAY-1')) await w.tileSession('fay@acme.test', { sessionIndex: 'FAY-1' })
  }
  beforeAll(seedFay)

  it('refuses a message that is not signed, on either binding', async () => {
    await changesNothing(() => viaRedirect(fay, null))
    await changesNothing(() => viaPost(fay, null))
  })

  it('refuses a message signed by another key, on either binding', async () => {
    await changesNothing(() => viaRedirect(fay, attacker))
    await changesNothing(() => viaPost(fay, attacker))
  })

  it('refuses a signed value changed afterwards, on either binding', async () => {
    const url = redirectLogout(w.sp.logoutUrl, 'request', buildLogoutRequest(message(fay)).xml, w.idp, 'one')
    await changesNothing(() => w.sloGet(queryOf(url).replace('RelayState=one', 'RelayState=two')))
    const { id, xml } = buildLogoutRequest(message({ nameId: 'nobody@acme.test', sessionIndexes: ['FAY-1'] }))
    await changesNothing(() => w.sloPost({ SAMLRequest: b64(signLogout(xml, id, w.idp).replace('nobody@acme.test', 'fay@acme.test')) }))
  })

  it('refuses another destination and none', async () => {
    await changesNothing(() => viaRedirect({ ...fay, destination: 'https://evil.example/s-api/auth/saml/sso-00000000/slo' }))
    await changesNothing(() => viaPost({ ...fay, destination: 'https://evil.example/slo' }))
    await changesNothing(() => viaRedirect({ ...fay, destination: null }))
    await changesNothing(() => viaPost({ ...fay, destination: null }))
  })

  it('refuses another issuer, even signed by the right key', async () => {
    await changesNothing(() => viaRedirect({ ...fay, issuer: 'https://evil.example/idp' }))
    await changesNothing(() => viaPost({ ...fay, issuer: 'https://evil.example/idp' }))
  })

  it('refuses a stale message, one from the future and one past its NotOnOrAfter', async () => {
    await changesNothing(() => viaRedirect({ ...fay, issueInstant: -600 }))
    await changesNothing(() => viaPost({ ...fay, issueInstant: -600 }))
    await changesNothing(() => viaRedirect({ ...fay, issueInstant: 600 }))
    await changesNothing(() => viaPost({ ...fay, notOnOrAfter: -300 }))
  })

  it('refuses a comment or markup in the NameID, an empty NameID and no SessionIndex', async () => {
    await changesNothing(() => viaRedirect({ ...fay, nameId: undefined, nameIdInner: 'fay@acme.test<!---->.evil.test' }))
    await changesNothing(() => viaPost({ ...fay, nameId: undefined, nameIdInner: 'fay@acme.test<x:y xmlns:x="urn:x">.evil</x:y>' }))
    await changesNothing(() => viaRedirect({ ...fay, nameId: '' }))
    await changesNothing(() => viaRedirect({ nameId: 'fay@acme.test', sessionIndexes: [] }))
    await changesNothing(() => viaPost({ nameId: 'fay@acme.test', sessionIndexes: [] }))
  })

  it('refuses a replayed request over the Redirect binding: it works once, and the same bytes later end nothing', async () => {
    await seedFay()
    const url = redirectLogout(w.sp.logoutUrl, 'request', buildLogoutRequest(message({ ...fay, id: '_replayed-logout-0001' })).xml, w.idp)
    expect((await w.sloGet(queryOf(url))).status).toBe(303)
    expect(await sessionKeys()).not.toContain('fay@acme.test|FAY-1')
    await seedFay()
    const again = await changesNothing(() => w.sloGet(queryOf(url)))
    expect(again.text).toMatch(/already received/)
  })

  it('refuses a replayed request over the POST binding the same way', async () => {
    await seedFay()
    const { id, xml } = buildLogoutRequest(message({ ...fay, id: '_replayed-logout-0002' }))
    const form = { SAMLRequest: b64(signLogout(xml, id, w.idp)) }
    expect((await w.sloPost(form)).status).toBe(303)
    expect(await sessionKeys()).not.toContain('fay@acme.test|FAY-1')
    await seedFay()
    const again = await changesNothing(() => w.sloPost(form))
    expect(again.text).toMatch(/already received/)
  })

  it('refuses junk: no message, a document type declaration, an oversized message, the wrong kind, a JSON body, an unknown connection', async () => {
    await seedFay()
    await changesNothing(() => w.sloGet(''))
    await changesNothing(() => w.sloGet('SAMLRequest=not-base64!&Signature=x&SigAlg=y'))
    await changesNothing(() => w.sloPost({ SAMLRequest: b64(`<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x "y">]>${buildLogoutRequest(message(fay)).xml}`) }))
    await changesNothing(() => w.sloPost({ SAMLRequest: 'A'.repeat(300 * 1024) }))
    await changesNothing(() => w.sloPost({ SAMLRequest: b64('<html/>') }))
    await changesNothing(() => request(`${w.r.base}/s-api/auth/saml/${w.providerId}/slo`, 'POST', { SAMLRequest: 'x' }, { Origin: 'https://idp.acme.test' }))
    await changesNothing(() => w.sloGet(queryOf(redirectLogout(w.sp.logoutUrl, 'response', buildLogoutResponse(message({ inResponseTo: '_x' })).xml, w.idp))))
    expect((await request(`${w.r.base}/s-api/auth/saml/sso-ffffffff/slo`)).status).toBe(404)
  })

  it('lets a cross-site POST through at the logout endpoint and the Assertion Consumer Service only', async () => {
    for (const target of ['/s-api/auth/signout', `/s-api/auth/saml/${w.providerId}/login`, `/s-api/auth/saml/${w.providerId}/metadata`]) {
      const out = await request(`${w.r.base}${target}`, 'POST', { x: 1 }, { Origin: 'https://idp.acme.test' })
      expect(out.status).toBe(403)
    }
  })
})

describe('a provider without a single logout address', () => {
  it('still ends the local session, and sends the person nowhere', async () => {
    const saved = await w.saveSaml({ name: 'Acme SAML', metadataXml: idpMetadata(IDP_ENTITY, IDP_SSO, [w.idp.cert]), roleAttribute: 'formrecRole', defaultRole: 'creator', capture: true, idpInitiated: true })
    expect(saved.status).toBe(200)
    const cookie = await w.tileSession('gus@acme.test', { sessionIndex: 'GUS-1' })
    const out = await request(`${w.r.base}/s-api/auth/signout`, 'POST', {}, { Cookie: cookie })
    expect(out.body).toEqual({ ok: true })
    expect(await sessionKeys()).not.toContain('gus@acme.test|GUS-1')
    // A request from it is still honoured, with no address to answer to.
    await w.tileSession('gus@acme.test', { sessionIndex: 'GUS-2' })
    const ended = await viaRedirect({ nameId: 'gus@acme.test', sessionIndexes: ['GUS-2'] })
    expect(ended.status).toBe(200)
    expect(ended.text).toMatch(/signed out/)
    expect(await sessionKeys()).not.toContain('gus@acme.test|GUS-2')
  })
})

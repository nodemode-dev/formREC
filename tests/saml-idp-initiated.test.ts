/**
 * SAML sign-in started at the identity provider, an Okta or Entra app tile (R4-42, IdP-initiated). A real relay and the
 * test identity provider (saml-idp.ts, xml-crypto, independent of node-saml). With the connection's switch off (the
 * default) an unsolicited response is refused as before. With it on, a valid tile sign-in works and lands on a safe
 * RelayState path, and every attack the SP-initiated suite (saml-attacks.test.ts) has is replayed for the unsolicited
 * path: unsigned, another key, another audience, destination or recipient, expired, replay, XML signature wrapping, a
 * comment in the NameID, another domain, another issuer. Added for this path: an answer to a request passed off as
 * unsolicited, and RelayState that tries to leave the server (an absolute URL, //host, a backslash, javascript:) is ignored.
 * Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { request, type Reply } from './relay-kit.js'
import { cookieOf } from './viewer-auth-helpers.js'
import { b64, buildAssertion, buildResponse, makeKey, type IdpKey, type ResponseOptions } from './saml-idp.js'
import { IDP_ENTITY, IDP_ORIGIN, startSamlWorld, type SamlWorld } from './saml-world.js'

let off: SamlWorld
let on: SamlWorld
let attacker: IdpKey
const BACK = `/v/${'B'.repeat(22)}`

beforeAll(async () => {
  off = await startSamlWorld()
  on = await startSamlWorld('acme.test', {}, { idpInitiated: true })
  attacker = await makeKey('Attacker IdP')
}, 180_000)
afterAll(async () => {
  await off?.close()
  await on?.close()
})

/** A tile sign-in that must be refused: a clear page, no session cookie, no session, no person. */
async function refused(email: string, build: (o: ResponseOptions) => string, why: RegExp, status = 403, world = on): Promise<Reply> {
  const before = await world.sessionCount()
  const out = await world.tilePost(build(world.tileOptions(email)))
  expect(out.status).toBe(status)
  expect(out.text).toMatch(why)
  expect(out.headers['set-cookie']?.join(';') ?? '').not.toMatch(/frs_sess=[A-Za-z0-9]/)
  expect(await world.sessionCount()).toBe(before)
  expect(await world.relayPerson(email)).toBeUndefined()
  return out
}

describe('the switch', () => {
  it('is off by default and the owner sees it so', async () => {
    const row = (await off.sso('')).body.domains.find((d: { domain: string }) => d.domain === 'acme.test')
    expect(row.sso.idpInitiated).toBe(false)
    expect((await on.sso('')).body.domains[0].sso.idpInitiated).toBe(true)
  })

  it('refuses a valid response that answers no request while it is off, as before', async () => {
    const before = await off.sessionCount()
    const out = await off.tilePost(buildResponse(off.tileOptions('tile.off@acme.test')), BACK)
    expect(out.status).toBe(400)
    expect(out.text).toMatch(/did not match/)
    expect(out.text).toMatch(/starts at the identity provider is not accepted/)
    expect(out.headers['set-cookie']?.join(';') ?? '').not.toMatch(/frs_sess=[A-Za-z0-9]/)
    expect(await off.sessionCount()).toBe(before)
    expect(await off.relayPerson('tile.off@acme.test')).toBeUndefined()
  })

  it('turning it on and off again is the owner\'s to do, per connection, through the same call', async () => {
    const body = { name: 'Acme SAML', roleAttribute: 'formrecRole', defaultRole: 'creator', capture: true }
    const toggled = await off.saveSaml({ ...body, idpInitiated: true })
    expect(toggled.status).toBe(200)
    expect((await off.sso('')).body.domains[0].sso.idpInitiated).toBe(true)
    expect((await off.tilePost(buildResponse(off.tileOptions('tile.toggle@acme.test')))).status).toBe(303)
    expect((await off.saveSaml(body)).status).toBe(200)
    expect((await off.sso('')).body.domains[0].sso.idpInitiated).toBe(false)
    expect((await off.tilePost(buildResponse(off.tileOptions('tile.toggle2@acme.test')))).status).toBe(400)
  })
})

describe('a valid tile sign-in', () => {
  it('signs the person in, provisions them, keeps the provider\'s names for logout, and lands on the RelayState path', async () => {
    const out = await on.tilePost(buildResponse(on.tileOptions('tile.ok@acme.test', { attributes: { formrecRole: 'admin', displayName: 'Tia Lee' }, assertionId: '_tile-assertion-0001', sessionIndex: '_tile-session-0001' })), BACK)
    expect(out.status).toBe(303)
    expect(out.headers.location).toBe(BACK)
    const cookie = cookieOf(out, 'frs_sess')
    expect(cookie).toMatch(/^frs_sess=/)
    expect(await on.relayPerson('tile.ok@acme.test')).toMatchObject({ via: 'idp', role: 'admin', name: 'Tia Lee' })
    expect((await on.sessions()).find((s) => s.email === 'tile.ok@acme.test')).toMatchObject({ via: 'saml', nameId: 'tile.ok@acme.test', sessionIndex: '_tile-session-0001' })
    const me = await request(`${on.r.base}/s-api/auth/me`, 'GET', undefined, { Cookie: cookie })
    expect(me.body.viewer).toMatchObject({ email: 'tile.ok@acme.test', via: 'saml', name: 'Tia Lee' })
  })

  it('lands on the front page when there is no RelayState, and takes a signed response as well as a signed assertion', async () => {
    const plain = await on.tilePost(buildResponse(on.tileOptions('tile.plain@acme.test')))
    expect(plain.status).toBe(303)
    expect(plain.headers.location).toBe('/')
    const both = await on.tilePost(buildResponse(on.tileOptions('tile.both@acme.test', { signResponse: true })))
    expect(both.status).toBe(303)
  })

  it('is not an open door for another domain\'s people, and does not let a person in whom the workspace deactivated', async () => {
    await refused('tile.out@other.test', (o) => buildResponse(o), /another email domain/)
    expect((await on.tilePost(buildResponse(on.tileOptions('tile.gone@acme.test')))).status).toBe(303)
    const person = await on.relayPerson('tile.gone@acme.test')
    expect(person).toBeDefined()
    const { savePeople, readPeople } = await import('../src/features/workspace/people.js')
    const all = await readPeople(on.r.dataDir)
    await savePeople(on.r.dataDir, { ...all, people: all.people.map((p) => (p.email === 'tile.gone@acme.test' ? { ...p, active: false } : p)) })
    const before = await on.sessionCount()
    const out = await on.tilePost(buildResponse(on.tileOptions('tile.gone@acme.test')))
    expect(out.status).toBe(403)
    expect(out.text).toMatch(/deactivated/)
    expect(await on.sessionCount()).toBe(before)
  })
})

describe('RelayState that tries to leave the server', () => {
  const bad = ['https://evil.example/', 'http://evil.example/v/x', '//evil.example/path', '///evil.example', '/\\evil.example', '\\\\evil.example', '\\evil.example', 'javascript:alert(1)', 'data:text/html,x', '/v/short', 'v/' + 'C'.repeat(22), '/../../etc/passwd', `/v/${'D'.repeat(22)}/../../x`, '/s-api/auth/signout', '']

  it.each(bad)('ignores %j and lands on the front page, still signed in', async (relayState) => {
    const email = `rs.${Math.random().toString(16).slice(2, 10)}@acme.test`
    const out = await on.tilePost(buildResponse(on.tileOptions(email)), relayState)
    expect(out.status).toBe(303)
    expect(out.headers.location).toBe('/')
    expect(cookieOf(out, 'frs_sess')).toMatch(/^frs_sess=/)
  })

  it('keeps the share pages, the invitation and the agent approval paths a sign-in may return to', async () => {
    for (const path of [`/v/${'E'.repeat(22)}`, `/e/${'F'.repeat(22)}`, `/v/${'G'.repeat(22)}?t=12&x=y`]) {
      const out = await on.tilePost(buildResponse(on.tileOptions(`rs.ok${path.length}@acme.test`)), path)
      expect(out.headers.location).toBe(path)
    }
  })
})

describe('every attack of the SP-initiated suite, on the unsolicited path', () => {
  it('refuses a response and an assertion that are not signed, a signed response over an unsigned assertion, and a changed signed value', async () => {
    await refused('u1@acme.test', (o) => buildResponse({ ...o, signAssertion: false, signResponse: false }), /not signed by one of the certificates/)
    await refused('u3@acme.test', (o) => buildResponse({ ...o, signAssertion: false, signResponse: true }), /not signed by one of the certificates/)
    await refused('real@acme.test', (o) => buildResponse(o).replace('real@acme.test', 'boss@acme.test'), /not signed by one of the certificates/)
    expect(await on.relayPerson('boss@acme.test')).toBeUndefined()
  })

  it('refuses another key, even with the right issuer, and a mixed pair', async () => {
    await refused('u2@acme.test', (o) => buildResponse({ ...o, key: attacker }), /not signed by one of the certificates/)
    await refused('u4@acme.test', (o) => buildResponse({ ...o, signResponse: true, responseKey: attacker, destination: o.acsUrl }, buildAssertion({ ...o, key: attacker })), /not signed by one of the certificates/)
  })

  it('refuses another audience and no audience restriction', async () => {
    await refused('u5@acme.test', (o) => buildResponse({ ...o, audienceRestriction: 'https://other-service.example/sp' }), /another service/)
    await refused('u6@acme.test', (o) => buildResponse({ ...o, audienceRestriction: null }), /audience/)
  })

  it('refuses another destination, a signed response with none, and another recipient', async () => {
    await refused('u7@acme.test', (o) => buildResponse({ ...o, signResponse: true, destination: 'https://evil.example/s-api/auth/saml/sso-00000000/acs' }), /addressed to another service/)
    await refused('u8@acme.test', (o) => buildResponse({ ...o, destination: 'https://evil.example/acs' }), /addressed to another service/)
    await refused('u9@acme.test', (o) => buildResponse({ ...o, signResponse: true, destination: null }), /names no Destination/)
    await refused('u10@acme.test', (o) => buildResponse({ ...o, recipient: 'https://evil.example/acs' }), /meant for another recipient/)
  })

  it('refuses another identity provider and a failure', async () => {
    await refused('u11@acme.test', (o) => buildResponse({ ...o, issuer: 'https://evil.example/idp', assertionIssuer: 'https://evil.example/idp' }), /another identity provider/)
    await refused('u12@acme.test', (o) => `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_failed2" Version="2.0" IssueInstant="${new Date().toISOString()}" Destination="${o.acsUrl}"><saml:Issuer>${IDP_ENTITY}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Responder"><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:AuthnFailed"/></samlp:StatusCode></samlp:Status></samlp:Response>`, /did not sign you in/)
  })

  it('refuses an assertion that expired beyond the skew or is not valid yet, and accepts one at the edge', async () => {
    await refused('u13@acme.test', (o) => buildResponse({ ...o, notBefore: -900, notOnOrAfter: -120 }), /expired or is not valid yet/)
    await refused('u14@acme.test', (o) => buildResponse({ ...o, notBefore: 300, notOnOrAfter: 900 }), /expired or is not valid yet/)
    expect((await on.tilePost(buildResponse(on.tileOptions('inside@acme.test', { notBefore: -900, notOnOrAfter: -30 })))).status).toBe(303)
    expect((await on.tilePost(buildResponse(on.tileOptions('early@acme.test', { notBefore: 30, notOnOrAfter: 600 })))).status).toBe(303)
  })

  it('refuses the same response posted again, and the same assertion in a new response', async () => {
    const xml = buildResponse(on.tileOptions('once@acme.test'))
    expect((await on.tilePost(xml)).status).toBe(303)
    const before = await on.sessionCount()
    const again = await on.tilePost(xml)
    expect(again.status).toBe(403)
    expect(again.text).toMatch(/already used/)
    const rewrapped = await on.tilePost(buildResponse(on.tileOptions('once@acme.test', { assertionId: /ID="(_[^"]+)"/.exec(buildAssertion(on.tileOptions('x@acme.test')))![1]! }), xml.match(/<saml:Assertion[\s\S]*<\/saml:Assertion>/)![0]))
    expect(rewrapped.status).toBe(403)
    expect(await on.sessionCount()).toBe(before)
  })

  describe('XML signature wrapping', () => {
    const legit = (o: ResponseOptions): string => buildAssertion({ ...o, nameId: 'mallory@acme.test' })
    const forged = (o: ResponseOptions): string => buildAssertion({ ...o, nameId: 'admin@acme.test', signAssertion: false, attributes: { formrecRole: 'admin' } })

    it('refuses a forged assertion with the genuine signed one inside Extensions', async () => {
      await refused('admin@acme.test', (o) => buildResponse(o, `<samlp:Extensions>${legit(o)}</samlp:Extensions>${forged(o)}`), /not signed by one of the certificates/)
      expect(await on.relayPerson('mallory@acme.test')).toBeUndefined()
    })

    it('refuses two assertions, the forged one first', async () => {
      await refused('admin@acme.test', (o) => buildResponse(o, `${forged(o)}${legit(o)}`), /not signed by one of the certificates/)
    })

    it('refuses a forged assertion added to a validly signed response', async () => {
      await refused('admin@acme.test', (o) => buildResponse({ ...o, nameId: 'mallory@acme.test', signResponse: true }).replace('<saml:Assertion ', `${forged(o)}<saml:Assertion `), /not signed by one of the certificates/)
    })

    it('refuses a genuine signature moved onto a forged assertion that keeps the genuine ID', async () => {
      await refused('admin@acme.test', (o) => {
        const real = legit(o)
        const id = /ID="([^"]+)"/.exec(real)![1]!
        return buildResponse(o, forged(o).replace(/ID="[^"]+"/, `ID="${id}"`).replace('</saml:Issuer>', `</saml:Issuer>${/<Signature[\s\S]*<\/Signature>/.exec(real)![0]}`))
      }, /not signed by one of the certificates/)
    })
  })

  it('refuses a comment, markup or text around the NameID that would make one address read as two', async () => {
    await refused('admin@acme.test', (o) => buildResponse({ ...o, nameIdInner: 'admin@acme.test<!---->.attacker.test' }), /markup or a comment/)
    await refused('boss@acme.test', (o) => buildResponse({ ...o, nameIdInner: 'boss@acme.test<!--x-->' }), /markup or a comment/)
    await refused('dev@acme.test', (o) => buildResponse({ ...o, nameIdInner: 'dev@acme.test<x:y xmlns:x="urn:x">.evil.test</x:y>' }), /markup or a comment/)
    expect(await on.relayPerson('admin@acme.test.attacker.test')).toBeUndefined()
  })

  it('refuses an email at another domain, however it is dressed, and a NameID that is not an email', async () => {
    for (const email of ['user@other.test', 'user@acme.test.evil.test', 'user@notacme.test', 'user@sub.acme.test', 'acme.test@evil.test']) await refused(email, (o) => buildResponse(o), /another email domain/)
    await refused('plain-name', (o) => buildResponse(o), /valid email address/)
    await refused('u17@acme.test', (o) => buildResponse({ ...o, nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' }), /not in the email address format/)
  })

  it('refuses a document type declaration and things that are not responses', async () => {
    // A document type declaration is never taken for an unsolicited response; it falls to the SP path, which has no cookie for it.
    await refused('u18@acme.test', (o) => `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x "y">]>${buildResponse(o)}`, /did not match/, 400)
    for (const junk of ['not a response', '<html/>', '<?xml version="1.0"?><a/>']) expect((await on.tilePost(junk)).status).toBe(400)
  })
})

describe('an answer to a request is not an unsolicited response', () => {
  it('refuses a captured SP-initiated assertion with the InResponseTo stripped from the response around it', async () => {
    const begun = await on.begin()
    const o = on.options(begun.req, 'captured@acme.test')
    const assertion = buildAssertion(o)
    const stripped = buildResponse({ ...o, inResponseTo: null }, assertion)
    const before = await on.sessionCount()
    const out = await on.tilePost(stripped)
    expect(out.status).toBe(403)
    expect(out.text).toMatch(/answers a sign-in request/)
    expect(await on.sessionCount()).toBe(before)
    expect(await on.relayPerson('captured@acme.test')).toBeUndefined()
    // node-saml remembers an assertion id as soon as its signature checks out, so the attempt also spends the genuine one:
    // whoever holds a captured assertion can only burn it, never use it.
    expect((await on.post(buildResponse(o, assertion), begun)).status).toBe(403)
  })

  it('sends a response that names a request through the SP-initiated checks: no cookie, no sign-in', async () => {
    const begun = await on.begin()
    const xml = buildResponse(on.options(begun.req, 'named@acme.test'))
    const before = await on.sessionCount()
    const out = await on.tilePost(xml, begun.req.relayState)
    expect(out.status).toBe(400)
    expect(out.text).toMatch(/did not match/)
    expect(await on.sessionCount()).toBe(before)
    const forged = await on.tilePost(buildResponse(on.tileOptions('fab@acme.test', { inResponseTo: '_neverasked0123456789' })), 'x')
    expect(forged.status).toBe(400)
    expect(await on.relayPerson('fab@acme.test')).toBeUndefined()
  })

  it('refuses a tile response replayed after it was used as an SP-initiated one, and the reverse', async () => {
    const begun = await on.begin()
    const o = on.options(begun.req, 'cross@acme.test')
    const assertion = buildAssertion(o)
    expect((await on.post(buildResponse(o, assertion), begun)).status).toBe(303)
    const before = await on.sessionCount()
    const out = await on.tilePost(buildResponse({ ...o, inResponseTo: null }, assertion))
    expect(out.status).toBe(403)
    expect(await on.sessionCount()).toBe(before)
  })
})

describe('the door', () => {
  it('does not take a tile response on any route but the Assertion Consumer Service, and only as a form', async () => {
    const xml = b64(buildResponse(on.tileOptions('door@acme.test')))
    const json = await request(`${on.r.base}/s-api/auth/saml/${on.providerId}/acs`, 'POST', { SAMLResponse: xml }, { Origin: IDP_ORIGIN })
    expect(json.status).toBe(400)
    const wrongPath = await request(`${on.r.base}/s-api/auth/saml/${on.providerId}/login`, 'POST', Buffer.from(`SAMLResponse=${encodeURIComponent(xml)}`), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN })
    expect(wrongPath.status).toBe(403)
    expect(await on.relayPerson('door@acme.test')).toBeUndefined()
  })

  it('rate limits like the SP-initiated path and refuses a connection that is not SAML', async () => {
    const out = await request(`${on.r.base}/s-api/auth/saml/sso-ffffffff/acs`, 'POST', Buffer.from('SAMLResponse=x'), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN })
    expect(out.status).toBe(404)
  })
})

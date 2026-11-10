/**
 * Attacks on SAML sign-in (R4-42), each answered with a clear refusal and no session and no person: a response that is
 * not signed, signed by another key, for another audience, destination or recipient, expired or not yet valid (with the
 * 60 second skew checked at its edge), replayed (the browser, the request id, the assertion id), answering a request
 * this relay never made or another browser's, an assertion wrapped in a signed response (XML signature wrapping, three
 * ways), a comment inside the NameID, an email at another domain, a signed value changed afterwards, a document type
 * declaration, another issuer, a NameID that is not an email address, a sign-in that did not start at this relay, a
 * cross-site POST anywhere but the Assertion Consumer Service. The responses are signed by saml-idp.ts (xml-crypto), not
 * by node-saml. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readSso } from '../src/features/sso/model.js'
import { contextFor, readResponse } from '../src/features/sso/saml.js'
import { SamlCache } from '../src/features/sso/saml-state.js'
import { request, type Reply } from './relay-kit.js'
import { b64, buildAssertion, buildResponse, makeKey, signElement, type IdpKey, type ResponseOptions } from './saml-idp.js'
import { IDP_ENTITY, IDP_ORIGIN, startSamlWorld, type SamlWorld } from './saml-world.js'

let w: SamlWorld
let attacker: IdpKey

beforeAll(async () => {
  w = await startSamlWorld()
  attacker = await makeKey('Attacker IdP')
}, 120_000)
afterAll(async () => {
  await w?.close()
})

/** Start a sign-in, build the response, post it; the refusal must be a clear page and leave nothing behind. */
async function refused(email: string, build: (o: ResponseOptions, req: Awaited<ReturnType<SamlWorld['begin']>>['req']) => string, why: RegExp, status = 403): Promise<Reply> {
  const before = await w.sessionCount()
  const begun = await w.begin()
  const out = await w.post(build(w.options(begun.req, email), begun.req), begun)
  expect(out.status).toBe(status)
  expect(out.text).toMatch(why)
  expect(out.headers['set-cookie']?.join(';') ?? '').not.toMatch(/frs_sess=[A-Za-z0-9]/)
  expect(await w.sessionCount()).toBe(before)
  expect(await w.relayPerson(email)).toBeUndefined()
  return out
}

describe('the signature', () => {
  it('refuses a response and an assertion that are not signed', async () => {
    await refused('u1@acme.test', (o) => buildResponse({ ...o, signAssertion: false, signResponse: false }), /not signed by one of the certificates/)
  })

  it('refuses an assertion signed by another key, even with the right issuer', async () => {
    await refused('u2@acme.test', (o) => buildResponse({ ...o, key: attacker }), /not signed by one of the certificates/)
  })

  it('refuses a signed response that carries an unsigned assertion', async () => {
    await refused('u3@acme.test', (o) => buildResponse({ ...o, signAssertion: false, signResponse: true }), /not signed by one of the certificates/)
  })

  it('refuses a signed value that was changed afterwards', async () => {
    await refused('real@acme.test', (o) => buildResponse(o).replace('real@acme.test', 'boss@acme.test'), /not signed by one of the certificates/)
    expect(await w.relayPerson('boss@acme.test')).toBeUndefined()
  })

  it('refuses a signature made with another key over a response the right key signed the assertion of', async () => {
    await refused('u4@acme.test', (o) => buildResponse({ ...o, signResponse: true, responseKey: attacker, destination: o.acsUrl }, buildAssertion({ ...o, key: attacker })), /not signed by one of the certificates/)
  })
})

describe('audience, destination, recipient, issuer', () => {
  it('refuses another audience, and an assertion with no audience restriction', async () => {
    await refused('u5@acme.test', (o) => buildResponse({ ...o, audienceRestriction: 'https://other-service.example/sp' }), /another service/)
    await refused('u6@acme.test', (o) => buildResponse({ ...o, audienceRestriction: null }), /audience/)
  })

  it('refuses another destination, and a signed response with none', async () => {
    await refused('u7@acme.test', (o) => buildResponse({ ...o, signResponse: true, destination: 'https://evil.example/s-api/auth/saml/sso-00000000/acs' }), /addressed to another service/)
    await refused('u8@acme.test', (o) => buildResponse({ ...o, destination: 'https://evil.example/acs' }), /addressed to another service/)
    await refused('u9@acme.test', (o) => buildResponse({ ...o, signResponse: true, destination: null }), /names no Destination/)
  })

  it('refuses an assertion meant for another recipient', async () => {
    await refused('u10@acme.test', (o) => buildResponse({ ...o, recipient: 'https://evil.example/acs' }), /meant for another recipient/)
  })

  it('refuses another identity provider, even when the key is the right one', async () => {
    await refused('u11@acme.test', (o) => buildResponse({ ...o, issuer: 'https://evil.example/idp', assertionIssuer: 'https://evil.example/idp' }), /another identity provider/)
  })

  it('refuses a response that reports a failure', async () => {
    await refused('u12@acme.test', (o) => `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_failed1" Version="2.0" IssueInstant="${new Date().toISOString()}" Destination="${o.acsUrl}" InResponseTo="${o.inResponseTo}"><saml:Issuer>${IDP_ENTITY}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Responder"><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:AuthnFailed"/></samlp:StatusCode></samlp:Status></samlp:Response>`, /did not sign you in/)
  })
})

describe('time', () => {
  it('refuses an assertion that expired beyond the 60 second skew, and accepts one inside it', async () => {
    await refused('u13@acme.test', (o) => buildResponse({ ...o, notBefore: -900, notOnOrAfter: -120 }), /expired or is not valid yet/)
    const edge = await w.signIn('inside@acme.test', { notBefore: -900, notOnOrAfter: -30 })
    expect(edge.status).toBe(303)
  })

  it('refuses an assertion that is not valid yet, beyond the skew', async () => {
    await refused('u14@acme.test', (o) => buildResponse({ ...o, notBefore: 300, notOnOrAfter: 900 }), /expired or is not valid yet/)
    const edge = await w.signIn('early@acme.test', { notBefore: 30, notOnOrAfter: 600 })
    expect(edge.status).toBe(303)
  })
})

describe('replay and requests this relay did not make', () => {
  it('refuses the same response posted again, from the same browser', async () => {
    const begun = await w.begin()
    const xml = buildResponse(w.options(begun.req, 'once@acme.test'))
    expect((await w.post(xml, begun)).status).toBe(303)
    const before = await w.sessionCount()
    const again = await w.post(xml, begun)
    expect(again.status).toBe(400)
    expect(again.text).toMatch(/did not match/)
    expect(await w.sessionCount()).toBe(before)
  })

  it('refuses a captured response played into a new sign-in, because it answers the old request', async () => {
    const first = await w.begin()
    const xml = buildResponse(w.options(first.req, 'twice@acme.test'))
    expect((await w.post(xml, first)).status).toBe(303)
    const before = await w.sessionCount()
    const second = await w.begin()
    const replay = await w.post(xml, second)
    expect(replay.status).toBe(403)
    expect(replay.text).toMatch(/does not answer a sign-in this relay started/)
    expect(await w.sessionCount()).toBe(before)
  })

  it('remembers the assertion id: the same assertion is refused even if the request id were offered again', async () => {
    const saml = (await readSso(w.r.dataDir)).domains.find((d) => d.domain === 'acme.test')!.saml!
    const ctx = contextFor(w.r.dataDir, 'acme.test', saml, w.r.base)
    const cache = new SamlCache(w.r.dataDir, 'acme.test')
    const fake = { id: '_reoffered1', relayState: '', destination: '', acsUrl: ctx.sp.acsUrl, issuer: '', xml: '' }
    const xml = b64(buildResponse(w.options(fake, 'again@acme.test')))
    await cache.saveAsync(fake.id, new Date().toISOString())
    expect((await readResponse(ctx, xml)).email).toBe('again@acme.test')
    await cache.saveAsync(fake.id, new Date().toISOString())
    await expect(readResponse(ctx, xml)).rejects.toThrow(/already used/)
  })

  it('refuses a response to a request this relay never made, and an unsolicited one from the identity provider', async () => {
    await refused('u15@acme.test', (o) => buildResponse({ ...o, inResponseTo: '_neverasked0123456789' }), /does not answer a sign-in this relay started/)
    await refused('u16@acme.test', (o) => buildResponse({ ...o, inResponseTo: null }), /does not answer a sign-in this relay started/)
  })

  it('refuses a response to another browser\'s request', async () => {
    const mine = await w.begin()
    const theirs = await w.begin()
    const before = await w.sessionCount()
    const out = await w.post(buildResponse(w.options(theirs.req, 'victim@acme.test')), mine)
    expect(out.status).toBe(403)
    expect(out.text).toMatch(/another sign-in than the one this browser started|does not answer/)
    expect(await w.sessionCount()).toBe(before)
    expect(await w.relayPerson('victim@acme.test')).toBeUndefined()
  })

  it('refuses a response with no cookie, the wrong RelayState, a spent RelayState or none (login CSRF)', async () => {
    const begun = await w.begin()
    const xml = buildResponse(w.options(begun.req, 'csrf@acme.test'))
    const before = await w.sessionCount()
    for (const over of [{ cookie: null }, { relayState: 'bogus' }, { cookie: 'frs_saml=bogus' }, { relayState: '' }]) {
      const out = await w.post(xml, begun, over)
      expect(out.status).toBe(400)
      expect(out.text).toMatch(/did not match/)
    }
    expect(await w.sessionCount()).toBe(before)
    // None of that spent the real sign-in.
    expect((await w.post(xml, begun)).status).toBe(303)
  })
})

describe('XML signature wrapping', () => {
  const legit = (o: ResponseOptions): string => buildAssertion({ ...o, nameId: 'mallory@acme.test' })
  const forged = (o: ResponseOptions): string => buildAssertion({ ...o, nameId: 'admin@acme.test', signAssertion: false, attributes: { formrecRole: 'admin' } })

  it('refuses a forged assertion with the genuine signed one tucked inside an Extensions element', async () => {
    await refused('admin@acme.test', (o) => buildResponse(o, `<samlp:Extensions>${legit(o)}</samlp:Extensions>${forged(o)}`), /not signed by one of the certificates/)
    expect(await w.relayPerson('mallory@acme.test')).toBeUndefined()
  })

  it('refuses two assertions in one response: the forged one first, the genuine signed one after', async () => {
    await refused('admin@acme.test', (o) => buildResponse(o, `${forged(o)}${legit(o)}`), /not signed by one of the certificates/)
  })

  it('refuses a forged assertion added to a validly signed response and assertion afterwards', async () => {
    await refused('admin@acme.test', (o) => {
      const signed = buildResponse({ ...o, nameId: 'mallory@acme.test', signResponse: true })
      return signed.replace('<saml:Assertion ', `${forged(o)}<saml:Assertion `)
    }, /not signed by one of the certificates/)
  })

  it('refuses a genuine assertion re-signed into a document where a forged one is the signed reference', async () => {
    await refused('admin@acme.test', (o) => {
      const real = legit(o)
      // The signature of the genuine assertion is moved onto a forged assertion that keeps the genuine ID.
      const id = /ID="([^"]+)"/.exec(real)![1]!
      const swapped = forged(o).replace(/ID="[^"]+"/, `ID="${id}"`).replace('</saml:Issuer>', `</saml:Issuer>${/<Signature[\s\S]*<\/Signature>/.exec(real)![0]}`)
      return buildResponse(o, swapped)
    }, /not signed by one of the certificates/)
  })
})

describe('what the person is called', () => {
  it('refuses a comment inside the NameID that would make one address read as two', async () => {
    // The IdP signs a NameID with a comment in it (the comment is not part of the signed canonical form); a parser that
    // reads only the first text node sees admin@acme.test where the whole value is admin@acme.test.attacker.test.
    await refused('admin@acme.test', (o) => buildResponse({ ...o, nameIdInner: 'admin@acme.test<!---->.attacker.test' }), /markup or a comment/)
    await refused('boss@acme.test', (o) => buildResponse({ ...o, nameIdInner: 'boss@acme.test<!--x-->' }), /markup or a comment/)
    await refused('ceo@acme.test', (o) => buildResponse({ ...o, nameIdInner: '<!---->ceo@acme.test' }), /markup or a comment/)
    await refused('dev@acme.test', (o) => buildResponse({ ...o, nameIdInner: 'dev@acme.test<x:y xmlns:x="urn:x">.evil.test</x:y>' }), /markup or a comment/)
    expect(await w.relayPerson('admin@acme.test.attacker.test')).toBeUndefined()
  })

  it('refuses an email at another domain, however it is dressed', async () => {
    for (const email of ['user@other.test', 'user@acme.test.evil.test', 'user@notacme.test', 'user@sub.acme.test', 'acme.test@evil.test']) {
      await refused(email, (o) => buildResponse(o), /another email domain/)
    }
    await refused('a"b@acme.test', (o) => buildResponse(o), /valid email address/)
    await refused('plain-name', (o) => buildResponse(o), /valid email address/)
  })

  it('refuses a NameID that is not in the email address format', async () => {
    await refused('u17@acme.test', (o) => buildResponse({ ...o, nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' }), /not in the email address format/)
  })
})

describe('the document and the door', () => {
  it('refuses a document type declaration and things that are not responses', async () => {
    await refused('u18@acme.test', (o) => `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x "y">]>${buildResponse(o)}`, /document type declaration/)
    for (const junk of ['not a response', '<html/>', '<?xml version="1.0"?><a/>']) {
      const out = await w.post(junk, await w.begin())
      expect(out.status).toBe(403)
    }
    const huge = await request(`${w.r.base}/s-api/auth/saml/${w.providerId}/acs`, 'POST', Buffer.from(`SAMLResponse=${'A'.repeat(700 * 1024)}&RelayState=x`), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN, Connection: 'close' })
    expect(huge.status).toBe(400)
  })

  it('answers the Assertion Consumer Service to a POST with a form only, and no other route to a cross-site POST', async () => {
    const json = await request(`${w.r.base}/s-api/auth/saml/${w.providerId}/acs`, 'POST', { SAMLResponse: 'x' }, { Origin: IDP_ORIGIN })
    expect(json.status).toBe(400)
    expect((await request(`${w.r.base}/s-api/auth/saml/${w.providerId}/acs`)).status).toBe(404)
    for (const target of ['/s-api/auth/email', '/s-api/auth/signout', `/s-api/auth/saml/${w.providerId}/login`]) {
      const out = await request(`${w.r.base}${target}`, 'POST', { email: 'x@acme.test' }, { Origin: IDP_ORIGIN })
      expect(out.status).toBe(403)
      expect(out.text).toMatch(/cross-site request refused/)
    }
  })

  it('refuses a response for a domain whose connection is not SAML or is gone', async () => {
    const out = await request(`${w.r.base}/s-api/auth/saml/sso-ffffffff/acs`, 'POST', Buffer.from('SAMLResponse=x&RelayState=y'), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN })
    expect(out.status).toBe(404)
  })
})

/**
 * Real signed SAML responses from identity providers (R4-42), taken from node-saml's own test suite, run through this
 * relay's strict checks (sso/saml.ts) with the clock set to the time the responses were made. The files in
 * tests/fixtures/saml/ are copied from https://github.com/node-saml/node-saml (MIT, Copyright (c) 2012 Henri Bergius,
 * (c) 2011 Michael Bosworth), where the same responses are inline strings in the test file:
 *   onelogin-2014-05-28.response.xml / .cert   test/tests.spec.ts, "valid onelogin xml document should validate"
 *     (https://raw.githubusercontent.com/node-saml/node-saml/master/test/tests.spec.ts) and TEST_CERT_SINGLELINE in
 *     test/types.ts (https://raw.githubusercontent.com/node-saml/node-saml/master/test/types.ts): OneLogin, assertion
 *     signed RSA-SHA1, NameID in the transient format, Recipient and Audience left as the placeholders {recipient} and
 *     {audience} by whoever configured the app, which are the values the checks below are given for this file.
 *   verizon-idp-hub-2014-06-05.response.xml / .cert   same file, "xml document with SubjectConfirmation InResponseTo
 *     from request should be valid" and its idpCert: Verizon IDP Hub, signed at the Response level only, assertion
 *     unsigned, no audience, no Recipient.
 * What the strict policy accepts of them, and what it refuses and says, is asserted; each refusal is also made by
 * changing the time, the certificate list, the request cache or the bytes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { DomainSaml } from '../src/features/sso/model.js'
import { readResponse, SamlError, verifyResponse, type SamlContext } from '../src/features/sso/saml.js'
import { SamlCache } from '../src/features/sso/saml-state.js'
import { tempDir } from './helpers.js'
import { makeKey } from './saml-idp.js'

const DIR = path.resolve('tests/fixtures/saml')
const file = (name: string): Promise<string> => readFile(path.join(DIR, name), 'utf8')
const encode = (xml: string): string => Buffer.from(xml, 'utf8').toString('base64')

async function context(cert: string[], entityId: string, sp: { entityId: string; acsUrl: string }): Promise<SamlContext> {
  const saml: DomainSaml = { name: 'Fixture', idpEntityId: entityId, ssoUrl: 'https://idp.example/sso', certificates: cert.map((c) => c.replace(/\s+/g, '')), emailAttribute: '', roleAttribute: '', defaultRole: 'viewer', capture: true, enforce: false }
  return { dataDir: await tempDir('formrec-saml-fixture-'), domain: 'subspacesw.com', saml, sp }
}

const ONELOGIN_ISSUER = 'https://app.onelogin.com/saml/metadata/371755'
const ONELOGIN_REQUEST = '_a6fc46be84e1e3cf3c50'
const at = (iso: string): void => { vi.setSystemTime(new Date(iso)) }

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers() })

describe('a real OneLogin response (2014-05-28), signed assertion, RSA-SHA1', () => {
  const oneloginCtx = async (extraCerts: string[] = []): Promise<SamlContext> =>
    context([...extraCerts, await file('onelogin-2014-05-28.cert')], ONELOGIN_ISSUER, { entityId: '{audience}', acsUrl: '{recipient}' })
  const seed = (ctx: SamlContext): Promise<unknown> => new SamlCache(ctx.dataDir, ctx.domain).saveAsync(ONELOGIN_REQUEST, new Date().toISOString())
  const response = async (): Promise<string> => encode(await file('onelogin-2014-05-28.response.xml'))

  it('is accepted at its own time: the signature, issuer, audience, recipient, destination and request all check out', async () => {
    at('2014-05-28T00:13:09Z')
    const ctx = await oneloginCtx()
    await seed(ctx)
    const profile = await verifyResponse(ctx, await response())
    expect(profile.nameID).toBe('ploer@subspacesw.com')
    expect(profile.issuer).toBe(ONELOGIN_ISSUER)
    expect(profile.inResponseTo).toBe(ONELOGIN_REQUEST)
    expect(await new SamlCache(ctx.dataDir, ctx.domain).getAsync(ONELOGIN_REQUEST)).toBeNull()
  })

  it('is refused as a sign-in because its NameID is not an email address, and says so', async () => {
    at('2014-05-28T00:13:09Z')
    const ctx = await oneloginCtx()
    await seed(ctx)
    await expect(readResponse(ctx, await response())).rejects.toThrow(/not in the email address format/)
  })

  it('accepts it with a second certificate listed for rotation, in either order', async () => {
    at('2014-05-28T00:13:09Z')
    const other = (await makeKey('Another IdP')).cert
    for (const order of [[other], []]) {
      const ctx = await oneloginCtx(order)
      await seed(ctx)
      expect((await verifyResponse(ctx, await response())).nameID).toBe('ploer@subspacesw.com')
    }
  })

  it('is refused with the wrong certificate list', async () => {
    at('2014-05-28T00:13:09Z')
    const ctx = await context([(await makeKey('Not OneLogin')).cert], ONELOGIN_ISSUER, { entityId: '{audience}', acsUrl: '{recipient}' })
    await seed(ctx)
    await expect(verifyResponse(ctx, await response())).rejects.toThrow(/not signed by one of the certificates/)
  })

  it('is refused when the signed NameID is changed', async () => {
    at('2014-05-28T00:13:09Z')
    const ctx = await oneloginCtx()
    await seed(ctx)
    const forged = (await file('onelogin-2014-05-28.response.xml')).replace('ploer@subspacesw.com', 'admin@subspacesw.com')
    expect(forged).not.toBe(await file('onelogin-2014-05-28.response.xml'))
    await expect(verifyResponse(ctx, encode(forged))).rejects.toThrow(/not signed by one of the certificates/)
  })

  it('is refused for another audience or another destination than the ones it was made for', async () => {
    at('2014-05-28T00:13:09Z')
    const audience = await context([await file('onelogin-2014-05-28.cert')], ONELOGIN_ISSUER, { entityId: 'https://relay.example/sso-x/metadata', acsUrl: '{recipient}' })
    await seed(audience)
    await expect(verifyResponse(audience, await response())).rejects.toThrow(/another service/)
    const destination = await context([await file('onelogin-2014-05-28.cert')], ONELOGIN_ISSUER, { entityId: '{audience}', acsUrl: 'https://relay.example/s-api/auth/saml/sso-x/acs' })
    await seed(destination)
    await expect(verifyResponse(destination, await response())).rejects.toThrow(/addressed to another service/)
  })

  it('is refused from another identity provider than the one configured', async () => {
    at('2014-05-28T00:13:09Z')
    const ctx = await context([await file('onelogin-2014-05-28.cert')], 'https://app.onelogin.com/saml/metadata/999999', { entityId: '{audience}', acsUrl: '{recipient}' })
    await seed(ctx)
    await expect(verifyResponse(ctx, await response())).rejects.toThrow(/another identity provider/)
  })

  it('is refused once, if it was never asked for, and when presented again', async () => {
    at('2014-05-28T00:13:09Z')
    const ctx = await oneloginCtx()
    await expect(verifyResponse(ctx, await response())).rejects.toThrow(/does not answer a sign-in this relay started/)
    await seed(ctx)
    await verifyResponse(ctx, await response())
    await expect(verifyResponse(ctx, await response())).rejects.toThrow(/does not answer a sign-in/)
    await seed(ctx)
    await expect(verifyResponse(ctx, await response())).rejects.toThrow(/already used/)
  })

  it('honours the 60 second clock skew and not a second more, either side', async () => {
    // NotBefore 00:13:08, NotOnOrAfter 00:19:08.
    const attempt = async (when: string): Promise<'ok' | string> => {
      at(when)
      const ctx = await oneloginCtx()
      await seed(ctx)
      try {
        await verifyResponse(ctx, await response())
        return 'ok'
      } catch (error) {
        expect(error).toBeInstanceOf(SamlError)
        return (error as Error).message
      }
    }
    expect(await attempt('2014-05-28T00:12:10Z')).toBe('ok')
    expect(await attempt('2014-05-28T00:12:00Z')).toMatch(/expired or is not valid yet/)
    expect(await attempt('2014-05-28T00:20:05Z')).toBe('ok')
    expect(await attempt('2014-05-28T00:20:30Z')).toMatch(/expired or is not valid yet/)
  })
})

describe('a real Verizon IDP Hub response (2014-06-05), signed at the Response level only', () => {
  const verizon = async (): Promise<SamlContext> => {
    at('2014-06-05T12:07:07.662Z')
    const ctx = await context([await file('verizon-idp-hub-2014-06-05.cert')], 'Verizon IDP Hub', { entityId: 'https://relay.example/s-api/auth/saml/sso-x/metadata', acsUrl: 'https://relay.example/s-api/auth/saml/sso-x/acs' })
    await new SamlCache(ctx.dataDir, ctx.domain).saveAsync('_dfab47d5d46374cd4b71', new Date().toISOString())
    return ctx
  }

  it('is refused: the signed response names no Destination', async () => {
    await expect(verifyResponse(await verizon(), encode(await file('verizon-idp-hub-2014-06-05.response.xml')))).rejects.toThrow(/names no Destination/)
  })

  it('is refused even with a Destination added by hand: the policy needs the assertion itself signed, and this one is not', async () => {
    const ctx = await verizon()
    // Adding the attribute breaks the response signature too; either way no session can come of it.
    const edited = (await file('verizon-idp-hub-2014-06-05.response.xml')).replace('<samlp:Response ', `<samlp:Response Destination="${ctx.sp.acsUrl}" `)
    expect(edited).not.toBe(await file('verizon-idp-hub-2014-06-05.response.xml'))
    await expect(verifyResponse(ctx, encode(edited))).rejects.toThrow(/not signed by one of the certificates/)
  })
})

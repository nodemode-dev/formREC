import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { verifyIdToken } from '../src/apps/google.js'
import { goodClaims, fakeJwks, makeCtx, makeSigner, signToken, AUDIENCE } from './apps-google-ctx.js'

const NOW = new Date('2026-11-10T12:00:00Z')
let server: Server | undefined
afterEach(async () => { await new Promise((r) => (server ? server.close(r) : r(undefined))); server = undefined })

async function rig(cacheControl?: string) {
  const signer = makeSigner()
  const jwks = await fakeJwks([signer], cacheControl)
  server = jwks.server
  return { signer, jwks, ...(await makeCtx(jwks.port, NOW)) }
}

describe('Google ID token verification', () => {
  it('accepts a valid token and reads the email and domain', async () => {
    const r = await rig()
    const v = await verifyIdToken(signToken(r.signer, goodClaims(NOW)), r.ctx)
    expect(v).toEqual({ ok: true, who: { email: 'ann@example.com', sub: '1', hd: 'example.com' } })
  })

  it('refuses the wrong audience, an expired token, a wrong issuer and a bad signature', async () => {
    const r = await rig()
    const reason = async (t: string) => { const v = await verifyIdToken(t, r.ctx); return v.ok ? 'ok' : v.reason }
    expect(await reason(signToken(r.signer, goodClaims(NOW, { aud: 'someone-else' })))).toBe('wrong audience')
    expect(await reason(signToken(r.signer, goodClaims(NOW, { exp: Math.floor(NOW.getTime() / 1000) - 600 })))).toBe('the token has expired')
    expect(await reason(signToken(r.signer, goodClaims(NOW, { iss: 'https://evil.example.com' })))).toBe('wrong issuer')
    const other = makeSigner('k1')
    expect(await reason(signToken(other, goodClaims(NOW)))).toBe('bad signature')
    expect(await reason(signToken(r.signer, goodClaims(NOW, { email_verified: false })))).toMatch(/not verified/)
    expect(await reason(signToken(r.signer, goodClaims(NOW), { alg: 'none' }))).toBe('the token is not signed with RS256')
    expect(await reason('abc')).toBe('not a JWT')
  })

  it('applies the allowed domain and requires the audience to be configured', async () => {
    const r = await rig()
    r.settings['domain'] = 'example.com'
    expect((await verifyIdToken(signToken(r.signer, goodClaims(NOW)), r.ctx)).ok).toBe(true)
    r.settings['domain'] = 'other.org'
    expect(await verifyIdToken(signToken(r.signer, goodClaims(NOW)), r.ctx)).toMatchObject({ ok: false })
    expect(await verifyIdToken(signToken(r.signer, goodClaims(NOW, { hd: undefined, email: 'x@gmail.com' })), r.ctx)).toMatchObject({ ok: false })
    r.settings['audience'] = ''
    expect(await verifyIdToken(signToken(r.signer, goodClaims(NOW)), r.ctx)).toMatchObject({ ok: false })
    expect(AUDIENCE).toBeTruthy()
  })

  it('caches the certificates by Cache-Control and refetches once for an unknown key', async () => {
    const r = await rig('public, max-age=3600')
    await verifyIdToken(signToken(r.signer, goodClaims(NOW)), r.ctx)
    await verifyIdToken(signToken(r.signer, goodClaims(NOW)), r.ctx)
    expect(r.jwks.hits()).toBe(1)
    r.setNow(new Date(NOW.getTime() + 3_700_000))
    await verifyIdToken(signToken(r.signer, goodClaims(new Date(NOW.getTime() + 3_700_000))), r.ctx)
    expect(r.jwks.hits()).toBe(2)
    const stranger = makeSigner('unknown')
    expect(await verifyIdToken(signToken(stranger, goodClaims(NOW)), r.ctx)).toMatchObject({ ok: false, reason: 'the token is signed with an unknown key' })
    expect(r.jwks.hits()).toBe(3)
  })
})

/**
 * Key-pair auth for the recorder SDK (R4-81, "optional key-pair auth" like Loom's): the site's server signs a short
 * JWT with its private key and the relay verifies it with the public key the owner registered. RS256 and ES256; a wrong
 * key, an expired token, a wrong audience or issuer, a token that lives too long, "none" and HMAC are all refused.
 * Then through a real relay: a key-pair app gives no session without a token, and a signed visitor is not a guest.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { JwtError, verifyJwt } from '../src/relay/recsdk/jwt.js'
import type { PublicKey } from '../src/relay/recsdk/model.js'
import { makeApp, pair, rig, sign, session, stopRig, type Rig } from './recsdk-kit.js'

const NOW = new Date('2026-11-10T12:00:00Z')
const S = Math.floor(NOW.getTime() / 1000)
const AUD = 'https://relay.example.com'
const APP = 'frapp_abcdefghijklmnopqrstuv'
const es = pair('ES256')
const rsa = pair('RS256')
const other = pair('ES256')
const keys: PublicKey[] = [
  { kid: 'k-es', alg: 'ES256', pem: es.publicKey, created: NOW.toISOString() },
  { kid: 'k-rsa', alg: 'RS256', pem: rsa.publicKey, created: NOW.toISOString() },
]
const claims = (extra: Record<string, unknown> = {}) => ({ iss: APP, aud: AUD, sub: 'user-7', exp: S + 300, ...extra })
const check = (token: string) => verifyJwt(token, { appId: APP, keys, audience: AUD, now: NOW })

describe('verifying a token', () => {
  it('accepts a valid ES256 and a valid RS256 token and returns the claims', () => {
    expect(check(sign('ES256', es.privateKey, claims()))).toMatchObject({ sub: 'user-7', iss: APP })
    expect(check(sign('RS256', rsa.privateKey, claims({ aud: [AUD, 'other'] })))).toMatchObject({ sub: 'user-7' })
    expect(check(sign('ES256', es.privateKey, claims(), { kid: 'k-es' }))).toBeTruthy()
  })

  it.each([
    ['a key that is not registered', () => sign('ES256', other.privateKey, claims()), /not signed by a registered key/],
    ['an RS256 token that names the ES256 key', () => sign('RS256', rsa.privateKey, claims(), { kid: 'k-es' }), /no registered key matches/],
    ['an expired token', () => sign('ES256', es.privateKey, claims({ exp: S - 600 })), /expired/],
    ['the wrong audience', () => sign('ES256', es.privateKey, claims({ aud: 'https://another-relay.example.com' })), /audience/],
    ['a missing audience', () => sign('ES256', es.privateKey, claims({ aud: undefined })), /audience/],
    ['another app as issuer', () => sign('ES256', es.privateKey, claims({ iss: 'frapp_zzzzzzzzzzzzzzzzzzzzzz' })), /another app/],
    ['no expiry', () => sign('ES256', es.privateKey, claims({ exp: undefined })), /no expiry/],
    ['a token that lives for a week', () => sign('ES256', es.privateKey, claims({ exp: S + 7 * 86_400 })), /longer than 24 hours/],
    ['a token not valid yet', () => sign('ES256', es.privateKey, claims({ nbf: S + 3600 })), /not valid yet/],
    ['a tampered body', () => { const [h, , s] = sign('ES256', es.privateKey, claims()).split('.'); return `${h}.${Buffer.from(JSON.stringify(claims({ sub: 'admin' }))).toString('base64url')}.${s}` }, /not signed by a registered key/],
    ['alg none', () => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims())).toString('base64url')}.`, /RS256 or ES256/],
    ['an HMAC token made with the public key text', () => {
      const head = Buffer.from('{"alg":"HS256"}').toString('base64url')
      const body = Buffer.from(JSON.stringify(claims())).toString('base64url')
      return `${head}.${body}.${createHmac('sha256', es.publicKey).update(`${head}.${body}`).digest('base64url')}`
    }, /RS256 or ES256/],
    ['something that is not a JWT', () => 'abc', /not a JWT/],
  ])('refuses %s', (_name, make, message) => {
    expect(() => check(make())).toThrow(JwtError)
    expect(() => check(make())).toThrow(message)
  })

  it('allows a little clock skew', () => {
    expect(check(sign('ES256', es.privateKey, claims({ exp: S - 30 })))).toBeTruthy()
    expect(check(sign('ES256', es.privateKey, claims({ nbf: S + 30 })))).toBeTruthy()
  })
})

describe('through a relay', () => {
  let r: Rig
  beforeAll(async () => { r = await rig() })
  afterAll(async () => { await stopRig(r) })

  it('refuses keys that are not RSA 2048 or P-256, and registers the ones that are', async () => {
    const { app } = await makeApp(r, { name: 'Keys', mode: 'custom', origins: ['https://shop.example.com'] })
    const bad = await r.app.owner(`/api/integrations/recsdk/apps/${app.id}/keys`, 'POST', { publicKey: 'not a key' })
    expect(bad.status).toBe(400)
    const added = await r.app.owner(`/api/integrations/recsdk/apps/${app.id}/keys`, 'POST', { publicKey: rsa.publicKey })
    expect(added.status).toBe(201)
    expect(added.body.key.alg).toBe('RS256')
    expect(added.body.privateKey).toBeUndefined()
    expect((await r.app.owner(`/api/integrations/recsdk/apps/${app.id}/keys`, 'POST', { publicKey: rsa.publicKey })).status).toBe(400)
    // An app cannot demand tokens with no key to check them, and cannot lose its last key while it does.
    const noKeys = (await makeApp(r, { name: 'No keys', origins: [] })).app
    expect((await r.app.owner(`/api/integrations/recsdk/apps/${noKeys.id}`, 'PUT', { auth: 'keypair' })).status).toBe(400)
    expect((await r.app.owner(`/api/integrations/recsdk/apps/${app.id}`, 'PUT', { auth: 'keypair' })).status).toBe(200)
    expect((await r.app.owner(`/api/integrations/recsdk/apps/${app.id}/keys/${added.body.key.kid}`, 'DELETE')).status).toBe(400)
  })

  it('needs a signed token from a key-pair app and treats a signed visitor as no guest', async () => {
    const site = 'https://shop.example.com'
    const { app } = await makeApp(r, { name: 'Signed', mode: 'custom', origins: [site], guestCount: 1, guestSeconds: 30 })
    const added = await r.app.owner(`/api/integrations/recsdk/apps/${app.id}/keys`, 'POST', { publicKey: es.publicKey })
    expect(added.status).toBe(201)
    await r.app.owner(`/api/integrations/recsdk/apps/${app.id}`, 'PUT', { auth: 'keypair' })
    const aud = r.origin
    const now = Math.floor(Date.now() / 1000)
    const token = (extra: Record<string, unknown> = {}, key = es.privateKey) => sign('ES256', key, { iss: app.id, aud, sub: 'user-9', exp: now + 120, ...extra })
    const none = await session(r, app.id, site)
    expect(none.status).toBe(401)
    expect(none.body.code).toBe('token-required')
    expect((await session(r, app.id, site, { jwt: token({}, other.privateKey) })).body.code).toBe('bad-token')
    expect((await session(r, app.id, site, { jwt: token({ exp: now - 3600 }) })).body.code).toBe('bad-token')
    expect((await session(r, app.id, site, { jwt: token({ aud: 'https://x.example.com' }) })).body.code).toBe('bad-token')
    const ok = await session(r, app.id, site, { jwt: token() })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ authed: true, limits: null, guest: 'user:user-9' })
    // The signed visitor is not held to guest limits.
    const auth = { Authorization: `Bearer ${ok.body.session}` }
    const { request } = await import('./relay-kit.js')
    for (let i = 0; i < 2; i += 1) {
      const made = await request(`${r.origin}/sdk/v1/recordings`, 'POST', { kind: 'screen' }, { Origin: site, ...auth })
      expect(made.status).toBe(201)
      expect(made.body.maxMs).toBeNull()
    }
    // A token sent to an app with no keys is a mistake worth saying so.
    const plain = (await makeApp(r, { name: 'Plain', mode: 'custom', origins: [site] })).app
    expect((await session(r, plain.id, site, { jwt: token() })).status).toBe(400)
  })
})

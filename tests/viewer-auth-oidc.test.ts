/**
 * OpenID Connect sign-in against a local fake provider (R3-14, R4-30): discovery, a JWKS with a generated RSA key and
 * an EC key (RS256 and ES256), the authorization code flow with PKCE (S256), state and nonce, and the ID token checks
 * (nonce, audience, issuer, expiry, signature, verified email). The fake validates the requests the vendors document:
 * OpenID Connect Core 3.1.3.1 (token request), RFC 7636 (PKCE). Client secrets are write-only. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { cookieOf, fakeProvider, world, type FakeProvider, type World } from './viewer-auth-helpers.js'

let w: World
let p: FakeProvider
let shareId: string
const callback = (location: string): string => location.replace(/^https?:\/\/[^/]+/, '')

/** Runs the whole flow in the way a browser would, returning the callback reply. */
async function signIn(email = 'ana@example.com', ret = `/v/${shareId}`) {
  const start = await w.viewer(`/s-api/auth/oidc/fake/start?return=${encodeURIComponent(ret)}`)
  expect(start.status).toBe(302)
  const state = cookieOf(start, 'frs_oidc')
  const back = p.authorize(start.headers.location!, email)
  return { start, state, reply: await w.viewer(callback(back), 'GET', undefined, state), back }
}

beforeAll(async () => {
  p = await fakeProvider()
  w = await world()
  await w.recording('oidc-2026-11-10-aaaaaa', 'OIDC tour')
  shareId = await w.share('oidc-2026-11-10-aaaaaa', { privacy: 'people', people: ['ana@example.com'] })
  const put = await w.owner('/api/share/auth', 'PUT', {
    email: { enabled: false },
    providers: [{ id: 'fake', kind: 'oidc', name: 'Fake ID', issuer: p.issuer, clientId: p.clientId, clientSecret: p.clientSecret }],
  })
  expect(put.status).toBe(200)
}, 120_000)
afterAll(async () => {
  await w?.close()
  await p?.close()
})

describe('provider settings', () => {
  it('never returns the client secret, keeps it when a change omits it, and stores it 0600', async () => {
    const got = await w.owner('/api/share/auth')
    expect(got.text).not.toContain(p.clientSecret)
    expect(got.body.providers[0]).toMatchObject({ id: 'fake', hasSecret: true, issuer: p.issuer })
    const kept = await w.owner('/api/share/auth', 'PUT', { email: { enabled: false }, providers: [{ id: 'fake', kind: 'oidc', name: 'Fake ID', issuer: p.issuer, clientId: p.clientId }] })
    expect(kept.body.providers[0].hasSecret).toBe(true)
    const file = path.join(w.dataDir, 'share', 'auth.json')
    expect(JSON.parse(await readFile(file, 'utf8')).providers[0].clientSecret).toBe(p.clientSecret)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
  })

  it('refuses a plain-http issuer that is not on this computer', async () => {
    const r = await w.owner('/api/share/auth', 'PUT', { providers: [{ id: 'bad', name: 'Bad', issuer: 'http://idp.example.com', clientId: 'x' }] })
    expect(r.status).toBe(400)
  })

  it('offers the provider on the gate', async () => {
    const gate = await w.viewer(`/v/${shareId}`)
    expect(gate.text).toContain('data-sv-provider="fake"')
    expect(gate.text).toContain(`href="/s-api/auth/oidc/fake/start?return=${encodeURIComponent(`/v/${shareId}`)}"`)
    expect(gate.text).not.toContain('data-sv-form="signin-email"')
    expect(gate.text).not.toContain('data-sv-form="people-start"')
  })
})

describe('the authorization code flow', () => {
  for (const alg of ['RS256', 'ES256'] as const) {
    it(`signs a viewer in with a ${alg} ID token, and the page opens for them`, async () => {
      p.next = { alg }
      const before = p.tokenRequests.length
      const { start, reply } = await signIn()
      const q = new URL(start.headers.location!).searchParams
      expect(q.get('code_challenge_method')).toBe('S256')
      expect(q.get('redirect_uri')).toBe(`${w.origin}/s-api/auth/oidc/fake/callback`)
      expect(reply.status).toBe(302)
      expect(reply.headers.location).toBe(`/v/${shareId}`)
      const session = cookieOf(reply, 'frs_sess')
      expect(session).not.toBe('')
      const token = p.tokenRequests[before]!
      expect(token.contentType).toContain('application/x-www-form-urlencoded')
      expect(token.form).toMatchObject({ grant_type: 'authorization_code', client_id: p.clientId, client_secret: p.clientSecret, redirect_uri: `${w.origin}/s-api/auth/oidc/fake/callback` })
      expect(token.form['code_verifier']).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect((await w.viewer(`/v/${shareId}`, 'GET', undefined, session)).text).toContain('data-sv-title>OIDC tour')
      const me = await w.viewer('/s-api/auth/me', 'GET', undefined, session)
      expect(me.body.viewer).toMatchObject({ email: 'ana@example.com', name: 'Ana Lopez', via: 'oidc', provider: 'fake' })
      expect(me.body.signin.providers).toEqual([{ id: 'fake', name: 'Fake ID' }])
    })
  }

  it('lets a signed-in person who is not on the list see a refusal, not the recording', async () => {
    const { reply } = await signIn('mallory@example.com')
    const session = cookieOf(reply, 'frs_sess')
    const page = await w.viewer(`/v/${shareId}`, 'GET', undefined, session)
    expect(page.text).toContain('data-sv-gate="denied"')
    expect(page.text).toContain('mallory@example.com')
    expect(page.text).not.toContain('OIDC tour')
    expect((await w.viewer(`/s-api/${shareId}/media/video`, 'GET', undefined, session)).status).toBe(403)
  })

  it('checks the PKCE challenge: a provider that expects another one refuses the code', async () => {
    p.breakChallenge = true
    const { reply } = await signIn()
    p.breakChallenge = false
    expect(reply.status).toBe(403)
    expect(reply.headers['set-cookie']?.join(';')).not.toContain('frs_sess=')
  })

  it('rejects a state that does not match this browser, and a state used twice', async () => {
    const start = await w.viewer('/s-api/auth/oidc/fake/start')
    const state = cookieOf(start, 'frs_oidc')
    const back = callback(p.authorize(start.headers.location!))
    expect((await w.viewer(back, 'GET', undefined, 'frs_oidc=wrong')).status).toBe(400)
    // The state was spent by the failed try.
    expect((await w.viewer(back, 'GET', undefined, state)).status).toBe(400)
    const second = await w.viewer('/s-api/auth/oidc/fake/start')
    const again = callback(p.authorize(second.headers.location!))
    expect((await w.viewer(again, 'GET', undefined, cookieOf(second, 'frs_oidc'))).status).toBe(302)
    expect((await w.viewer(again, 'GET', undefined, cookieOf(second, 'frs_oidc'))).status).toBe(400)
    expect((await w.viewer('/s-api/auth/oidc/nope/start')).status).toBe(404)
  })

  const refused: [string, () => void][] = [
    ['a nonce that is not the one sent', () => { p.next = { claims: { nonce: 'another-nonce' } } }],
    ['no nonce', () => { p.next = { claims: { nonce: undefined } } }],
    ['another audience', () => { p.next = { claims: { aud: 'someone-else' } } }],
    ['several audiences without our azp', () => { p.next = { claims: { aud: [p.clientId, 'other'] } } }],
    ['another issuer', () => { p.next = { claims: { iss: 'https://evil.example' } } }],
    ['an expired token', () => { p.next = { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } } }],
    ['an issue time in the future', () => { p.next = { claims: { iat: Math.floor(Date.now() / 1000) + 3600 } } }],
    ['an unverified email', () => { p.next = { claims: { email_verified: false } } }],
    ['no email_verified claim', () => { p.next = { claims: { email_verified: undefined } } }],
    ['no email', () => { p.next = { claims: { email: undefined } } }],
    ['a signature from a key the provider does not publish', () => { p.next = { forged: true } }],
  ]
  for (const [name, arrange] of refused) {
    it(`refuses ${name}`, async () => {
      arrange()
      const { reply } = await signIn()
      expect(reply.status).toBe(403)
      expect(reply.text).toContain('data-sv-gate="notice"')
      expect(reply.headers['set-cookie']?.join(';') ?? '').not.toContain('frs_sess=')
    })
  }

  it('does not take a truthy string other than "true" for a verified email', async () => {
    p.next = { claims: { email_verified: 'yes' } }
    expect((await signIn()).reply.status).toBe(403)
  })

  it('refuses an unsigned token', async () => {
    const start = await w.viewer('/s-api/auth/oidc/fake/start')
    const back = p.authorize(start.headers.location!)
    const originalFetch = globalThis.fetch
    // The token endpoint answers with alg "none": the client must not accept it.
    const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
    const body = Buffer.from(JSON.stringify({ iss: p.issuer, aud: p.clientId, exp: 9_999_999_999, iat: 1, email: 'ana@example.com', email_verified: true })).toString('base64url')
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/token')) return new Response(JSON.stringify({ id_token: `${none}.${body}.` }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return originalFetch(input, init)
    }) as typeof fetch
    try {
      const reply = await w.viewer(callback(back), 'GET', undefined, cookieOf(start, 'frs_oidc'))
      expect(reply.status).toBe(403)
      expect(reply.text).toContain('a signature FormRec does not accept')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('shows the provider failing as a notice, not a crash', async () => {
    const start = await w.viewer('/s-api/auth/oidc/fake/start')
    const reply = await w.viewer(`/s-api/auth/oidc/fake/callback?error=access_denied&state=${new URL(start.headers.location!).searchParams.get('state')}`, 'GET', undefined, cookieOf(start, 'frs_oidc'))
    expect(reply.status).toBe(403)
    expect(reply.text).toContain('data-sv-notice')
  })
})

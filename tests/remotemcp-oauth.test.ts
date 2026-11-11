/**
 * The relay's authorization server for remote agents (MCP authorization specification): discovery (RFC 9728, RFC 8414),
 * dynamic client registration (RFC 7591), the sign-in through the viewer email link, approval, PKCE, token exchange,
 * refresh rotation with reuse detection, hashed storage, audience binding (RFC 8707) and revocation. Real relay on port 0,
 * real files; only the mail sender is a stub.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { OAuthStore } from '../src/relay/oauth-store.js'
import { authorizeAndExchange, FORM, form, pkce, register, REDIRECT, remoteWorld, request, tokensFor, type RemoteWorld } from './remotemcp-kit.js'

let w: RemoteWorld
let base = ''

beforeAll(async () => {
  w = await remoteWorld()
  base = w.relay.base
}, 180_000)

afterAll(async () => {
  await w?.close()
})

/** An MCP initialize as an agent sends it: a program, so no browser Origin header. */
async function mcpCall(token: string | undefined, url = `${base}/mcp`): Promise<{ status: number; headers: { 'www-authenticate'?: string }; body: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
  })
  const text = await res.text()
  return { status: res.status, headers: { 'www-authenticate': res.headers.get('www-authenticate') ?? undefined }, body: text ? JSON.parse(text) : undefined }
}

describe('discovery', () => {
  it('a request without a token is a 401 that points at the protected resource metadata', async () => {
    const r = await mcpCall(undefined)
    expect(r.status).toBe(401)
    const challenge = String(r.headers['www-authenticate'])
    const url = /resource_metadata="([^"]+)"/.exec(challenge)?.[1]
    expect(url).toBe(`${base}/.well-known/oauth-protected-resource/mcp`)
    expect(challenge).toContain('scope="formrec.read formrec.write"')
    const meta = await request(url!)
    expect(meta.status).toBe(200)
    expect(meta.body.resource).toBe(`${base}/mcp`)
    expect(meta.body.authorization_servers).toEqual([base])
    expect(meta.body.bearer_methods_supported).toEqual(['header'])
  })

  it('serves the root well-known path and the bridge resource', async () => {
    expect((await request(`${base}/.well-known/oauth-protected-resource`)).body.resource).toBe(`${base}/mcp`)
    const bridge = await request(`${base}/.well-known/oauth-protected-resource/mcp/bridge`)
    expect(bridge.body.resource).toBe(`${base}/mcp/bridge`)
    expect(bridge.body.scopes_supported).toEqual(['formrec.bridge'])
    expect((await request(`${base}/.well-known/oauth-protected-resource/other`)).status).toBe(404)
  })

  it('authorization server metadata (RFC 8414) names every endpoint, S256 only, and the issuer is this origin', async () => {
    const r = await request(`${base}/.well-known/oauth-authorization-server`)
    expect(r.status).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBe('*')
    expect(r.body).toMatchObject({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    })
  })
})

describe('dynamic client registration (RFC 7591)', () => {
  it('registers a public client with no setup and answers 201', async () => {
    const { reply } = await register(base)
    expect(reply.status).toBe(201)
    expect(reply.body.client_id).toMatch(/^frc_/)
    expect(reply.body.token_endpoint_auth_method).toBe('none')
    expect(reply.body.redirect_uris).toEqual([REDIRECT])
    expect(reply.body.client_secret).toBeUndefined()
  })

  it('takes an application scheme (Cursor, VS Code) and refuses an unsafe redirect address', async () => {
    expect((await register(base, { redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'] })).reply.status).toBe(201)
    expect((await register(base, { redirect_uris: ['vscode://ms-vscode.mcp/callback', 'https://client.example/cb'] })).reply.status).toBe(201)
    for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'https://client.example/cb#frag', 'not a url', 'file:///etc/passwd']) {
      const r = (await register(base, { redirect_uris: [bad] })).reply
      expect(r.status, bad).toBe(400)
      expect(r.body.error).toBe('invalid_redirect_uri')
    }
    const none = (await register(base, { redirect_uris: [] })).reply
    expect(none.status).toBe(400)
    expect(none.body.error).toBe('invalid_client_metadata')
  })
})

describe('authorization request', () => {
  it('never redirects to an address the client did not register', async () => {
    const { clientId } = await register(base)
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'http://localhost:1/other', code_challenge: pkce().challenge, code_challenge_method: 'S256' })
    const r = await request(`${base}/oauth/authorize?${q}`)
    expect(r.status).toBe(400)
    expect(r.headers.location).toBeUndefined()
    expect(r.text).toContain('not registered')
  })

  it('refuses a request without S256 PKCE, a foreign resource and a scope the endpoint does not have, with state and iss', async () => {
    const { clientId } = await register(base)
    const ask = async (extra: Record<string, string>): Promise<URL> => {
      const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: pkce().challenge, code_challenge_method: 'S256', ...extra })
      const r = await request(`${base}/oauth/authorize?${q}`)
      expect(r.status).toBe(302)
      return new URL(r.headers.location!)
    }
    const plain = await ask({ code_challenge_method: 'plain' })
    expect(plain.searchParams.get('error')).toBe('invalid_request')
    expect(plain.searchParams.get('state')).toBe('xyz')
    expect(plain.searchParams.get('iss')).toBe(base)
    expect((await ask({ resource: 'https://other.example/mcp' })).searchParams.get('error')).toBe('invalid_target')
    expect((await ask({ scope: 'formrec.bridge' })).searchParams.get('error')).toBe('invalid_scope')
    expect((await ask({ response_type: 'token' })).searchParams.get('error')).toBe('unsupported_response_type')
  })
})

describe('signing in with the viewer email link, then approving', () => {
  it('shows the sign-in, mails a link only to an address that may open something, and comes back to the approval', async () => {
    const { clientId } = await register(base, { client_name: 'Claude Code' })
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 's9', code_challenge: p.challenge, code_challenge_method: 'S256', resource: `${base}/mcp` })
    const page = await request(`${base}/oauth/authorize?${q}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('data-oauth="signin"')
    expect(page.text).toContain('Claude Code')
    const pending = page.headers['set-cookie']!.map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_oauth='))!
    const id = /name="req" value="([^"]+)"/.exec(page.text)![1]!
    const before = w.sent.length
    const stranger = await request(`${base}/oauth/signin`, 'POST', form({ req: id, email: 'stranger@example.net' }), { ...FORM, Cookie: pending })
    expect(stranger.status).toBe(200)
    expect(w.sent.length).toBe(before)
    const sent = await request(`${base}/oauth/signin`, 'POST', form({ req: id, email: 'alice@example.com' }), { ...FORM, Cookie: pending })
    expect(sent.status).toBe(200)
    expect(sent.text).toBe(stranger.text)
    expect(w.sent.length).toBe(before + 1)
    const link = /(https?:\/\/[^\s"<]+\/s-api\/auth\/magic\/[A-Za-z0-9_-]+)/.exec(w.sent.at(-1)!.text)![1]!
    const magic = await request(link.replace(/^https?:\/\/[^/]+/, base))
    expect(magic.status).toBe(302)
    expect(magic.headers.location).toBe(`/oauth/authorize?req=${id}`)
    const session = magic.headers['set-cookie']!.map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_sess='))!
    const consent = await request(`${base}${magic.headers.location}`, 'GET', undefined, { Cookie: `${session}; ${pending}` })
    expect(consent.text).toContain('data-oauth="consent"')
    expect(consent.text).toContain('alice@example.com')
    const approved = await request(`${base}/oauth/consent`, 'POST', form({ req: id, decision: 'approve' }), { ...FORM, Cookie: `${session}; ${pending}` })
    expect(approved.status).toBe(302)
    const back = new URL(approved.headers.location!)
    expect(`${back.origin}${back.pathname}`).toBe(new URL(REDIRECT).origin + new URL(REDIRECT).pathname)
    expect(back.searchParams.get('state')).toBe('s9')
    expect(back.searchParams.get('iss')).toBe(base)
    const tokens = await request(`${base}/oauth/token`, 'POST', form({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: p.verifier, resource: `${base}/mcp` }), FORM)
    expect(tokens.status).toBe(200)
    expect(tokens.body.token_type).toBe('Bearer')
    expect(tokens.body.expires_in).toBe(3600)
    expect(tokens.body.scope).toBe('formrec.read formrec.write')
    expect((await mcpCall(tokens.body.access_token)).status).toBe(200)
  })

  it('the approval is bound to the browser that began it and to this origin (no consent CSRF)', async () => {
    const { clientId } = await register(base)
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256' })
    const session = await w.session('alice@example.com')
    const page = await request(`${base}/oauth/authorize?${q}`, 'GET', undefined, { Cookie: session })
    const pending = page.headers['set-cookie']!.map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_oauth='))!
    const id = /name="req" value="([^"]+)"/.exec(page.text)![1]!
    const noCookie = await request(`${base}/oauth/consent`, 'POST', form({ req: id, decision: 'approve' }), { ...FORM, Cookie: session })
    expect(noCookie.status).toBe(400)
    expect(noCookie.headers.location).toBeUndefined()
    const foreign = await request(`${base}/oauth/consent`, 'POST', form({ req: id, decision: 'approve' }), { ...FORM, Cookie: `${session}; ${pending}`, Origin: 'https://evil.example' })
    expect(foreign.status).toBe(403)
    const denied = await request(`${base}/oauth/consent`, 'POST', form({ req: id, decision: 'deny' }), { ...FORM, Cookie: `${session}; ${pending}` })
    const to = new URL(denied.headers.location!)
    expect(to.searchParams.get('error')).toBe('access_denied')
    expect(to.searchParams.get('code')).toBeNull()
  })
})

describe('tokens', () => {
  it('PKCE: a wrong verifier, another redirect address or another resource is refused; a code works once and its reuse ends the grant', async () => {
    const { clientId } = await register(base)
    const session = await w.session('alice@example.com')
    const p = pkce()
    const start = async (): Promise<string> => {
      const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256', resource: `${base}/mcp` })
      const page = await request(`${base}/oauth/authorize?${q}`, 'GET', undefined, { Cookie: session })
      const pending = page.headers['set-cookie']!.map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_oauth='))!
      const id = /name="req" value="([^"]+)"/.exec(page.text)![1]!
      const done = await request(`${base}/oauth/consent`, 'POST', form({ req: id, decision: 'approve' }), { ...FORM, Cookie: `${session}; ${pending}` })
      return new URL(done.headers.location!).searchParams.get('code')!
    }
    const exchange = (code: string, extra: Record<string, string> = {}) => request(`${base}/oauth/token`, 'POST', form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: p.verifier, ...extra }), FORM)
    const wrong = await exchange(await start(), { code_verifier: pkce().verifier })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error).toBe('invalid_grant')
    expect((await exchange(await start(), { redirect_uri: 'http://localhost:1/x' })).body.error).toBe('invalid_grant')
    expect((await exchange(await start(), { resource: `${base}/mcp/bridge` })).body.error).toBe('invalid_target')
    expect((await exchange(await start(), { client_id: 'frc_unknown' })).status).toBe(401)
    const code = await start()
    const first = await exchange(code)
    expect(first.status).toBe(200)
    expect((await mcpCall(first.body.access_token)).status).toBe(200)
    const again = await exchange(code)
    expect(again.status).toBe(400)
    expect((await mcpCall(first.body.access_token)).status).toBe(401)
  })

  it('stores only hashes, in a private file', async () => {
    const t = await tokensFor(w, 'alice@example.com')
    const file = path.join(w.relay.dataDir, 'relay', 'oauth.json')
    const text = await readFile(file, 'utf8')
    expect(text).not.toContain(t.access)
    expect(text).not.toContain(t.refresh)
    expect(text).toMatch(/"hash": "[0-9a-f]{64}"/)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('a refresh token is used once: it rotates, and showing the old one again ends the grant', async () => {
    const { clientId } = await register(base)
    const first = (await authorizeAndExchange(base, await w.session('alice@example.com'), { clientId })).tokens!
    const refresh = (token: string) => request(`${base}/oauth/token`, 'POST', form({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId }), FORM)
    const second = await refresh(first.refresh)
    expect(second.status).toBe(200)
    expect(second.body.refresh_token).not.toBe(first.refresh)
    expect((await mcpCall(second.body.access_token)).status).toBe(200)
    const replay = await refresh(first.refresh)
    expect(replay.status).toBe(400)
    expect(replay.body.error).toBe('invalid_grant')
    expect((await mcpCall(second.body.access_token)).status).toBe(401)
    expect((await refresh(second.body.refresh_token)).status).toBe(400)
  })

  it('a refresh token belongs to its client', async () => {
    const a = await register(base)
    const b = await register(base)
    const t = (await authorizeAndExchange(base, await w.session('alice@example.com'), { clientId: a.clientId })).tokens!
    const r = await request(`${base}/oauth/token`, 'POST', form({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: b.clientId }), FORM)
    expect(r.status).toBe(400)
  })

  it('an access token is for one endpoint: the /mcp token does not open /mcp/bridge, and junk is a 401', async () => {
    const t = await tokensFor(w, 'alice@example.com')
    const r = await mcpCall(t.access, `${base}/mcp/bridge`)
    expect(r.status).toBe(401)
    expect(String(r.headers['www-authenticate'])).toContain('/.well-known/oauth-protected-resource/mcp/bridge')
    expect((await mcpCall('frm_at_not-a-token-at-all-1234567890')).status).toBe(401)
  })
})

describe('lifetimes (a store with a clock)', () => {
  it('an access token lives an hour and a refresh token thirty days', async () => {
    let now = Date.parse('2026-11-10T10:00:00Z')
    const store = new OAuthStore(w.relay.dataDir, () => new Date(now))
    const client = await store.registerClient({ name: 'Clocked', redirectUris: [REDIRECT] })
    const t = await store.createGrant({ clientId: client.clientId, email: 'alice@example.com', scope: ['formrec.read'], resource: `${base}/mcp` })
    expect(await store.verify(t.accessToken, `${base}/mcp`)).toBeTruthy()
    now += 3599_000
    expect(await store.verify(t.accessToken, `${base}/mcp`)).toBeTruthy()
    now += 2_000
    expect(await store.verify(t.accessToken, `${base}/mcp`)).toBeUndefined()
    const next = await store.refresh(t.refreshToken, client.clientId)
    expect(await store.verify(next.accessToken, `${base}/mcp`)).toBeTruthy()
    now += 31 * 86_400_000
    await expect(store.refresh(next.refreshToken, client.clientId)).rejects.toThrow(/not valid/)
  })
})

describe('revocation', () => {
  it('RFC 7009 revoke ends the grant for both tokens', async () => {
    const { clientId } = await register(base)
    const t = (await authorizeAndExchange(base, await w.session('alice@example.com'), { clientId })).tokens!
    expect((await mcpCall(t.access)).status).toBe(200)
    const r = await request(`${base}/oauth/revoke`, 'POST', form({ token: t.refresh, client_id: clientId }), FORM)
    expect(r.status).toBe(200)
    expect((await mcpCall(t.access)).status).toBe(401)
    const again = await request(`${base}/oauth/token`, 'POST', form({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: clientId }), FORM)
    expect(again.status).toBe(400)
  })

  it('the person lists and revokes their own connected agents on the relay, and no one else\'s', async () => {
    const { clientId } = await register(base, { client_name: 'Cursor' })
    const alice = await w.session('alice@example.com')
    const t = (await authorizeAndExchange(base, alice, { clientId })).tokens!
    const page = await request(`${base}/oauth/connections`, 'GET', undefined, { Cookie: alice })
    expect(page.text).toContain('Cursor')
    const grant = /name="grant" value="([^"]+)"/.exec(page.text)![1]!
    const bob = await w.session('bob@example.com')
    expect((await request(`${base}/oauth/connections`, 'GET', undefined, { Cookie: bob })).text).not.toContain(grant)
    await request(`${base}/oauth/connections/revoke`, 'POST', form({ grant }), { ...FORM, Cookie: bob })
    expect((await mcpCall(t.access)).status).toBe(200)
    const gone = await request(`${base}/oauth/connections/revoke`, 'POST', form({ grant }), { ...FORM, Cookie: alice })
    expect(gone.status).toBe(303)
    expect((await mcpCall(t.access)).status).toBe(401)
  })
})

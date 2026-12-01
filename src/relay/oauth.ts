/**
 * The relay's authorization server for remote agents, after the MCP authorization specification
 * (https://modelcontextprotocol.io/specification/latest/basic/authorization): OAuth 2.1 with PKCE, protected resource
 * metadata (RFC 9728), authorization server metadata (RFC 8414), dynamic client registration (RFC 7591), resource
 * indicators (RFC 8707) and the issuer in the authorization response (RFC 9207). The relay is its own authorization
 * server: a person signs in with the viewer sign-in that exists (email link or OpenID Connect,
 * src/features/share/viewer-auth.ts), approves the agent, and gets tokens (oauth-store.ts).
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp[/bridge]]   what protects /mcp and /mcp/bridge, and who issues tokens
 *   GET  /.well-known/oauth-authorization-server               endpoints and what they support
 *   POST /oauth/register       RFC 7591: { client_name, redirect_uris } -> { client_id }   (public clients, no secret)
 *   GET  /oauth/authorize      response_type=code, client_id, redirect_uri, code_challenge (S256), state, scope, resource
 *   POST /oauth/signin         the email field of the approval page (a form; the link comes back to /oauth/authorize)
 *   POST /oauth/consent        the person's decision; redirects to the client's redirect_uri with code, state and iss
 *   POST /oauth/token          authorization_code (with code_verifier) and refresh_token (rotated)
 *   POST /oauth/revoke         RFC 7009
 *   GET  /oauth/connections    the signed-in person's connected agents, each with Revoke (POST /oauth/connections/revoke)
 *
 * Redirect URIs must match the registration exactly: https, http on a loopback address (any port), or an app's own
 * scheme (cursor://, vscode://). The approval is bound to the browser that began it (a cookie), the form is
 * same-origin only, a code works once for five minutes and ties to its PKCE challenge, and a code shown twice ends the
 * grant it made. The 401 of /mcp points here with WWW-Authenticate: Bearer resource_metadata="...".
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sameOrigin } from '../guests/server.js'
import { sendJson } from '../server/http.js'
import { signInOptions, safeReturn, sendSignInLink, viewerFrom, type AuthDeps, type SignedInViewer } from '../features/share/viewer-auth.js'
import { esc, fill, loadTemplate, noticeBody } from '../features/share/page.js'
import { OAuthError, SCOPES, type OAuthStore, type Scope } from './oauth-store.js'

/** The two MCP endpoints a token can be for (RFC 8707 resource), with what each may be asked for. */
export const ENDPOINTS = {
  '/mcp': { scopes: ['formrec.read', 'formrec.write'] as Scope[], label: 'recordings shared with you' },
  '/mcp/bridge': { scopes: ['formrec.bridge'] as Scope[], label: 'FormREC on your computer' },
} as const
export type EndpointPath = keyof typeof ENDPOINTS

const CODE_TTL_MS = 5 * 60_000
const PENDING_TTL_MS = 10 * 60_000
const PENDING_COOKIE = 'frs_oauth'

interface Pending {
  id: string
  clientId: string
  clientName: string
  redirectUri: string
  challenge: string
  state?: string
  scope: Scope[]
  endpoint: EndpointPath
  expires: number
}
interface Code { pending: Pending; email: string; expires: number }

/** What the owner's bridge settings say (src/relay/bridge.ts), as the approval needs them. */
export interface BridgeRule {
  /** The owner's address, when the owner has said it, and whether the bridge is on. */
  config(): Promise<{ enabled: boolean; ownerEmail: string }>
}

export interface OAuthOptions {
  store: OAuthStore
  auth: AuthDeps
  origin(): string
  bridge: BridgeRule
  clientIp(req: IncomingMessage): string
}

const Registration = z.object({
  client_name: z.string().trim().max(120).default('An MCP client'),
  redirect_uris: z.array(z.string().max(500)).min(1).max(10),
  token_endpoint_auth_method: z.string().max(40).optional(),
  grant_types: z.array(z.string().max(40)).max(8).optional(),
  response_types: z.array(z.string().max(40)).max(4).optional(),
  scope: z.string().max(200).optional(),
}).passthrough()

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const NEVER = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:', 'ftp:', 'ws:', 'wss:'])

/** RFC 8252: https, http only on this computer, or an app's own scheme; never a fragment. */
export function validRedirect(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.hash || value.includes('#') || NEVER.has(url.protocol) || url.username || url.password) return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname)
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol)
}

const cors = (res: ServerResponse): void => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id')
}

function oauthError(res: ServerResponse, status: number, code: string, description: string): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
  sendJson(res, status, { error: code, error_description: description })
}

async function readForm(req: IncomingMessage, limit = 16 * 1024): Promise<URLSearchParams> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += (part as Buffer).length
    if (size > limit) throw new OAuthError(413, 'invalid_request', 'the request body is too large')
    chunks.push(part as Buffer)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += (part as Buffer).length
    if (size > limit) throw new OAuthError(413, 'invalid_client_metadata', 'the request body is too large')
    chunks.push(part as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new OAuthError(400, 'invalid_client_metadata', 'the body is not JSON')
  }
}

const s256 = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url')
const hashCode = (code: string): string => createHash('sha256').update(code).digest('hex')

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export class OAuthServer {
  private pending = new Map<string, Pending>()
  private codes = new Map<string, Code>()
  private spent = new Map<string, { grantId: string; until: number }>()

  constructor(private readonly o: OAuthOptions) {}

  private now(): number {
    return this.o.auth.now().getTime()
  }

  private sweep(): void {
    const t = this.now()
    for (const [k, v] of this.pending) if (v.expires <= t) this.pending.delete(k)
    for (const [k, v] of this.codes) if (v.expires <= t) this.codes.delete(k)
    for (const [k, v] of this.spent) if (v.until <= t) this.spent.delete(k)
  }

  /** The canonical resource URI of an endpoint (RFC 8707): the origin and the path, no trailing slash. */
  resource(endpoint: EndpointPath): string {
    return `${this.o.origin()}${endpoint}`
  }

  /** The WWW-Authenticate challenge for an endpoint (RFC 9728 section 5.1, RFC 6750). */
  challenge(endpoint: EndpointPath, error?: string): string {
    const scope = ENDPOINTS[endpoint].scopes.join(' ')
    return `Bearer${error ? ` error="${error}",` : ''} resource_metadata="${this.o.origin()}/.well-known/oauth-protected-resource${endpoint}", scope="${scope}"`
  }

  /** Answers the well-known documents and /oauth/*; false for any other path. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname
    const method = req.method ?? 'GET'
    const wellKnown = path.startsWith('/.well-known/oauth-')
    if (!wellKnown && !path.startsWith('/oauth/')) return false
    try {
      if (wellKnown) {
        cors(res)
        if (method === 'OPTIONS') return res.writeHead(204).end(), true
        if (method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' }), true
        return this.metadata(res, path)
      }
      if (method === 'OPTIONS') {
        cors(res)
        return res.writeHead(204).end(), true
      }
      if (path === '/oauth/register' && method === 'POST') return await this.register(req, res), true
      if (path === '/oauth/token' && method === 'POST') return await this.token(req, res), true
      if (path === '/oauth/revoke' && method === 'POST') return await this.revoke(req, res), true
      if (path === '/oauth/authorize' && method === 'GET') return await this.authorize(req, res, url), true
      if (path === '/oauth/signin' && method === 'POST') return await this.signin(req, res), true
      if (path === '/oauth/consent' && method === 'POST') return await this.consent(req, res), true
      if (path === '/oauth/connections' && method === 'GET') return await this.connections(req, res), true
      if (path === '/oauth/connections/revoke' && method === 'POST') return await this.disconnect(req, res), true
      return sendJson(res, 404, { error: 'not found' }), true
    } catch (error) {
      if (error instanceof OAuthError) {
        if (path === '/oauth/register') cors(res)
        oauthError(res, error.status, error.code, error.message)
      } else if (!res.headersSent) sendJson(res, 500, { error: 'something went wrong on the relay' })
      else res.destroy()
      return true
    }
  }

  private metadata(res: ServerResponse, path: string): boolean {
    const origin = this.o.origin()
    res.setHeader('Cache-Control', 'public, max-age=60')
    if (path === '/.well-known/oauth-authorization-server') {
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: [...SCOPES],
        authorization_response_iss_parameter_supported: true,
        service_documentation: 'https://modelcontextprotocol.io/specification/latest/basic/authorization',
      })
      return true
    }
    const base = '/.well-known/oauth-protected-resource'
    const endpoint = path === base ? '/mcp' : path.startsWith(`${base}/`) ? path.slice(base.length) : undefined
    if (!endpoint || !(endpoint in ENDPOINTS)) {
      sendJson(res, 404, { error: 'not found' })
      return true
    }
    const ep = endpoint as EndpointPath
    sendJson(res, 200, {
      resource: this.resource(ep),
      authorization_servers: [origin],
      scopes_supported: ENDPOINTS[ep].scopes,
      bearer_methods_supported: ['header'],
      resource_name: ep === '/mcp' ? 'FormREC relay' : 'FormREC on the owner\'s computer (through the relay)',
      resource_documentation: `${origin}/oauth/connections`,
    })
    return true
  }

  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    cors(res)
    if (!this.o.auth.access.allow(`reg:${this.o.clientIp(req)}`, 50)) throw new OAuthError(429, 'temporarily_unavailable', 'too many registrations; wait a minute')
    const parsed = Registration.safeParse(await readJson(req))
    if (!parsed.success) throw new OAuthError(400, 'invalid_client_metadata', parsed.error.issues.slice(0, 2).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
    const body = parsed.data
    if (!body.redirect_uris.every(validRedirect)) throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uris must be https, http on localhost, or an application scheme, without a fragment')
    const grants = (body.grant_types ?? ['authorization_code']).filter((g) => g === 'authorization_code' || g === 'refresh_token')
    if (!grants.includes('authorization_code')) throw new OAuthError(400, 'invalid_client_metadata', 'grant_types must include authorization_code')
    const client = await this.o.store.registerClient({ name: body.client_name.replace(/[\u0000-\u001f\u007f]/g, ' '), redirectUris: [...new Set(body.redirect_uris)] })
    res.setHeader('Cache-Control', 'no-store')
    sendJson(res, 201, {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: body.scope,
    })
  }

  // ---- the approval -------------------------------------------------------------------------------------------

  private redirectBack(res: ServerResponse, redirectUri: string, params: Record<string, string | undefined>): void {
    const to = new URL(redirectUri)
    for (const [k, v] of Object.entries(params)) if (v !== undefined) to.searchParams.set(k, v)
    to.searchParams.set('iss', this.o.origin())
    res.writeHead(302, { Location: to.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end()
  }

  private async page(res: ServerResponse, status: number, title: string, body: string): Promise<void> {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'")
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    const html = fill(await loadTemplate(this.o.auth.webDir), { title, description: 'Connect an agent to FormREC' }, body, '/s/')
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
  }

  private notice(res: ServerResponse, status: number, title: string, text: string): Promise<void> {
    return this.page(res, status, title, noticeBody(title, text))
  }

  private async authorize(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    this.sweep()
    const q = url.searchParams
    const known = q.get('req')
    if (known !== null) {
      const p = this.owned(req, known)
      if (!p) return this.notice(res, 400, 'This approval expired', 'Start again from the agent you were connecting.')
      return this.step(req, res, p)
    }
    if (!this.o.auth.access.allow(`authz:${this.o.clientIp(req)}`, 60)) return this.notice(res, 429, 'Too many tries', 'Wait a minute and try again.')
    const client = await this.o.store.client(q.get('client_id') ?? '')
    const redirectUri = q.get('redirect_uri') ?? ''
    // With no trusted client or redirect address nothing may be sent anywhere: the person is told here.
    if (!client || !client.redirectUris.includes(redirectUri)) return this.notice(res, 400, 'This agent is not registered here', 'The agent did not register itself with this relay or used a different return address. Connect it again from the agent.')
    const state = q.get('state') ?? undefined
    const fail = (error: string, description: string): void => this.redirectBack(res, redirectUri, { error, error_description: description, state })
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code')
    const challenge = q.get('code_challenge') ?? ''
    if (!CHALLENGE.test(challenge) || q.get('code_challenge_method') !== 'S256') return fail('invalid_request', 'PKCE is required: code_challenge with code_challenge_method=S256')
    const wanted = q.get('resource')
    const endpoint = wanted === null ? '/mcp' : (Object.keys(ENDPOINTS) as EndpointPath[]).find((e) => this.resource(e) === wanted.replace(/\/+$/, ''))
    if (!endpoint) return fail('invalid_target', 'resource must be this relay\'s MCP endpoint')
    const asked = (q.get('scope') ?? '').split(/\s+/).filter(Boolean)
    const allowed = ENDPOINTS[endpoint].scopes
    if (!asked.every((s) => (allowed as string[]).includes(s))) return fail('invalid_scope', `scope for ${endpoint} may be ${allowed.join(' ')}`)
    const id = randomBytes(16).toString('base64url')
    const pending: Pending = { id, clientId: client.clientId, clientName: client.name, redirectUri, challenge, state, scope: asked.length ? (asked as Scope[]) : [...allowed], endpoint, expires: this.now() + PENDING_TTL_MS }
    if (this.pending.size > 2000) this.pending.clear()
    this.pending.set(id, pending)
    const secure = this.o.origin().startsWith('https://') ? '; Secure' : ''
    res.setHeader('Set-Cookie', `${PENDING_COOKIE}=${id}; Path=/oauth; Max-Age=600; HttpOnly; SameSite=Strict${secure}`)
    return this.step(req, res, pending)
  }

  /** The pending approval this browser began, or undefined. */
  private owned(req: IncomingMessage, id: string): Pending | undefined {
    const p = this.pending.get(id)
    const cookie = /(?:^|;\s*)frs_oauth=([A-Za-z0-9_-]{22})/.exec(req.headers.cookie ?? '')?.[1]
    if (!p || p.expires <= this.now() || !cookie || !equal(cookie, id)) return undefined
    return p
  }

  /** Whether an address may approve this pending request: anyone for /mcp, only the owner for the bridge. */
  private async refusal(p: Pending, viewer: SignedInViewer): Promise<string | undefined> {
    if (p.endpoint !== '/mcp/bridge') return undefined
    const bridge = await this.o.bridge.config()
    if (!bridge.enabled) return 'The owner has not turned the bridge on in FormREC, Settings, Agents.'
    if (!bridge.ownerEmail || viewer.email !== bridge.ownerEmail) return 'Only the owner of this relay can reach the computer through it.'
    return undefined
  }

  private async step(req: IncomingMessage, res: ServerResponse, p: Pending): Promise<void> {
    const viewer = await viewerFrom(this.o.auth, req)
    const back = `/oauth/authorize?req=${p.id}`
    if (!viewer) return this.page(res, 200, 'Connect an agent', this.signInBody(p, await signInOptions(this.o.auth, back), back))
    const why = await this.refusal(p, viewer)
    if (why) return this.notice(res, 403, 'This agent cannot connect', why)
    const host = new URL(p.redirectUri).host || new URL(p.redirectUri).protocol
    const what = ENDPOINTS[p.endpoint].label
    const writes = p.scope.includes('formrec.write')
    const detail = p.endpoint === '/mcp/bridge'
      ? 'It will be able to use every FormREC tool on your computer while FormREC is open and connected to this relay, including recording and deleting.'
      : `It will be able to list and read ${what}${writes ? ', and add comments and reactions as you' : ''}. It sees only what you could open yourself.`
    return this.page(res, 200, 'Connect an agent', `<div class="sv-gate" data-oauth="consent">
<div class="sv-gate-card">
<h1 class="sv-gate-title">Connect ${esc(p.clientName)}?</h1>
<p class="sv-gate-text"><strong>${esc(p.clientName)}</strong> (returns to <code>${esc(host)}</code>) asks to use ${esc(what)} as <strong>${esc(viewer.email)}</strong>. ${esc(detail)}</p>
<form class="sv-form" method="post" action="/oauth/consent"><input type="hidden" name="req" value="${esc(p.id)}"><button class="sv-btn is-primary" type="submit" name="decision" value="approve" data-oauth="approve">Allow</button><button class="sv-btn" type="submit" name="decision" value="deny" data-oauth="deny">Cancel</button></form>
<p class="sv-gate-note">You can end this any time from the relay's connections page or FormREC, Settings, Agents.</p>
</div>
</div>`)
  }

  private signInBody(p: Pending, options: Awaited<ReturnType<typeof signInOptions>>, back: string): string {
    const email = options.email
      ? `<form class="sv-form" method="post" action="/oauth/signin" data-oauth="email"><input type="hidden" name="req" value="${esc(p.id)}"><label class="sv-label">Email<input class="sv-input" name="email" type="email" autocomplete="email" required maxlength="254"></label><button class="sv-btn is-primary" type="submit">Email me a link</button></form>`
      : ''
    const providers = options.providers.map((o) => `<a class="sv-btn sv-provider" data-oauth-provider="${esc(o.id)}" href="/s-api/auth/oidc/${esc(o.id)}/start?return=${encodeURIComponent(back)}">Continue with ${esc(o.name)}</a>`).join('')
    const none = !email && !providers ? '<p class="sv-gate-text">Signing in is not set up on this relay yet. The owner can set it up in FormREC, Settings, Viewer sign-in.</p>' : ''
    return `<div class="sv-gate" data-oauth="signin">
<div class="sv-gate-card">
<h1 class="sv-gate-title">Connect ${esc(p.clientName)}</h1>
<p class="sv-gate-text">Sign in to this relay to let the agent use the recordings shared with you.</p>
${email}${providers ? `<div class="sv-providers">${providers}</div>` : ''}${none}
</div>
</div>`
  }

  private async signin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' })
    const form = await readForm(req)
    const p = this.owned(req, form.get('req') ?? '')
    if (!p) return this.notice(res, 400, 'This approval expired', 'Start again from the agent you were connecting.')
    const email = (form.get('email') ?? '').trim().toLowerCase()
    if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) || email.length > 254) return this.notice(res, 400, 'That is not an email address', 'Go back and enter the address you use for FormREC.')
    const back = safeReturn(`/oauth/authorize?req=${p.id}`)
    const out = await sendSignInLink(this.o.auth, this.o.origin(), this.o.clientIp(req), email, back, async (address) => {
      const bridge = await this.o.bridge.config()
      return bridge.ownerEmail !== '' && bridge.ownerEmail === address
    })
    if (out.status === 200) return this.notice(res, 200, 'Check your email', 'If this address may use this relay, a sign-in link is on its way. It works once, for 15 minutes; opening it brings you back here.')
    return this.notice(res, out.status, 'Sign-in did not start', String(out.body['error'] ?? 'Try again in a moment.'))
  }

  private async consent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' })
    const form = await readForm(req)
    const id = form.get('req') ?? ''
    const p = this.owned(req, id)
    if (!p) return this.notice(res, 400, 'This approval expired', 'Start again from the agent you were connecting.')
    this.pending.delete(id)
    const viewer = await viewerFrom(this.o.auth, req)
    if (!viewer) return this.notice(res, 401, 'Sign in first', 'Your sign-in ended. Start again from the agent.')
    if (form.get('decision') !== 'approve') return this.redirectBack(res, p.redirectUri, { error: 'access_denied', error_description: 'the person did not allow it', state: p.state })
    const why = await this.refusal(p, viewer)
    if (why) return this.notice(res, 403, 'This agent cannot connect', why)
    const code = `frm_ac_${randomBytes(32).toString('base64url')}`
    this.codes.set(hashCode(code), { pending: p, email: viewer.email, expires: this.now() + CODE_TTL_MS })
    res.setHeader('Set-Cookie', `${PENDING_COOKIE}=; Path=/oauth; Max-Age=0; HttpOnly; SameSite=Strict`)
    return this.redirectBack(res, p.redirectUri, { code, state: p.state })
  }

  // ---- tokens -------------------------------------------------------------------------------------------------

  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    cors(res)
    this.sweep()
    if (!this.o.auth.access.allow(`token:${this.o.clientIp(req)}`, 60)) throw new OAuthError(429, 'temporarily_unavailable', 'too many tries; wait a minute')
    const form = await readForm(req)
    const clientId = form.get('client_id') ?? ''
    const client = await this.o.store.client(clientId)
    if (!client) throw new OAuthError(401, 'invalid_client', 'unknown client_id')
    const type = form.get('grant_type')
    if (type === 'authorization_code') return this.exchange(res, form, clientId)
    if (type === 'refresh_token') {
      const issued = await this.o.store.refresh(form.get('refresh_token') ?? '', clientId)
      return this.tokens(res, issued)
    }
    throw new OAuthError(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
  }

  private async exchange(res: ServerResponse, form: URLSearchParams, clientId: string): Promise<void> {
    const code = form.get('code') ?? ''
    const key = hashCode(code)
    const used = this.spent.get(key)
    if (used) {
      await this.o.store.revoke(used.grantId)
      throw new OAuthError(400, 'invalid_grant', 'the code was already used; the grant is ended')
    }
    const entry = this.codes.get(key)
    this.codes.delete(key)
    if (!entry || entry.expires <= this.now() || entry.pending.clientId !== clientId) throw new OAuthError(400, 'invalid_grant', 'the code is not valid')
    if ((form.get('redirect_uri') ?? '') !== entry.pending.redirectUri) throw new OAuthError(400, 'invalid_grant', 'redirect_uri does not match the authorization request')
    const verifier = form.get('code_verifier') ?? ''
    if (!VERIFIER.test(verifier) || !equal(s256(verifier), entry.pending.challenge)) throw new OAuthError(400, 'invalid_grant', 'code_verifier does not match the code_challenge')
    const resource = this.resource(entry.pending.endpoint)
    const asked = form.get('resource')
    if (asked !== null && asked.replace(/\/+$/, '') !== resource) throw new OAuthError(400, 'invalid_target', 'resource does not match the authorization request')
    const issued = await this.o.store.createGrant({ clientId, email: entry.email, scope: entry.pending.scope, resource })
    this.spent.set(key, { grantId: issued.grantId, until: this.now() + PENDING_TTL_MS })
    return this.tokens(res, issued)
  }

  private tokens(res: ServerResponse, t: { accessToken: string; refreshToken: string; expiresIn: number; scope: Scope[] }): void {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Pragma', 'no-cache')
    sendJson(res, 200, { access_token: t.accessToken, token_type: 'Bearer', expires_in: t.expiresIn, refresh_token: t.refreshToken, scope: t.scope.join(' ') })
  }

  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    cors(res)
    const form = await readForm(req)
    const token = form.get('token')
    if (token) await this.o.store.revokeToken(token, form.get('client_id') ?? undefined)
    res.setHeader('Cache-Control', 'no-store')
    res.writeHead(200).end()
  }

  // ---- the person's list of connected agents -----------------------------------------------------------------

  private async connections(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const viewer = await viewerFrom(this.o.auth, req)
    if (!viewer) {
      const options = await signInOptions(this.o.auth, '/oauth/connections')
      const providers = options.providers.map((o) => `<a class="sv-btn sv-provider" href="/s-api/auth/oidc/${esc(o.id)}/start?return=${encodeURIComponent('/oauth/connections')}">Continue with ${esc(o.name)}</a>`).join('')
      return this.page(res, 200, 'Connected agents', `<div class="sv-gate" data-oauth="connections-signin"><div class="sv-gate-card"><h1 class="sv-gate-title">Connected agents</h1><p class="sv-gate-text">Sign in to see and end the agents connected as you. ${options.email ? 'Open the sign-in page of a recording shared with you to get an email link, then come back here.' : ''}</p>${providers}</div></div>`)
    }
    const rows = (await this.o.store.grants({ email: viewer.email })).map((g) => `<li class="sv-row" data-oauth-grant="${esc(g.grantId)}"><span class="sv-row-text">${esc(g.clientName)} (${esc(g.scope.join(' '))}), connected ${esc(g.createdAt.slice(0, 10))}</span><form method="post" action="/oauth/connections/revoke"><input type="hidden" name="grant" value="${esc(g.grantId)}"><button class="sv-btn" type="submit" data-oauth="revoke">Revoke</button></form></li>`).join('')
    return this.page(res, 200, 'Connected agents', `<main class="sv sv-index" data-oauth="connections"><header class="sv-head"><div class="sv-titles"><h1 class="sv-title">Connected agents</h1><p class="sv-meta">Signed in as ${esc(viewer.email)}</p></div></header><section class="sv-section"><ol class="sv-list sv-box">${rows || '<li class="sv-row"><span class="sv-row-text">No agents are connected.</span></li>'}</ol></section></main>`)
  }

  private async disconnect(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' })
    const viewer = await viewerFrom(this.o.auth, req)
    if (!viewer) return this.notice(res, 401, 'Sign in first', 'Your sign-in ended.')
    const form = await readForm(req)
    await this.o.store.revoke(form.get('grant') ?? '', { email: viewer.email })
    res.writeHead(303, { Location: '/oauth/connections', 'Cache-Control': 'no-store' }).end()
  }
}

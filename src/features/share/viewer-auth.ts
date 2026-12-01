/**
 * Viewer accounts on every share server (R3-03, R3-14, R4-30, R3-07, R4-32): the LAN listener, the tunnel's public
 * origin and the relay all answer through handleShareRequest, which hands /s-api/auth/ to handleAuth here.
 *   POST /s-api/auth/email                 { email, return }  an email link (single use, 15 minutes, hashed at rest)
 *   GET  /s-api/auth/magic/:token          starts the session and goes back to the page
 *   GET  /s-api/auth/oidc/:provider/start?return=       authorization code flow with PKCE, state and nonce
 *   GET  /s-api/auth/oidc/:provider/callback            the provider comes back here (oidc.ts checks the ID token)
 *   GET  /s-api/auth/sso?email=&return=    { sso, start?, enforced? } the domain's SSO connection for an address (src/features/sso)
 *   GET  /s-api/auth/saml/sso-<id>/metadata   the SP metadata of a verified domain (entity id, Assertion Consumer Service)
 *   GET  /s-api/auth/saml/sso-<id>/login?return=   SAML 2.0 SP-initiated sign-in: an AuthnRequest over the HTTP-Redirect binding
 *   POST /s-api/auth/saml/sso-<id>/acs        the Assertion Consumer Service (HTTP-POST binding, form SAMLResponse and RelayState);
 *                                             the one POST that is not same-origin by nature (listener.ts lets only it and the logout endpoint through).
 *                                             With the connection's IdP-initiated switch on, a response that answers no request (the identity
 *                                             provider's app tile) is accepted here too; with it off it is refused, as the login-CSRF guard
 *                                             (a cookie that must equal RelayState) cannot apply to it
 *   GET|POST /s-api/auth/saml/sso-<id>/slo    SAML single logout, both bindings (sso/saml-logout.ts): a signed LogoutRequest from the identity
 *                                             provider ends those sessions and is answered with a signed LogoutResponse; a LogoutResponse to
 *                                             the request sent at sign-out lands the person back on a safe page
 *   POST /s-api/auth/signout               ends this browser's session; for a SAML session whose provider has a logout address the
 *                                          answer also carries { logout }, the signed LogoutRequest address the page then goes to
 *   GET  /s-api/auth/me                    { viewer, signin } for the page
 * A session is an HttpOnly, Secure, SameSite=Lax cookie (frs_sess) holding a random id; the server keeps only its hash
 * (auth-store.ts) and slides its 30 days at each visit. The email link is only mailed for an address that could open
 * something here, so the form cannot be used to send mail to strangers. Mail is src/mail's own (sendMail, and
 * mailStatus(dataDir).configured) in the data folder of the server that answers: the LAN listener mails from the
 * owner's settings, the relay from the mail settings the owner pushed to it. Not set up, email sign-in answers "email
 * sign-in is not set up" and people shares fall back to the owner-read one-time code.
 * viewerFrom(deps, req) is the one question other features ask: who is signed in on this request.
 * Single sign-on for a team (src/features/sso): a verified domain's connection, OpenID Connect or SAML 2.0, answers at
 * /s-api/auth/oidc/sso-<id>/... or /s-api/auth/saml/sso-<id>/...; a person who comes back is provisioned just in time
 * with the role from the owner's claim or attribute (finishSso, the one function both kinds end in), and with Enforce SSO
 * on, an address at that domain is refused an email link and every other provider.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { mailStatus, sendMail, type MailMessage } from '../../mail/index.js'
import type { Library } from '../../store/library.js'
import { cookie, mayOpen, parseCookies, type Access, type Who } from './access.js'
import { consumeMagic, createSession, endSession, findSession, issueMagic, readAuthSettings, type Provider } from './auth-store.js'
import { authorizationUrl, discover, exchangeCode, KeyCache, OidcError, verifyIdToken, type Discovery, type Fetch } from './oidc.js'
import type { SignInOptions } from './page.js'
import { fill, loadTemplate, noticeBody } from './page.js'
import { listShares, readSettings } from './store.js'
import { pageHeaders, sendHtml } from './listener.js'
import { mayJoin } from './invite.js'
import { completeSso, enforcedFor, ssoForEmail, ssoProviderFor, type SsoConnection } from '../sso/login.js'
import { providerIdFor, readSso } from '../sso/model.js'
import { beginLogin, contextFor, isUnsolicited, readResponse, readUnsolicited, SamlError, spMetadata, type SamlContext, type SamlSessionInfo } from '../sso/saml.js'
import { logoutUrlFor, readLogout, type LogoutMessage } from '../sso/saml-logout.js'
import { SamlStateError, takeLogin } from '../sso/saml-state.js'

export type { MailMessage }
/** What email sign-in needs from src/mail: whether it is set up, and to send one message. */
export interface Mailer {
  ready(dataDir: string): Promise<boolean>
  send(dataDir: string, message: MailMessage): Promise<unknown>
}

/** What viewer sign-in reads from the server it runs in (ListenerDeps has all of it). */
export interface AuthDeps {
  library: Library
  dataDir: string
  webDir: string
  now: () => Date
  access: Access
  /** Test and relay hooks: the fetch used toward OpenID providers, and the mail sender. */
  viewerAuth?: { fetch?: Fetch; mail?: Mailer }
}

/** A signed-in viewer, as other features see them (viewerFrom). */
export interface SignedInViewer {
  email: string
  name: string
  via: 'email' | 'oidc' | 'saml'
  provider?: string
  verifiedAt: string
}

export const SESSION_COOKIE = 'frs_sess'
const STATE_COOKIE = 'frs_oidc'
/** The RelayState of a SAML sign-in in progress. SameSite=None because the identity provider posts back from another site. */
const SAML_COOKIE = 'frs_saml'
const SAML_FORM_LIMIT = 600 * 1024
/** The cookie outlives the server's 30-day sliding expiry (400 days is what browsers allow); the server decides. */
const COOKIE_DAYS = 400
const EmailBody = z.object({
  email: z.string().trim().toLowerCase().max(254).regex(/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/),
  return: z.string().max(300).optional(),
})
const PROVIDER = /^[a-z0-9][a-z0-9-]{0,30}$/

/**
 * Where a sign-in may send the browser back to: this server's front page, one share page, or the relay's agent
 * approval (an authorization request by its id, or the list of connected agents); anything else is "/".
 */
export function safeReturn(value: string | null | undefined): string {
  const v = value ?? ''
  return /^\/(?:(?:(?:v|e|i)\/[A-Za-z0-9_-]{22}(?:\?[A-Za-z0-9_=&.%-]{0,200})?)|s-api\/(?:invite\/[A-Za-z0-9_-]{20,64}|join)|oauth\/authorize\?req=[A-Za-z0-9_-]{22}|oauth\/connections)?$/.test(v) ? v : '/'
}

/** Who is signed in on this request, or undefined. The workspace and engage ask this; sessions slide here. */
export async function viewerFrom(deps: Pick<AuthDeps, 'dataDir' | 'now'>, req: Pick<IncomingMessage, 'headers'>): Promise<SignedInViewer | undefined> {
  const session = await findSession(deps.dataDir, parseCookies(req.headers.cookie)[SESSION_COOKIE], deps.now())
  if (!session) return undefined
  return { email: session.email, name: session.name, via: session.via, ...(session.provider ? { provider: session.provider } : {}), verifiedAt: session.verifiedAt }
}

/** The viewer as the gate sees them. */
export function whoOf(viewer: SignedInViewer | undefined): Who | undefined {
  return viewer ? { email: viewer.email, verified: true, session: true } : undefined
}

interface Pending { provider: string; nonce: string; verifier: string; ret: string; expires: number }
interface State { pending: Map<string, Pending>; discovery: Map<string, { d: Discovery; at: number }>; keys: KeyCache }
const states = new WeakMap<object, State>()

function stateOf(deps: AuthDeps): State {
  let s = states.get(deps.access)
  if (!s) {
    s = { pending: new Map(), discovery: new Map(), keys: new KeyCache() }
    states.set(deps.access, s)
  }
  return s
}

/** src/mail as it is: ready when its status says a way to send is configured (in the data folder of this server). */
const realMailer: Mailer = {
  async ready(dataDir) {
    return (await mailStatus(dataDir)).configured
  },
  send: (dataDir, message) => sendMail(dataDir, message),
}

/** A test passes its own sender; otherwise the mail of this server's own data folder (the relay mails from the relay). */
export function mailer(deps: Pick<AuthDeps, 'viewerAuth'>): Mailer | undefined {
  return deps.viewerAuth && 'mail' in deps.viewerAuth ? deps.viewerAuth.mail : realMailer
}

async function mailReady(deps: AuthDeps): Promise<boolean> {
  const m = mailer(deps)
  return Boolean(m) && (await m!.ready(deps.dataDir).catch(() => false))
}

/** Whether mail is set up in this data folder (the owner's Settings shows it next to the email-link switch). */
export async function mailIsSetUp(dataDir: string): Promise<boolean> {
  return realMailer.ready(dataDir).catch(() => false)
}

/** The ways to sign in on this server now (what the page offers); empty when neither is set up. */
export async function signInOptions(deps: AuthDeps, returnTo = '/'): Promise<SignInOptions> {
  const settings = await readAuthSettings(deps.dataDir)
  return {
    email: settings.email.enabled && (await mailReady(deps)),
    providers: settings.providers.map((p) => ({ id: p.id, name: p.name })),
    returnTo: safeReturn(returnTo),
  }
}

const sessionCookie = (id: string): string => cookie(SESSION_COOKIE, id, COOKIE_DAYS)
const clearCookie = (name: string): string => `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`

export function nameFromEmail(email: string): string {
  const local = (email.split('@')[0] ?? 'viewer').replace(/[._-]+/g, ' ').trim()
  return (local.replace(/\b\w/g, (c) => c.toUpperCase()) || 'Viewer').slice(0, 80)
}

async function notice(deps: AuthDeps, res: ServerResponse, status: number, title: string, text: string): Promise<void> {
  pageHeaders(res, 'network')
  sendHtml(res, status, fill(await loadTemplate(deps.webDir), { title, description: text }, noticeBody(title, text), '/s/'))
}

function redirect(res: ServerResponse, to: string, status = 302): void {
  res.writeHead(status, { Location: to, 'Cache-Control': 'no-store' }).end()
}

/** Whether this address could open anything on this server, so a link is only mailed to people who matter here. */
async function mayHaveAccess(deps: AuthDeps, email: string): Promise<boolean> {
  const settings = await readSettings(deps.dataDir)
  for (const { recordingId, share } of await listShares(deps.library)) if (mayOpen(share, settings, email, recordingId)) return true
  // An invitation, a pending join and a domain that lets people join also make an address worth a sign-in link.
  if (await mayJoin(deps.dataDir, email)) return true
  return false
}

/** Answers /s-api/auth/...; `origin` is the https origin people reached this server at (links and redirects use it). */
export async function handleAuth(deps: AuthDeps, origin: string, ip: string, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, method: string): Promise<void> {
  const [, , action, a, b] = parts
  if (action === 'email' && parts.length === 3 && method === 'POST') return emailStart(deps, origin, ip, req, res)
  if (action === 'magic' && parts.length === 4 && method === 'GET') return magic(deps, res, a!)
  if (action === 'oidc' && parts.length === 5 && method === 'GET' && b === 'start') return oidcStart(deps, origin, ip, res, a!, url)
  if (action === 'oidc' && parts.length === 5 && method === 'GET' && b === 'callback') return oidcCallback(deps, origin, req, res, a!, url)
  if (action === 'saml' && parts.length === 5 && a && method === 'GET' && b === 'metadata') return samlMetadata(deps, origin, res, a)
  if (action === 'saml' && parts.length === 5 && a && method === 'GET' && b === 'login') return samlLogin(deps, origin, ip, res, a, url)
  if (action === 'saml' && parts.length === 5 && a && method === 'POST' && b === 'acs') return samlAcs(deps, origin, ip, req, res, a)
  if (action === 'saml' && parts.length === 5 && a && (method === 'GET' || method === 'POST') && b === 'slo') return samlSlo(deps, origin, ip, req, res, a, method)
  if (action === 'sso' && parts.length === 3 && method === 'GET') return ssoLookup(deps, origin, ip, res, url)
  if (action === 'signout' && parts.length === 3 && method === 'POST') return signOut(deps, origin, req, res)
  if (action === 'me' && parts.length === 3 && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store')
    const options = await signInOptions(deps, url.searchParams.get('return') ?? '/')
    return sendJson(res, 200, { viewer: (await viewerFrom(deps, req)) ?? null, signin: { email: options.email, providers: options.providers } })
  }
  return sendJson(res, 404, { error: 'not found' })
}

/** Where an address signs in through its domain's SSO, if its domain has a verified connection. */
async function ssoLookup(deps: AuthDeps, origin: string, ip: string, res: ServerResponse, url: URL): Promise<void> {
  if (!deps.access.allow(`sso:${ip}`, 30)) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  const email = (url.searchParams.get('email') ?? '').trim().toLowerCase().slice(0, 254)
  const conn = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) ? await ssoForEmail(deps.dataDir, email) : undefined
  res.setHeader('Cache-Control', 'no-store')
  if (!conn) return sendJson(res, 200, { sso: false })
  return sendJson(res, 200, { sso: true, name: conn.name, kind: conn.kind, start: ssoStart(origin, conn, url.searchParams.get('return')), enforced: conn.enforce })
}

/** Where a sign-in through the connection begins: OpenID Connect's start or SAML's login. */
const ssoStart = (origin: string, conn: SsoConnection, ret: string | null | undefined): string =>
  `${origin}/s-api/auth/${conn.kind === 'saml' ? 'saml' : 'oidc'}/${conn.id}/${conn.kind === 'saml' ? 'login' : 'start'}?return=${encodeURIComponent(safeReturn(ret))}`

async function emailStart(deps: AuthDeps, origin: string, ip: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = EmailBody.parse(await readJsonBody(req, 4096))
  const out = await sendSignInLink(deps, origin, ip, body.email, safeReturn(body.return))
  return sendJson(res, out.status, out.body)
}

/**
 * Mail a sign-in link to an address and say what to answer. Only an address that could open something here is mailed;
 * the relay's agent approval (src/relay/oauth.ts) adds `also` for its own people, such as the owner's address.
 */
export async function sendSignInLink(deps: AuthDeps, origin: string, ip: string, email: string, ret: string, also?: (email: string) => Promise<boolean>): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!deps.access.allow(`mail:${ip}`, 10) || !deps.access.allow(`mail-to:${email}`, 3)) return { status: 429, body: { error: 'too many tries; wait a minute' } }
  const enforced = await enforcedFor(deps.dataDir, email)
  if (enforced) return { status: 403, body: { error: 'Your organization requires single sign-on for this address.', sso: { name: enforced.name, start: ssoStart(origin, enforced, ret) } } }
  const settings = await readAuthSettings(deps.dataDir)
  const mail = await mailer(deps)
  if (!settings.email.enabled || !mail || !(await mail.ready(deps.dataDir).catch(() => false))) {
    return { status: 503, body: { error: 'email sign-in is not set up', fallback: 'code' } }
  }
  // The same answer whether or not the address may watch anything here: the page never tells who is on a list.
  const note = 'If this address may watch something here, a sign-in link is on its way. It works once, for 15 minutes.'
  const known = (await mayHaveAccess(deps, email)) || (also ? await also(email) : false)
  if (!known) return { status: 200, body: { ok: true, note } }
  const token = await issueMagic(deps.dataDir, email, ret, deps.now())
  const link = `${origin}/s-api/auth/magic/${token}`
  await mail.send(deps.dataDir, {
    to: [email],
    subject: 'Your FormREC sign-in link',
    text: `Open this link to sign in and watch what was shared with you:\n\n${link}\n\nIt works once and expires in 15 minutes. If you did not ask for it, ignore this message.\n`,
    html: `<p>Open this link to sign in and watch what was shared with you:</p><p><a href="${link}">Sign in to FormREC</a></p><p>It works once and expires in 15 minutes. If you did not ask for it, ignore this message.</p>`,
  }).catch(() => undefined)
  return { status: 200, body: { ok: true, note } }
}

async function magic(deps: AuthDeps, res: ServerResponse, token: string): Promise<void> {
  const used = await consumeMagic(deps.dataDir, token, deps.now())
  if (!used) return notice(deps, res, 410, 'This sign-in link has been used or has expired', 'Sign-in links work once and for 15 minutes. Ask for a new one from the page you were opening.')
  // A link mailed before Enforce SSO was turned on does not get around it.
  if (await enforcedFor(deps.dataDir, used.email)) return notice(deps, res, 403, 'Single sign-on is required', 'Your organization requires single sign-on for this address. Sign in through your company account.')
  const id = await createSession(deps.dataDir, { email: used.email, name: nameFromEmail(used.email), via: 'email' }, deps.now())
  res.setHeader('Set-Cookie', sessionCookie(id))
  return redirect(res, used.return)
}

/** A sign-in provider by id: one the owner set up for viewers, or a verified domain's SSO connection (sso-xxxxxxxx). */
async function providerOf(deps: AuthDeps, id: string): Promise<{ p: Provider; sso?: SsoConnection } | undefined> {
  if (!PROVIDER.test(id)) return undefined
  const sso = await ssoProviderFor(deps.dataDir, id)
  if (sso) return sso.provider ? { p: sso.provider, sso } : undefined
  const p = (await readAuthSettings(deps.dataDir)).providers.find((q) => q.id === id)
  return p ? { p } : undefined
}

async function discovery(deps: AuthDeps, p: Provider): Promise<Discovery> {
  const st = stateOf(deps)
  const known = st.discovery.get(p.issuer)
  if (known && deps.now().getTime() - known.at < 3_600_000) return known.d
  const d = await discover(deps.viewerAuth?.fetch ?? fetch, p.issuer)
  st.discovery.set(p.issuer, { d, at: deps.now().getTime() })
  return d
}

async function oidcStart(deps: AuthDeps, origin: string, ip: string, res: ServerResponse, id: string, url: URL): Promise<void> {
  const p = (await providerOf(deps, id))?.p
  if (!p) return notice(deps, res, 404, 'Sign-in is not available', 'This sign-in method is not set up on this server.')
  if (!deps.access.allow(`oidc:${ip}`, 30)) return notice(deps, res, 429, 'Too many tries', 'Wait a minute and try again.')
  let request
  try {
    request = authorizationUrl(await discovery(deps, p), p, `${origin}/s-api/auth/oidc/${p.id}/callback`)
  } catch (error) {
    return notice(deps, res, 502, 'The sign-in provider could not be reached', error instanceof OidcError ? error.message : 'Try again in a moment.')
  }
  const st = stateOf(deps)
  const now = deps.now().getTime()
  for (const [key, v] of st.pending) if (v.expires <= now) st.pending.delete(key)
  if (st.pending.size > 2000) st.pending.clear()
  st.pending.set(request.state, { provider: p.id, nonce: request.nonce, verifier: request.verifier, ret: safeReturn(url.searchParams.get('return')), expires: now + 10 * 60_000 })
  // The state is also in a cookie, so only the browser that began the sign-in can finish it.
  res.setHeader('Set-Cookie', `${STATE_COOKIE}=${request.state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`)
  return redirect(res, request.url)
}

async function oidcCallback(deps: AuthDeps, origin: string, req: IncomingMessage, res: ServerResponse, id: string, url: URL): Promise<void> {
  const st = stateOf(deps)
  const state = url.searchParams.get('state') ?? ''
  const pending = st.pending.get(state)
  st.pending.delete(state)
  res.setHeader('Set-Cookie', clearCookie(STATE_COOKIE))
  const found = await providerOf(deps, id)
  const p = found?.p
  if (!p || !pending || pending.provider !== p.id || pending.expires <= deps.now().getTime() || parseCookies(req.headers.cookie)[STATE_COOKIE] !== state) {
    return notice(deps, res, 400, 'That sign-in did not match', 'Start again from the page you were opening.')
  }
  const code = url.searchParams.get('code')
  if (url.searchParams.get('error') || !code) return notice(deps, res, 403, 'The provider did not sign you in', 'The sign-in was cancelled or refused.')
  try {
    const fetcher = deps.viewerAuth?.fetch ?? fetch
    const d = await discovery(deps, p)
    const token = await exchangeCode(fetcher, d, p, `${origin}/s-api/auth/oidc/${p.id}/callback`, code, pending.verifier)
    const who = await verifyIdToken(token, { fetcher, keys: st.keys, discovery: d, provider: p, nonce: pending.nonce, now: deps.now().getTime() })
    let sid: string
    if (found?.sso) {
      const done = await finishSso(deps, found.sso, { email: who.email, name: who.name, claims: who.claims }, 'oidc')
      if (!done.ok) return notice(deps, res, 403, 'Single sign-on could not let you in', done.text)
      sid = done.sid
    } else if (await enforcedFor(deps.dataDir, who.email)) {
      return notice(deps, res, 403, 'Single sign-on is required', 'Your organization requires single sign-on for this address. Sign in through your company account.')
    } else {
      sid = await createSession(deps.dataDir, { email: who.email, name: who.name, via: 'oidc', provider: p.id }, deps.now())
    }
    res.setHeader('Set-Cookie', [clearCookie(STATE_COOKIE), sessionCookie(sid)])
    return redirect(res, pending.ret)
  } catch (error) {
    return notice(deps, res, 403, 'The provider did not sign you in', error instanceof OidcError ? error.message : 'Try again in a moment.')
  }
}

/**
 * Where both kinds of SSO sign-in end, once the identity is known and verified (the ID token by oidc.ts, the assertion by
 * sso/saml.ts): the domain's own IdP provisions just in time (people the workspace deactivated stay out), Domain Capture
 * and the role come from sso/login.ts, then the session is made. The same code for OpenID Connect and SAML.
 */
async function finishSso(deps: AuthDeps, conn: SsoConnection, who: { email: string; name: string; claims?: Record<string, unknown> }, via: 'oidc' | 'saml', saml?: SamlSessionInfo): Promise<{ ok: true; sid: string } | { ok: false; text: string }> {
  const out = await completeSso(deps.dataDir, conn, who, deps.now())
  if (!out.ok) return { ok: false, text: out.reason === 'wrong-domain' ? 'This sign-in is for another email domain.' : out.reason === 'deactivated' ? 'Your account was deactivated. Ask a workspace admin.' : 'Your account is not part of this workspace. Ask a workspace admin.' }
  return { ok: true, sid: await createSession(deps.dataDir, { email: who.email, name: out.person.name, via, provider: conn.id, ...(saml ? { saml } : {}) }, deps.now()) }
}

const samlContext = (deps: AuthDeps, origin: string, conn: SsoConnection): SamlContext => contextFor(deps.dataDir, conn.domain.domain, conn.saml!, origin)

/** The SP metadata of a verified domain, for the identity provider's setup; it holds nothing secret. */
async function samlMetadata(deps: AuthDeps, origin: string, res: ServerResponse, id: string): Promise<void> {
  const domain = (await readSso(deps.dataDir)).domains.find((d) => d.status === 'verified' && providerIdFor(d.domain) === id)
  if (!domain) return sendJson(res, 404, { error: 'not found' })
  res.writeHead(200, { 'Content-Type': 'application/samlmetadata+xml; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(await spMetadata(deps.dataDir, origin, domain.domain))
}

/** SP-initiated sign-in: the browser goes to the identity provider with an AuthnRequest (HTTP-Redirect binding). */
async function samlLogin(deps: AuthDeps, origin: string, ip: string, res: ServerResponse, id: string, url: URL): Promise<void> {
  const conn = await ssoProviderFor(deps.dataDir, id)
  if (!conn?.saml) return notice(deps, res, 404, 'Sign-in is not available', 'This sign-in method is not set up on this server.')
  if (!deps.access.allow(`saml:${ip}`, 60)) return notice(deps, res, 429, 'Too many tries', 'Wait a minute and try again.')
  let login: Awaited<ReturnType<typeof beginLogin>>
  try {
    login = await beginLogin(samlContext(deps, origin, conn), safeReturn(url.searchParams.get('return')), () => deps.now().getTime())
  } catch (error) {
    if (error instanceof SamlStateError) return samlPaused(deps, res, error)
    throw error
  }
  // The RelayState is also in a cookie, so only the browser that began the sign-in can finish it.
  res.setHeader('Set-Cookie', `${SAML_COOKIE}=${login.relayState}; Path=/s-api/auth/saml; Max-Age=300; HttpOnly; Secure; SameSite=None`)
  return redirect(res, login.url)
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] ?? '')) {
    req.resume()
    return undefined
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > SAML_FORM_LIMIT) {
      req.resume()
      return undefined
    }
    chunks.push(chunk as Buffer)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

/** The Assertion Consumer Service: the identity provider's POST. Any failure is a clear page and no session. */
async function samlAcs(deps: AuthDeps, origin: string, ip: string, req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  res.setHeader('Set-Cookie', clearSamlCookie)
  const conn = await ssoProviderFor(deps.dataDir, id)
  if (!conn?.saml) return notice(deps, res, 404, 'Sign-in is not available', 'This sign-in method is not set up on this server.')
  if (!deps.access.allow(`saml-acs:${ip}`, 120)) return notice(deps, res, 429, 'Too many tries', 'Wait a minute and try again.')
  const form = await readForm(req)
  const relayState = form?.get('RelayState') ?? ''
  const response = form?.get('SAMLResponse') ?? ''
  if (!response) return notice(deps, res, 400, 'That sign-in did not match', 'No SAML response arrived. Start again from the page you were opening.')
  // A sign-in the identity provider started (an app tile) has no request of ours to answer and no cookie to match; it is
  // taken only when the owner turned that on for this connection, and only if it answers no request at all.
  if (conn.saml.idpInitiated && (await isUnsolicited(response))) return samlUnsolicited(deps, origin, res, conn, response, relayState)
  if (!relayState || parseCookies(req.headers.cookie)[SAML_COOKIE] !== relayState) return notice(deps, res, 400, 'That sign-in did not match', 'Start again from the page you were opening, in the same browser. Sign-in that starts at the identity provider is not accepted.')
  let login: Awaited<ReturnType<typeof takeLogin>>
  try {
    login = await takeLogin(deps.dataDir, () => deps.now().getTime(), relayState, conn.domain.domain)
  } catch (error) {
    if (error instanceof SamlStateError) return samlPaused(deps, res, error)
    throw error
  }
  if (!login) return notice(deps, res, 400, 'That sign-in did not match', 'The sign-in expired or was already used. Start again from the page you were opening.')
  try {
    const who = await readResponse(samlContext(deps, origin, conn), response)
    if (who.requestId !== login.requestId) throw new SamlError('the response answers another sign-in than the one this browser started')
    const done = await finishSso(deps, conn, { email: who.email, name: who.name, claims: who.attributes }, 'saml', who.session)
    if (!done.ok) return notice(deps, res, 403, 'Single sign-on could not let you in', done.text)
    res.setHeader('Set-Cookie', [clearSamlCookie, sessionCookie(done.sid)])
    return redirect(res, login.ret, 303)
  } catch (error) {
    if (error instanceof SamlStateError) return samlPaused(deps, res, error)
    if (!(error instanceof SamlError)) throw error
    return notice(deps, res, 403, 'The identity provider did not sign you in', `The response was refused: ${error.message}.`)
  }
}

/**
 * Sign-in started at the identity provider. Every check of the SP-initiated path applies to the signed assertion (saml.ts);
 * what cannot apply is the cookie that ties the response to the browser that began it, which is why the owner turns this
 * on per connection. RelayState, when present, is taken only as a path on this server (safeReturn); anything else is ignored.
 */
async function samlUnsolicited(deps: AuthDeps, origin: string, res: ServerResponse, conn: SsoConnection, response: string, relayState: string): Promise<void> {
  try {
    const who = await readUnsolicited(samlContext(deps, origin, conn), response)
    const done = await finishSso(deps, conn, { email: who.email, name: who.name, claims: who.attributes }, 'saml', who.session)
    if (!done.ok) return notice(deps, res, 403, 'Single sign-on could not let you in', done.text)
    res.setHeader('Set-Cookie', [clearSamlCookie, sessionCookie(done.sid)])
    return redirect(res, safeReturn(relayState), 303)
  } catch (error) {
    if (error instanceof SamlStateError) return samlPaused(deps, res, error)
    if (!(error instanceof SamlError)) throw error
    return notice(deps, res, 403, 'The identity provider did not sign you in', `The response was refused: ${error.message}.`)
  }
}

const clearSamlCookie = `${SAML_COOKIE}=; Path=/s-api/auth/saml; Max-Age=0; HttpOnly; Secure; SameSite=None`

/**
 * The sign-in records cannot be read (saml-state.ts): no one is let in, or signed out, by SAML until the owner repairs or
 * removes the file, which the server's log names. The person sees why, never the file's path.
 */
function samlPaused(deps: AuthDeps, res: ServerResponse, error: SamlStateError): Promise<void> {
  process.stderr.write(`formrec relay: SAML sign-in refused: ${error.message}\n`)
  return notice(deps, res, 503, 'Single sign-on is paused', 'This server cannot read its sign-in records, so it lets no one in by single sign-on until its owner repairs them. Try again later, or tell the owner.')
}

/** The page text for a logout message that was refused: what was wrong, never the XML. */
const refusedLogout = (error: SamlError): string => `The logout message was refused: ${error.message}.`

/** The message at the single logout endpoint, from the binding it arrived by. */
async function logoutMessage(req: IncomingMessage, method: string): Promise<LogoutMessage | undefined> {
  // The Redirect binding signs the query string as sent (bindings 3.4.4.1), so it is read from the request line, not from a parsed URL.
  const query = (req.url ?? '').split('?').slice(1).join('?')
  if (method === 'GET') return query ? { binding: 'redirect', query } : undefined
  const form = await readForm(req)
  return form ? { binding: 'post', form } : undefined
}

/**
 * SAML single logout (sso/saml-logout.ts): the identity provider's signed LogoutRequest ends the sessions it names and is
 * answered with a signed LogoutResponse (a redirect to the provider); its LogoutResponse to the request sent at sign-out
 * brings the person back to a safe page. Anything unsigned, stale, replayed or unknown changes nothing.
 */
async function samlSlo(deps: AuthDeps, origin: string, ip: string, req: IncomingMessage, res: ServerResponse, id: string, method: string): Promise<void> {
  const conn = await ssoProviderFor(deps.dataDir, id)
  if (!conn?.saml) return notice(deps, res, 404, 'Sign-out is not available', 'This sign-in method is not set up on this server.')
  if (!deps.access.allow(`saml-slo:${ip}`, 120)) return notice(deps, res, 429, 'Too many tries', 'Wait a minute and try again.')
  const message = await logoutMessage(req, method)
  if (!message) return notice(deps, res, 400, 'Sign-out did not match', 'No logout message arrived.')
  try {
    const out = await readLogout(samlContext(deps, origin, conn), message, () => deps.now().getTime())
    res.setHeader('Set-Cookie', [clearCookie(SESSION_COOKIE), clearCookie('frs_id')])
    if (out.kind === 'request') {
      if (out.replyUrl) return redirect(res, out.replyUrl, 303)
      return notice(deps, res, 200, 'You are signed out', 'Your identity provider asked to end your sessions here, and they ended.')
    }
    return redirect(res, safeReturn(out.relayState), 303)
  } catch (error) {
    if (error instanceof SamlStateError) return samlPaused(deps, res, error)
    if (!(error instanceof SamlError)) throw error
    return notice(deps, res, 400, 'Sign-out did not match', refusedLogout(error))
  }
}

/**
 * End this browser's session. A session that came from a SAML connection whose provider has a single logout address
 * also gets the signed LogoutRequest for it (R4-42): the local session ends first, whatever happens next.
 */
async function signOut(deps: AuthDeps, origin: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const id = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  const session = await findSession(deps.dataDir, id, deps.now())
  await endSession(deps.dataDir, id)
  res.setHeader('Set-Cookie', [clearCookie(SESSION_COOKIE), clearCookie('frs_id')])
  const conn = session?.via === 'saml' && session.saml && session.provider ? await ssoProviderFor(deps.dataDir, session.provider) : undefined
  const logout = conn?.saml && session?.saml ? await logoutUrlFor(samlContext(deps, origin, conn), session.saml, '').catch(() => undefined) : undefined
  return sendJson(res, 200, { ok: true, ...(logout ? { logout } : {}) })
}

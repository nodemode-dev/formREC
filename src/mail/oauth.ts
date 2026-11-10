/**
 * OAuth 2.0 authorization code with PKCE and a loopback redirect, for Gmail and Outlook. The owner brings their own
 * OAuth client (FormRec ships none): a Desktop app client at Google Cloud, an app registration at Microsoft Entra.
 *
 *   Google     authorize  GET  accounts.google.com/o/oauth2/v2/auth  client_id, redirect_uri, response_type=code,
 *                          scope, code_challenge, code_challenge_method=S256, state, access_type=offline,
 *                          prompt=consent (so a refresh token is returned)
 *                          redirect  http://127.0.0.1:<port>/api/mail/oauth/callback (any port is allowed for Desktop clients)
 *              token      POST oauth2.googleapis.com/token  grant_type, code, redirect_uri, client_id, code_verifier,
 *                          client_secret (optional for Desktop clients)
 *              scope      https://www.googleapis.com/auth/gmail.send (and openid email, to learn the address)
 *   Microsoft  authorize  GET  login.microsoftonline.com/<tenant>/oauth2/v2.0/authorize  client_id, response_type=code,
 *                          redirect_uri, response_mode=query, scope, state, code_challenge, code_challenge_method=S256
 *                          redirect  http://localhost:<port>/api/mail/oauth/callback (register http://localhost/... for
 *                          a public client; the port is ignored for localhost)
 *              token      POST login.microsoftonline.com/<tenant>/oauth2/v2.0/token  same fields
 *              scope      https://graph.microsoft.com/Mail.Send offline_access (and openid email)
 *   refresh    POST the token endpoint with grant_type=refresh_token, refresh_token, client_id, client_secret if any.
 *              Microsoft rotates refresh tokens: a new one in the answer replaces the saved one.
 * The state is a random value kept in memory for ten minutes; a callback with another state is refused. Access tokens
 * live in memory only; refresh tokens in <data>/mail/settings.json (0600).
 */
import { createHash, randomBytes } from 'node:crypto'
import { endpoints, httpCall, reasonOf } from './http.js'
import { readMailSettings, updateMailSettings } from './settings.js'

export type OAuthProvider = 'gmail' | 'outlook'

export class OAuthError extends Error {}

export const SCOPES: Record<OAuthProvider, string> = {
  gmail: 'https://www.googleapis.com/auth/gmail.send openid email',
  outlook: 'https://graph.microsoft.com/Mail.Send offline_access openid email',
}

/** The redirect URI FormRec uses for a provider on the port the app listens on. */
export function redirectUri(provider: OAuthProvider, port: number): string {
  return `http://${provider === 'gmail' ? '127.0.0.1' : 'localhost'}:${port}/api/mail/oauth/callback`
}

interface Pending {
  provider: OAuthProvider
  verifier: string
  redirect: string
  dataDir: string
  at: number
}

const TTL = 10 * 60_000
const pending = new Map<string, Pending>()
const b64url = (b: Buffer) => b.toString('base64url')

function tokenUrl(provider: OAuthProvider, tenant: string): string {
  const e = endpoints()
  return provider === 'gmail' ? e.googleToken : `${e.msLogin}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`
}

/** The address to open in the person's browser, and the redirect URI it will come back to. */
export async function startOAuth(dataDir: string, provider: OAuthProvider, port: number, now = Date.now()): Promise<{ url: string; redirectUri: string }> {
  const s = await readMailSettings(dataDir)
  const clientId = provider === 'gmail' ? s.gmail.clientId : s.outlook.clientId
  if (!clientId) throw new OAuthError(`enter the ${provider === 'gmail' ? 'Google' : 'Microsoft'} OAuth client id first (Settings, Email)`)
  for (const [k, p] of pending) if (now - p.at > TTL) pending.delete(k)
  const state = b64url(randomBytes(24))
  const verifier = b64url(randomBytes(32))
  const redirect = redirectUri(provider, port)
  pending.set(state, { provider, verifier, redirect, dataDir, at: now })
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    scope: SCOPES[provider],
    state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  })
  const e = endpoints()
  if (provider === 'gmail') {
    q.set('access_type', 'offline')
    q.set('prompt', 'consent')
    return { url: `${e.googleAuth}?${q}`, redirectUri: redirect }
  }
  q.set('response_mode', 'query')
  return { url: `${e.msLogin}/${encodeURIComponent(s.outlook.tenant)}/oauth2/v2.0/authorize?${q}`, redirectUri: redirect }
}

/** The email claim of an id_token (informational: it came straight from the token endpoint over TLS). */
function emailOfIdToken(idToken: unknown): string {
  if (typeof idToken !== 'string') return ''
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>
    const v = claims['email'] ?? claims['preferred_username']
    return typeof v === 'string' && v.length < 300 ? v : ''
  } catch {
    return ''
  }
}

async function tokenCall(provider: OAuthProvider, form: Record<string, string>, tenant: string): Promise<Record<string, unknown>> {
  const res = await httpCall(provider === 'gmail' ? 'Google' : 'Microsoft', tokenUrl(provider, tenant), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  })
  if (res.status !== 200 || !res.json) {
    throw new OAuthError(`${provider === 'gmail' ? 'Google' : 'Microsoft'} refused the sign-in (${res.status})${reasonOf(res.json) ? `: ${reasonOf(res.json)}` : ''}`)
  }
  return res.json
}

/** The browser came back: check the state, trade the code for tokens, keep the refresh token. */
export async function finishOAuth(query: URLSearchParams): Promise<{ provider: OAuthProvider; email: string }> {
  const state = query.get('state') ?? ''
  const p = pending.get(state)
  pending.delete(state)
  if (!p || Date.now() - p.at > TTL) throw new OAuthError('this sign-in link is not one FormRec started, or it expired; start again from Settings, Email')
  const denied = query.get('error')
  if (denied) throw new OAuthError(`the sign-in was not completed: ${denied.slice(0, 100)}`)
  const code = query.get('code')
  if (!code) throw new OAuthError('the sign-in came back without a code')
  const s = await readMailSettings(p.dataDir)
  const c = p.provider === 'gmail' ? s.gmail : s.outlook
  const tenant = s.outlook.tenant
  const body = await tokenCall(p.provider, {
    grant_type: 'authorization_code', code, redirect_uri: p.redirect, client_id: c.clientId, code_verifier: p.verifier,
    ...(c.clientSecret ? { client_secret: c.clientSecret } : {}),
  }, tenant)
  const refresh = body['refresh_token']
  if (typeof refresh !== 'string' || !refresh) {
    throw new OAuthError(p.provider === 'gmail' ? 'Google returned no refresh token; remove FormRec from your Google account permissions and connect again' : 'Microsoft returned no refresh token; check the offline_access permission')
  }
  const email = emailOfIdToken(body['id_token'])
  await updateMailSettings(p.dataDir, (cur) => ({ ...cur, [p.provider]: { ...cur[p.provider], refreshToken: refresh, email } }))
  const access = body['access_token']
  if (typeof access === 'string') cache.set(`${p.dataDir}:${p.provider}`, { token: access, until: Date.now() + Math.max(0, Number(body['expires_in'] ?? 3000) - 60) * 1000 })
  return { provider: p.provider, email }
}

const cache = new Map<string, { token: string; until: number }>()

/** A valid access token for the provider, refreshed from the saved refresh token when the last one ran out. */
export async function accessToken(dataDir: string, provider: OAuthProvider, now = Date.now()): Promise<string> {
  const key = `${dataDir}:${provider}`
  const hit = cache.get(key)
  if (hit && hit.until > now) return hit.token
  const s = await readMailSettings(dataDir)
  const c = provider === 'gmail' ? s.gmail : s.outlook
  if (!c.refreshToken) throw new OAuthError(`${provider === 'gmail' ? 'Gmail' : 'Outlook'} is not connected; connect it in Settings, Email`)
  const body = await tokenCall(provider, {
    grant_type: 'refresh_token', refresh_token: c.refreshToken, client_id: c.clientId,
    ...(c.clientSecret ? { client_secret: c.clientSecret } : {}),
    ...(provider === 'outlook' ? { scope: SCOPES.outlook } : {}),
  }, s.outlook.tenant)
  const token = body['access_token']
  if (typeof token !== 'string' || !token) throw new OAuthError('the sign-in service sent no access token')
  cache.set(key, { token, until: now + Math.max(0, Number(body['expires_in'] ?? 3000) - 60) * 1000 })
  const rotated = body['refresh_token']
  if (typeof rotated === 'string' && rotated && rotated !== c.refreshToken) {
    await updateMailSettings(dataDir, (cur) => ({ ...cur, [provider]: { ...cur[provider], refreshToken: rotated } }))
  }
  return token
}

/** Drop cached access tokens (the settings changed). */
export function forgetTokens(dataDir: string): void {
  for (const k of [...cache.keys()]) if (k.startsWith(`${dataDir}:`)) cache.delete(k)
}

/** Forget a connection: the saved refresh token and any cached access token. */
export async function disconnect(dataDir: string, provider: OAuthProvider): Promise<void> {
  cache.delete(`${dataDir}:${provider}`)
  await updateMailSettings(dataDir, (cur) => ({ ...cur, [provider]: { ...cur[provider], refreshToken: '', email: '' } }))
}

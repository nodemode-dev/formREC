/**
 * OAuth 2.0 authorization code flow with PKCE through a loopback redirect, for the owner's own OAuth client at Google
 * and Microsoft (no FormRec-hosted app, no middleman). The shapes are the vendors':
 * - Google, "OAuth 2.0 for iOS and desktop apps", loopback IP flow: https://accounts.google.com/o/oauth2/v2/auth with
 *   client_id, redirect_uri http://127.0.0.1:<port>, response_type=code, scope, code_challenge (S256), state,
 *   access_type=offline; tokens at POST https://oauth2.googleapis.com/token (form body, client_secret sent as Google's
 *   desktop clients do, code_verifier, grant_type authorization_code or refresh_token).
 * - Microsoft identity platform, authorization code flow: https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize
 *   and /token with scope "Calendars.Read offline_access", redirect_uri http://localhost:<port> (the port is ignored when
 *   matching a localhost redirect), a public client sends no secret, and every refresh returns a new refresh token.
 * The loopback listener lives for one sign-in (five minutes at most), answers one request, and checks `state`.
 */
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { send } from '../integrations/outgoing.js'
import { readAccounts, readSettings, updateAccounts, type Account, type Provider } from './settings.js'

export const SCOPES: Record<Provider, string> = {
  google: 'https://www.googleapis.com/auth/calendar.readonly',
  microsoft: 'Calendars.Read offline_access',
}

export interface Endpoints { authorize: string; token: string; api: string }

export function defaultEndpoints(provider: Provider, tenant = 'common'): Endpoints {
  return provider === 'google'
    ? { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', api: 'https://www.googleapis.com/calendar/v3' }
    : { authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, api: 'https://graph.microsoft.com/v1.0' }
}

export async function endpointsFor(dataDir: string, provider: Provider, account?: Account): Promise<Endpoints> {
  const settings = await readSettings(dataDir)
  return { ...defaultEndpoints(provider, account?.tenant), ...settings.endpoints[provider] }
}

export const b64url = (b: Buffer): string => b.toString('base64url')

export function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48))
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

export interface Pending {
  provider: Provider
  state: 'waiting' | 'done' | 'failed'
  error?: string
  authUrl: string
  redirectUri: string
}

const pending = new Map<string, { info: Pending; close(): void }>()

/** The sign-in in progress (or just finished) for a provider, for the client to poll. */
export function pendingFor(provider: Provider): Pending | undefined {
  return pending.get(provider)?.info
}

const PAGE = (text: string) => `<!doctype html><meta charset="utf-8"><title>FormREC</title><body style="font:16px system-ui;margin:3rem"><p>${text}</p>`

/** Start a sign-in: listens on a loopback port, returns the address the person opens in their browser. */
export async function beginSignIn(dataDir: string, provider: Provider): Promise<Pending> {
  const accounts = await readAccounts(dataDir)
  const account = accounts[provider]
  if (!account) throw new Error(`add the ${provider === 'google' ? 'Google' : 'Microsoft'} OAuth client id first (Settings, Meetings)`)
  pending.get(provider)?.close()
  const endpoints = await endpointsFor(dataDir, provider, account)
  const { verifier, challenge } = pkce()
  const state = b64url(randomBytes(24))
  const info: Pending = { provider, state: 'waiting', authUrl: '', redirectUri: '' }
  let timer: NodeJS.Timeout | undefined
  const servers: http.Server[] = []
  const close = () => {
    if (timer) clearTimeout(timer)
    for (const s of servers) { s.closeAllConnections(); s.close() }
  }
  const fail = (message: string) => { info.state = 'failed'; info.error = message; close() }

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (info.state !== 'waiting' || !url.searchParams.has('state')) {
      res.writeHead(404).end()
      return
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html' }).end(PAGE('That sign-in did not start in FormREC, so it was ignored.'))
      return
    }
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    if (error || !code) {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE('The sign-in was not completed. You can close this tab and try again in FormREC.'))
      fail(error === 'access_denied' ? 'access was not given' : `the sign-in failed${error ? ` (${error})` : ''}`)
      return
    }
    exchange(dataDir, provider, { code, verifier, redirectUri: info.redirectUri }).then(
      () => { info.state = 'done'; res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE('FormREC is connected to your calendar. You can close this tab.')); close() },
      (e: Error) => { res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE('FormREC could not finish the sign-in. You can close this tab.')); fail(e.message) },
    )
  }

  const main = http.createServer(handler)
  servers.push(main)
  await new Promise<void>((resolve, reject) => { main.once('error', reject); main.listen(0, '127.0.0.1', resolve) })
  const port = (main.address() as AddressInfo).port
  // Microsoft matches http://localhost whatever the port; localhost may resolve to ::1, so listen there too (best effort).
  const host = provider === 'google' ? '127.0.0.1' : 'localhost'
  if (provider === 'microsoft') {
    const v6 = http.createServer(handler)
    v6.once('error', () => undefined)
    v6.listen(port, '::1')
    servers.push(v6)
  }
  info.redirectUri = `http://${host}:${port}`
  const params = new URLSearchParams({
    client_id: account.clientId, redirect_uri: info.redirectUri, response_type: 'code', scope: SCOPES[provider],
    code_challenge: challenge, code_challenge_method: 'S256', state,
    ...(provider === 'google' ? { access_type: 'offline', prompt: 'consent' } : { response_mode: 'query' }),
  })
  info.authUrl = `${endpoints.authorize}${endpoints.authorize.includes('?') ? '&' : '?'}${params}`
  timer = setTimeout(() => fail('the sign-in was not finished within five minutes'), 5 * 60_000)
  timer.unref()
  pending.set(provider, { info, close })
  return info
}

export function cancelSignIn(provider: Provider): void {
  pending.get(provider)?.close()
  pending.delete(provider)
}

interface TokenReply { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string }

async function tokenCall(dataDir: string, provider: Provider, account: Account, form: Record<string, string>): Promise<TokenReply> {
  const endpoints = await endpointsFor(dataDir, provider, account)
  const body = new URLSearchParams({ client_id: account.clientId, ...(account.clientSecret ? { client_secret: account.clientSecret } : {}), ...form })
  if (provider === 'microsoft') body.set('scope', SCOPES.microsoft)
  const reply = await send({ url: endpoints.token, method: 'POST', body: body.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' } })
  const json = (reply.json ?? {}) as TokenReply
  if (!reply.ok || !json.access_token) {
    const why = json.error_description ?? json.error ?? `status ${reply.status}`
    throw Object.assign(new Error(`${provider === 'google' ? 'Google' : 'Microsoft'} did not give a token: ${String(why).split('\n')[0]?.slice(0, 200)}`), { code: json.error })
  }
  return json
}

async function exchange(dataDir: string, provider: Provider, a: { code: string; verifier: string; redirectUri: string }): Promise<void> {
  const account = (await readAccounts(dataDir))[provider]
  if (!account) throw new Error('the account was removed during sign-in')
  const t = await tokenCall(dataDir, provider, account, { grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, redirect_uri: a.redirectUri })
  await updateAccounts(dataDir, (all) => ({
    ...all,
    [provider]: { ...account, tokens: { access: t.access_token!, refresh: t.refresh_token ?? account.tokens?.refresh, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000, scope: t.scope }, connectedAt: new Date().toISOString() },
  }))
}

/** A usable access token, refreshed when it expires within a minute. Throws when the person must sign in again. */
export async function accessToken(dataDir: string, provider: Provider, now = Date.now()): Promise<string> {
  const account = (await readAccounts(dataDir))[provider]
  const tokens = account?.tokens
  if (!account || !tokens) throw new Error(`${provider === 'google' ? 'Google' : 'Microsoft'} Calendar is not connected`)
  if (tokens.expiresAt - now > 60_000) return tokens.access
  if (!tokens.refresh) throw new Error(`the ${provider === 'google' ? 'Google' : 'Microsoft'} sign-in expired: connect the calendar again`)
  try {
    const t = await tokenCall(dataDir, provider, account, { grant_type: 'refresh_token', refresh_token: tokens.refresh })
    await updateAccounts(dataDir, (all) => ({
      ...all,
      [provider]: { ...account, tokens: { access: t.access_token!, refresh: t.refresh_token ?? tokens.refresh, expiresAt: now + (t.expires_in ?? 3600) * 1000, scope: t.scope ?? tokens.scope } },
    }))
    return t.access_token!
  } catch (error) {
    if ((error as { code?: string }).code === 'invalid_grant') {
      await updateAccounts(dataDir, (all) => ({ ...all, [provider]: { ...account, tokens: undefined } }))
      throw new Error(`the ${provider === 'google' ? 'Google' : 'Microsoft'} sign-in was revoked or expired: connect the calendar again`)
    }
    throw error
  }
}

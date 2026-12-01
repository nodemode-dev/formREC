/**
 * OpenID Connect for viewer sign-in (R3-14, R4-30): the authorization code flow with PKCE, state and nonce against a
 * provider the owner configured (Google, Microsoft Entra, Okta, or any issuer with discovery), and the ID token check
 * with node:crypto only. Nothing here touches the network except through the fetch it is given, so tests and the
 * relay can pass their own.
 *   discovery  GET <issuer>/.well-known/openid-configuration (OpenID Connect Discovery 1.0, section 4); the document's
 *              "issuer" must equal the configured one exactly (section 4.3)
 *   JWKS       the document's jwks_uri; RS256 and ES256 keys only, found by "kid"; refetched once on an unknown kid
 *   ID token   OpenID Connect Core 1.0 section 3.1.3.7: signature, iss, aud (and azp), exp, iat, nonce, then the email
 *              claim only when email_verified is true (Microsoft Entra does not send email_verified: its xms_edov
 *              claim, "email domain owner verified", stands in for it)
 * Issuers must be https; http is accepted for a loopback host (a provider running on this computer).
 */
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type KeyObject } from 'node:crypto'

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface Discovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  token_endpoint_auth_methods_supported?: string[]
}

export interface ProviderConfig {
  id: string
  kind: 'google' | 'microsoft' | 'okta' | 'oidc'
  issuer: string
  clientId: string
  clientSecret: string
  scopes: string[]
}

/** The verified person; `claims` are the ID token's claims (the SSO role claim is read from them). */
export interface IdentityClaims { email: string; name: string; sub: string; claims?: Record<string, unknown> }

export class OidcError extends Error {}

const CLOCK_SKEW_S = 120
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/

/** Whether an issuer or endpoint URL may be used: https, or http on a loopback host. */
export function allowedUrl(value: string): boolean {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.test(u.hostname))
  } catch {
    return false
  }
}

export function b64url(buf: Buffer): string {
  return buf.toString('base64url')
}

/** A PKCE pair (RFC 7636): a 43-character verifier and its S256 challenge. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32))
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

async function getJson(fetcher: Fetch, url: string): Promise<unknown> {
  if (!allowedUrl(url)) throw new OidcError(`not an https address: ${url}`)
  const res = await fetcher(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new OidcError(`${url} answered ${res.status}`)
  return res.json()
}

/** The provider's discovery document, checked: every endpoint https, and "issuer" equal to the configured issuer. */
export async function discover(fetcher: Fetch, issuer: string): Promise<Discovery> {
  if (!allowedUrl(issuer)) throw new OidcError('the issuer must be an https address')
  const doc = (await getJson(fetcher, `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`)) as Partial<Discovery>
  if (doc.issuer !== issuer) throw new OidcError('the provider reports a different issuer than the one configured')
  for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    const v = doc[key]
    if (typeof v !== 'string' || !allowedUrl(v)) throw new OidcError(`the provider's ${key} is missing or not https`)
  }
  return doc as Discovery
}

export interface AuthRequest { url: string; state: string; nonce: string; verifier: string }

/** The authorization request URL for the code flow with PKCE (RFC 7636), state and nonce. */
export function authorizationUrl(d: Discovery, p: ProviderConfig, redirectUri: string): AuthRequest {
  const state = b64url(randomBytes(24))
  const nonce = b64url(randomBytes(24))
  const { verifier, challenge } = pkce()
  const u = new URL(d.authorization_endpoint)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('client_id', p.clientId)
  u.searchParams.set('redirect_uri', redirectUri)
  u.searchParams.set('scope', p.scopes.join(' '))
  u.searchParams.set('state', state)
  u.searchParams.set('nonce', nonce)
  u.searchParams.set('code_challenge', challenge)
  u.searchParams.set('code_challenge_method', 'S256')
  return { url: u.toString(), state, nonce, verifier }
}

/** Exchange the code at the token endpoint (OpenID Connect Core 3.1.3.1); returns the raw ID token. */
export async function exchangeCode(fetcher: Fetch, d: Discovery, p: ProviderConfig, redirectUri: string, code: string, verifier: string): Promise<string> {
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
  const methods = d.token_endpoint_auth_methods_supported
  if (p.clientSecret && methods && !methods.includes('client_secret_post') && methods.includes('client_secret_basic')) {
    headers['Authorization'] = `Basic ${Buffer.from(`${encodeURIComponent(p.clientId)}:${encodeURIComponent(p.clientSecret)}`).toString('base64')}`
  } else {
    form.set('client_id', p.clientId)
    if (p.clientSecret) form.set('client_secret', p.clientSecret)
  }
  const res = await fetcher(d.token_endpoint, { method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(10_000) })
  const body = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown }
  if (!res.ok || typeof body.id_token !== 'string') throw new OidcError(`the provider refused the sign-in${typeof body.error === 'string' ? ` (${body.error.slice(0, 60)})` : ''}`)
  return body.id_token
}

interface Jwk { kty?: string; kid?: string; alg?: string; use?: string; crv?: string; [k: string]: unknown }

/** JWKS per URL, with the time it was fetched; an unknown kid refetches at most once a minute. */
export class KeyCache {
  private sets = new Map<string, { keys: Jwk[]; at: number }>()

  async key(fetcher: Fetch, uri: string, kid: string | undefined, alg: string, now: number): Promise<KeyObject> {
    for (const force of [false, true]) {
      const known = this.sets.get(uri)
      if (!known || force && now - known.at > 60_000 || now - known.at > 3_600_000) {
        const doc = (await getJson(fetcher, uri)) as { keys?: Jwk[] }
        this.sets.set(uri, { keys: Array.isArray(doc.keys) ? doc.keys : [], at: now })
      }
      const keys = this.sets.get(uri)!.keys
      const wantKty = alg === 'RS256' ? 'RSA' : 'EC'
      const match = keys.filter((k) => k.kty === wantKty && (k.use === undefined || k.use === 'sig') && (kid === undefined || k.kid === kid) && (k.alg === undefined || k.alg === alg) && (alg !== 'ES256' || k.crv === 'P-256'))
      if (match.length === 1 || (match.length > 1 && kid === undefined)) return createPublicKey({ key: match[0] as never, format: 'jwk' })
      if (force) break
    }
    throw new OidcError('the ID token is signed with a key the provider does not publish')
  }
}

function part(token: string, i: number): Buffer {
  return Buffer.from(token.split('.')[i] ?? '', 'base64url')
}

export interface VerifyOptions {
  fetcher: Fetch
  keys: KeyCache
  discovery: Discovery
  provider: ProviderConfig
  nonce: string
  now: number
}

/** Check an ID token as OpenID Connect Core 3.1.3.7 says, and return the verified person. */
export async function verifyIdToken(token: string, o: VerifyOptions): Promise<IdentityClaims> {
  if (token.split('.').length !== 3) throw new OidcError('the ID token is not a JWT')
  let header: { alg?: string; kid?: string }
  let claims: Record<string, unknown>
  try {
    header = JSON.parse(part(token, 0).toString('utf8')) as { alg?: string; kid?: string }
    claims = JSON.parse(part(token, 1).toString('utf8')) as Record<string, unknown>
  } catch {
    throw new OidcError('the ID token is not readable')
  }
  if (header.alg !== 'RS256' && header.alg !== 'ES256') throw new OidcError('the ID token uses a signature FormREC does not accept')
  const key = await o.keys.key(o.fetcher, o.discovery.jwks_uri, header.kid, header.alg, o.now)
  const signed = Buffer.from(token.slice(0, token.lastIndexOf('.')))
  const signature = part(token, 2)
  const ok = header.alg === 'RS256'
    ? cryptoVerify('RSA-SHA256', signed, key, signature)
    : cryptoVerify('SHA256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature)
  if (!ok) throw new OidcError('the ID token signature is not valid')
  const nowS = Math.floor(o.now / 1000)
  if (claims['iss'] !== o.discovery.issuer) throw new OidcError('the ID token comes from another issuer')
  const aud = claims['aud']
  const audiences = Array.isArray(aud) ? aud : [aud]
  if (!audiences.includes(o.provider.clientId)) throw new OidcError('the ID token is for another application')
  if (audiences.length > 1 && claims['azp'] !== o.provider.clientId) throw new OidcError('the ID token was authorized for another party')
  if (claims['azp'] !== undefined && claims['azp'] !== o.provider.clientId) throw new OidcError('the ID token was authorized for another party')
  if (typeof claims['exp'] !== 'number' || claims['exp'] + CLOCK_SKEW_S <= nowS) throw new OidcError('the ID token has expired')
  if (typeof claims['iat'] !== 'number' || claims['iat'] - CLOCK_SKEW_S > nowS) throw new OidcError('the ID token was issued in the future')
  if (typeof claims['nbf'] === 'number' && claims['nbf'] - CLOCK_SKEW_S > nowS) throw new OidcError('the ID token is not valid yet')
  if (typeof claims['nonce'] !== 'string' || claims['nonce'] !== o.nonce) throw new OidcError('the ID token answers a different sign-in')
  const email = typeof claims['email'] === 'string' ? claims['email'].trim().toLowerCase() : ''
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) || email.length > 254) throw new OidcError('the provider did not share an email address')
  const verified = claims['email_verified'] === true || claims['email_verified'] === 'true' || (o.provider.kind === 'microsoft' && claims['xms_edov'] === true)
  if (!verified) throw new OidcError('the provider has not verified this email address')
  const sub = typeof claims['sub'] === 'string' ? claims['sub'] : ''
  const name = typeof claims['name'] === 'string' ? claims['name'].replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : ''
  return { email, name: name || (email.split('@')[0] ?? 'Viewer'), sub, claims }
}

/**
 * Verifying the short JWT a site's server signs for the recorder SDK (optional key-pair auth, like Loom's). The site
 * keeps the private key; the owner registers the public key with the app. The token is RS256 or ES256 (the key decides
 * which; "none" and HMAC are refused), and carries:
 *   iss   the app id
 *   aud   the relay's public address (its origin), or a list that includes it
 *   exp   seconds since 1970, at most 24 hours after now (a short token is better; one minute is plenty)
 *   nbf   optional, seconds
 *   sub   optional, the site's user id; recordings made with a valid token are the user's, not a guest's
 * Sixty seconds of clock skew are allowed. Nothing here logs or returns the token.
 */
import { createPublicKey, verify } from 'node:crypto'
import type { PublicKey } from './model.js'

export class JwtError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export interface Claims {
  iss: string
  aud: string | string[]
  exp: number
  nbf?: number
  iat?: number
  sub?: string
  [claim: string]: unknown
}

const SKEW_S = 60
const MAX_LIFETIME_S = 24 * 3600

function part(text: string, what: string): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as unknown
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // falls through
  }
  throw new JwtError(`the token's ${what} is not valid`)
}

export function verifyJwt(token: string, input: { appId: string; keys: readonly PublicKey[]; audience: string; now: Date }): Claims {
  const pieces = token.split('.')
  if (pieces.length !== 3 || token.length > 4096) throw new JwtError('the token is not a JWT')
  const header = part(pieces[0]!, 'header')
  const alg = header['alg']
  if (alg !== 'RS256' && alg !== 'ES256') throw new JwtError('the token must be signed with RS256 or ES256')
  const kid = typeof header['kid'] === 'string' ? header['kid'] : undefined
  const candidates = input.keys.filter((k) => k.alg === alg && (!kid || k.kid === kid))
  if (candidates.length === 0) throw new JwtError('no registered key matches the token')
  const signature = Buffer.from(pieces[2]!, 'base64url')
  const signed = Buffer.from(`${pieces[0]}.${pieces[1]}`)
  const ok = candidates.some((k) => {
    try {
      return verify('sha256', signed, alg === 'ES256' ? { key: createPublicKey(k.pem), dsaEncoding: 'ieee-p1363' } : createPublicKey(k.pem), signature)
    } catch {
      return false
    }
  })
  if (!ok) throw new JwtError('the token is not signed by a registered key')
  const claims = part(pieces[1]!, 'claims') as Claims
  const nowS = Math.floor(input.now.getTime() / 1000)
  if (claims.iss !== input.appId) throw new JwtError('the token was issued for another app')
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!aud.includes(input.audience)) throw new JwtError(`the token's audience must be ${input.audience}`)
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw new JwtError('the token has no expiry')
  if (claims.exp + SKEW_S < nowS) throw new JwtError('the token has expired')
  if (claims.exp - SKEW_S > nowS + MAX_LIFETIME_S) throw new JwtError('the token lives longer than 24 hours')
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW_S > nowS) throw new JwtError('the token is not valid yet')
  if (claims.sub !== undefined && (typeof claims.sub !== 'string' || claims.sub.length > 200)) throw new JwtError('the token subject is not valid')
  return claims
}

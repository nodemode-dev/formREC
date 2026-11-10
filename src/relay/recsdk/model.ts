/**
 * The recorder SDK's formats, shared by the relay (which enforces them) and the computer (where the owner edits them,
 * Settings, Integrations, Recorder SDK apps). An SDK app is a registration: a public app id that is safe to embed in a
 * page, the origins allowed to use it, its mode (Standard: the hosted recorder page; Custom UI: the site draws its own
 * controls), optional public keys (the site's server signs a short JWT with its private key; RS256 or ES256) and the
 * guest limits (off by default: FormRec has no plan limits). The computer is the source of truth and pushes the list to
 * the relay; the relay keeps it in <data>/relay/sdk-apps.json (0600).
 */
import { createPublicKey } from 'node:crypto'
import { z } from 'zod'

export const APP_ID = /^frapp_[A-Za-z0-9_-]{22}$/
export const KEY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MODES = ['standard', 'custom'] as const
export const SDK_KINDS = ['screen-camera', 'screen', 'camera'] as const
export type SdkKind = (typeof SDK_KINDS)[number]

/** An origin as a browser sends it: scheme, host and port, nothing else. */
export function normalizeOrigin(value: string): string | undefined {
  try {
    const u = new URL(value.trim())
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined
    if (u.username || u.password) return undefined
    return value.trim().replace(/\/+$/, '') === u.origin ? u.origin : undefined
  } catch {
    return undefined
  }
}

const Origin = z.string().max(200).transform((v, ctx) => {
  const o = normalizeOrigin(v)
  if (!o) ctx.addIssue({ code: 'custom', message: 'an origin like https://app.example.com (scheme, host and port only)' })
  return o ?? v
})

/** The JWS algorithm a public key verifies, or undefined when the key is not usable (RSA of 2048 bits or more, or P-256). */
export function keyAlg(pem: string): 'RS256' | 'ES256' | undefined {
  try {
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType === 'rsa') return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? 'RS256' : undefined
    if (key.asymmetricKeyType === 'ec') return key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? 'ES256' : undefined
  } catch {
    return undefined
  }
  return undefined
}

export const PublicKeySchema = z.object({
  kid: z.string().regex(KEY_ID),
  alg: z.enum(['RS256', 'ES256']),
  pem: z.string().max(4000).refine((p) => keyAlg(p) !== undefined, 'an RSA (2048 bits or more) or P-256 public key in PEM form'),
  created: z.string(),
}).refine((k) => keyAlg(k.pem) === k.alg, 'the key does not match its algorithm')
export type PublicKey = z.infer<typeof PublicKeySchema>

export const SdkAppSchema = z.object({
  id: z.string().regex(APP_ID),
  name: z.string().trim().min(1).max(80),
  origins: z.array(Origin).max(20).default([]),
  mode: z.enum(MODES).default('standard'),
  /** public: the app id alone (safe to embed); keypair: every session needs a JWT signed by one of the keys. */
  auth: z.enum(['public', 'keypair']).default('public'),
  keys: z.array(PublicKeySchema).max(5).default([]),
  /** Limits for guests (recorders without a valid JWT); 0 is no limit. */
  limits: z.object({ guestCount: z.number().int().min(0).max(100_000).default(0), guestSeconds: z.number().int().min(0).max(86_400).default(0) }).default({ guestCount: 0, guestSeconds: 0 }),
  created: z.string(),
}).refine((a) => a.auth !== 'keypair' || a.keys.length > 0, 'a key-pair app needs at least one public key')
export type SdkApp = z.infer<typeof SdkAppSchema>

export const AppsFileSchema = z.object({ apps: z.array(SdkAppSchema).max(100).default([]) })

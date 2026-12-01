/**
 * The key pair a SAML connection signs its logout messages with (R4-42, single logout). The relay makes an RSA 2048 key
 * and a self-signed certificate for the connection the first time they are needed and keeps them in the sso store
 * (<data>/sso/saml-keys.json, 0600 in a 0700 folder, a sealed record when the relay is sealed), one per domain. The
 * certificate goes into the SP metadata (KeyDescriptor use="signing") so the identity provider can verify the signature
 * of a LogoutRequest or LogoutResponse; the private key never leaves this module except as the signing key handed to
 * node-saml. Removing a connection or its domain removes the key.
 */
import { createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { generate } from 'selfsigned'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { serial } from './lock.js'
import { SSO_FEATURE } from './model.js'

const KeysSchema = z.object({
  keys: z.array(z.object({
    domain: z.string().max(253),
    /** PKCS8 PEM. */
    privateKey: z.string().max(8000),
    /** The certificate as base64 DER, as it goes into metadata. */
    cert: z.string().max(8000),
    createdAt: z.string(),
  })).max(100).default([]),
})
type Keys = z.infer<typeof KeysSchema>

export interface SpKey {
  privateKey: string
  cert: string
}

const lockKey = (dataDir: string): string => `${dataDir}#saml-keys`

async function load(dataDir: string): Promise<Keys> {
  try {
    return (await readFeatureJson(dataDir, SSO_FEATURE, 'saml-keys', KeysSchema)) ?? KeysSchema.parse({})
  } catch {
    return KeysSchema.parse({})
  }
}

async function make(domain: string, now: Date): Promise<Keys['keys'][number]> {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKey = createPublicKey(pair.privateKey).export({ type: 'spki', format: 'pem' }).toString()
  const made = await generate([{ name: 'commonName', value: `FormREC SAML ${domain}`.slice(0, 64) }], {
    keyType: 'rsa',
    algorithm: 'sha256',
    notAfterDate: new Date(now.getTime() + 10 * 365 * 86_400_000),
    keyPair: { privateKey, publicKey },
  })
  return { domain, privateKey, cert: new X509Certificate(made.cert).raw.toString('base64'), createdAt: now.toISOString() }
}

/** The connection's signing key pair, made on first use. */
export function ensureSpKey(dataDir: string, domain: string, now: Date = new Date()): Promise<SpKey> {
  return serial(lockKey(dataDir), async () => {
    const state = await load(dataDir)
    const have = state.keys.find((k) => k.domain === domain)
    if (have) return { privateKey: have.privateKey, cert: have.cert }
    const key = await make(domain, now)
    await writeFeatureJson(dataDir, SSO_FEATURE, 'saml-keys', KeysSchema, { keys: [...state.keys, key] })
    return { privateKey: key.privateKey, cert: key.cert }
  })
}

/** Forget a domain's key (its connection or the domain was removed). */
export function dropSpKey(dataDir: string, domain: string): Promise<void> {
  return serial(lockKey(dataDir), async () => {
    const state = await load(dataDir)
    if (!state.keys.some((k) => k.domain === domain)) return
    await writeFeatureJson(dataDir, SSO_FEATURE, 'saml-keys', KeysSchema, { keys: state.keys.filter((k) => k.domain !== domain) })
  })
}

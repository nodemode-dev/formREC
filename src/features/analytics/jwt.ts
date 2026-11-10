/**
 * RS256 JSON Web Tokens signed with node:crypto, for the two warehouses that take a signed assertion: BigQuery (a
 * service account's key, https://developers.google.com/identity/protocols/oauth2/service-account) and Snowflake (a
 * key pair, https://docs.snowflake.com/en/developer-guide/sql-api/authenticating).
 */
import { createHash, createPrivateKey, createPublicKey, createSign } from 'node:crypto'

const b64 = (value: string | Buffer): string => Buffer.from(value).toString('base64url')

export function signJwt(claims: Record<string, unknown>, privateKeyPem: string, passphrase?: string, header: Record<string, unknown> = {}): string {
  const input = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...header }))}.${b64(JSON.stringify(claims))}`
  const signature = createSign('RSA-SHA256').update(input).sign({ key: privateKeyPem, ...(passphrase ? { passphrase } : {}) })
  return `${input}.${b64(signature)}`
}

/** Snowflake's key fingerprint: "SHA256:" and the base64 SHA-256 of the public key's DER SubjectPublicKeyInfo. */
export function publicKeyFingerprint(privateKeyPem: string, passphrase?: string): string {
  const key = createPrivateKey({ key: privateKeyPem, ...(passphrase ? { passphrase } : {}) })
  const der = createPublicKey(key).export({ type: 'spki', format: 'der' })
  return `SHA256:${createHash('sha256').update(der).digest('base64')}`
}

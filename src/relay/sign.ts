/**
 * How a FormRec install signs a request to a relay (and how the relay checks it). One Ed25519 key pair per install; the
 * relay knows only the public key (SPKI, base64). A request carries
 *   X-FormRec-Key        the key id (k- and 16 hex digits of the SHA-256 of the SPKI)
 *   X-FormRec-Date       RFC 3339, within five minutes of the relay's clock
 *   X-FormRec-Sha256     the SHA-256 (hex) of the body, empty for none; the relay checks the body against it
 *   X-FormRec-Signature  base64 Ed25519 over `${METHOD}\n${pathWithQuery}\n${date}\n${sha256hex(body)}`
 * Nothing secret is sent: the private key never leaves the install (<data>/relay/key.json, 0600).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify } from 'node:crypto'

export const H_KEY = 'x-formrec-key'
export const H_DATE = 'x-formrec-date'
export const H_SIG = 'x-formrec-signature'
export const H_SHA = 'x-formrec-sha256'
/** How far a request's date may be from the relay's clock. */
export const WINDOW_MS = 5 * 60_000
export const EMPTY_SHA = createHash('sha256').update('').digest('hex')

export interface KeyPair {
  /** Ed25519 SPKI DER, base64. */
  publicKey: string
  /** Ed25519 PKCS#8 DER, base64. */
  privateKey: string
}

export function generateKeys(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}

export function keyIdFor(publicKey: string): string {
  return `k-${createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 16)}`
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function signingString(method: string, pathWithQuery: string, date: string, bodySha: string): string {
  return `${method.toUpperCase()}\n${pathWithQuery}\n${date}\n${bodySha}`
}

export function signRequest(privateKey: string, method: string, pathWithQuery: string, date: string, bodySha: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' })
  return edSign(null, Buffer.from(signingString(method, pathWithQuery, date, bodySha)), key).toString('base64')
}

export function verifyRequest(publicKey: string, signature: string, method: string, pathWithQuery: string, date: string, bodySha: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return edVerify(null, Buffer.from(signingString(method, pathWithQuery, date, bodySha)), key, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

/** Whether a base64 string is an Ed25519 SPKI public key. */
export function isEd25519Spki(publicKey: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ed25519'
  } catch {
    return false
  }
}

/** The headers for one signed request. */
export function signedHeaders(keys: KeyPair, method: string, pathWithQuery: string, bodySha: string, now: Date): Record<string, string> {
  const date = now.toISOString()
  return {
    'X-FormRec-Key': keyIdFor(keys.publicKey),
    'X-FormRec-Date': date,
    'X-FormRec-Sha256': bodySha,
    'X-FormRec-Signature': signRequest(keys.privateKey, method, pathWithQuery, date, bodySha),
  }
}

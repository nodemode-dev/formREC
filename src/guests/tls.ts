/**
 * The certificate for the guest listener. Browsers open a camera or a
 * microphone only in a secure context, which a plain address on the local
 * network is not; a self-signed certificate for this computer's addresses
 * makes it one once the guest accepts the warning. Nothing leaves the
 * network: no tunnel, no outside certificate authority. The key stays in
 * <data>/tls (0600) and the certificate is remade when the addresses change.
 */
import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { generate } from 'selfsigned'
import { atomicWrite } from '../store/library.js'

export interface Tls {
  key: string
  cert: string
  fingerprint: string
  addresses: string[]
}

/** IPv4 addresses of this computer that a device on the same network could reach. */
export function lanAddresses(interfaces = os.networkInterfaces()): string[] {
  return Object.values(interfaces)
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => Boolean(i) && i!.family === 'IPv4' && !i!.internal)
    .map((i) => i.address)
    .filter((a) => !a.startsWith('169.254.'))
    .sort()
}

export function fingerprint(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256
}

function covers(certPem: string, addresses: readonly string[]): boolean {
  try {
    const cert = new X509Certificate(certPem)
    if (new Date(cert.validTo).getTime() < Date.now() + 7 * 86_400_000) return false
    const names = cert.subjectAltName ?? ''
    return addresses.every((a) => names.includes(`IP Address:${a}`))
  } catch {
    return false
  }
}

export async function loadTls(dataDir: string, addresses: readonly string[] = lanAddresses()): Promise<Tls> {
  const dir = path.join(dataDir, 'tls')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const keyFile = path.join(dir, 'key.pem')
  const certFile = path.join(dir, 'cert.pem')
  const [key, cert] = await Promise.all([readFile(keyFile, 'utf8').catch(() => ''), readFile(certFile, 'utf8').catch(() => '')])
  if (key && cert && covers(cert, addresses)) return { key, cert, fingerprint: fingerprint(cert), addresses: [...addresses] }
  // Keep the key when only the addresses changed, so the fingerprint a guest
  // checked stays recognisable in the key, and the key file is not rotated needlessly.
  const keyPair = key ? reuseKey(key) : undefined
  const made = await generate([{ name: 'commonName', value: `FormRec on ${os.hostname()}`.slice(0, 64) }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notAfterDate: new Date(Date.now() + 365 * 86_400_000),
    ...(keyPair ? { keyPair } : {}),
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...addresses.map((ip) => ({ type: 7 as const, ip }))],
      },
    ],
  })
  await atomicWrite(keyFile, made.private)
  await atomicWrite(certFile, made.cert)
  return { key: made.private, cert: made.cert, fingerprint: fingerprint(made.cert), addresses: [...addresses] }
}

function reuseKey(pem: string): { privateKey: string; publicKey: string } | undefined {
  try {
    const priv = createPrivateKey(pem)
    if (priv.asymmetricKeyType !== 'ec') return undefined
    return {
      privateKey: priv.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString(),
    }
  } catch {
    return undefined
  }
}

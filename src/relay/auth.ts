/**
 * Who may call /relay-api: the relay's keys and enrollment codes, kept in <data>/relay/auth.json (0600). An enrollment
 * code is single use and expires in 24 hours; only its hash is stored. The first key enrolled is the owner, who lists
 * and revokes keys and pushes the workspace and the apps' settings; later keys publish and sync. A request is signed
 * (sign.ts), its date must be within five minutes, and a signature is accepted once (a replay cache for the window).
 * The file is read on every call, so `formrec relay enroll` (another process) and a running relay agree.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { readText } from '../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../store/library.js'
import type { Role } from '../features/workspace/roles.js'
import { H_DATE, H_KEY, H_SIG, H_SHA, isEd25519Spki, keyIdFor, verifyRequest, WINDOW_MS } from './sign.js'

export const ENROLL_TTL_MS = 24 * 3600_000

const KeySchema = z.object({
  keyId: z.string(),
  publicKey: z.string(),
  name: z.string().max(80),
  owner: z.boolean(),
  /**
   * What the install holding this key may do (workspace/roles.ts): a viewer key only reads (the sync back), a creator
   * key publishes and unpublishes, an admin key also pushes the workspace. Keys from before roles are creators; the
   * owner key is the owner whatever this says.
   */
  role: z.enum(['admin', 'creator', 'viewer']).optional(),
  /** The person this install belongs to, when the enrollment named one: the activity log's actor for what it does. */
  email: z.string().max(254).optional(),
  createdAt: z.string(),
  revokedAt: z.string().optional(),
})
export type RelayKey = z.infer<typeof KeySchema>

/** The role a key acts as. */
export function keyRole(key: Pick<RelayKey, 'owner' | 'role'>): Role {
  return key.owner ? 'owner' : key.role ?? 'creator'
}

/** Who an action of this key is logged as. */
export function keyActor(key: Pick<RelayKey, 'email' | 'name'>): string {
  return key.email ?? `relay:${key.name}`
}

const AuthSchema = z.object({
  relayId: z.string(),
  keys: z.array(KeySchema).default([]),
  enrollment: z.object({ hash: z.string(), expiresAt: z.string(), role: z.enum(['admin', 'creator', 'viewer']).optional(), email: z.string().max(254).optional() }).nullable().default(null),
})
type Auth = z.infer<typeof AuthSchema>

export class AuthError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const hashOf = (code: string): string => createHash('sha256').update(code.trim().toUpperCase()).digest('hex')

/** A code a person can read out: FRR-XXXX-XXXX-XXXX, from an alphabet without look-alike characters. */
function newCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(12)
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]!)
  return `FRR-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`
}

export class RelayAuth {
  private chain: Promise<unknown> = Promise.resolve()
  private seen = new Map<string, number>()

  constructor(private readonly dataDir: string, private readonly now: () => Date = () => new Date()) {}

  private get file(): string {
    return path.join(this.dataDir, 'relay', 'auth.json')
  }

  private async read(): Promise<Auth> {
    try {
      return AuthSchema.parse(JSON.parse(await readText(this.file)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`relay/auth.json is unreadable: ${(error as Error).message}`)
      return AuthSchema.parse({ relayId: `r-${randomBytes(8).toString('hex')}` })
    }
  }

  private async write(value: Auth): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    await atomicWrite(this.file, `${JSON.stringify(value, null, 2)}\n`)
  }

  /** Read-modify-write, one at a time. */
  private change<T>(fn: (auth: Auth) => Promise<{ auth: Auth; out: T }> | { auth: Auth; out: T }): Promise<T> {
    const run = this.chain.then(async () => {
      const { auth, out } = await fn(await this.read())
      await this.write(auth)
      return out
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  async relayId(): Promise<string> {
    return this.change((auth) => ({ auth, out: auth.relayId }))
  }

  async keys(): Promise<RelayKey[]> {
    return (await this.read()).keys
  }

  /** A new single-use code (the earlier one stops working). Returns it once; only its hash is kept. */
  async newEnrollment(who: { role?: 'admin' | 'creator' | 'viewer'; email?: string } = {}): Promise<{ code: string; expiresAt: string }> {
    const code = newCode()
    const expiresAt = new Date(this.now().getTime() + ENROLL_TTL_MS).toISOString()
    await this.change((auth) => ({ auth: { ...auth, enrollment: { hash: hashOf(code), expiresAt, ...(who.role ? { role: who.role } : {}), ...(who.email ? { email: who.email.toLowerCase() } : {}) } }, out: undefined }))
    return { code, expiresAt }
  }

  /** The first start of a relay with no keys and no live code makes one to print. */
  async firstStart(): Promise<{ code: string; expiresAt: string } | undefined> {
    const auth = await this.read()
    const live = auth.enrollment && Date.parse(auth.enrollment.expiresAt) > this.now().getTime()
    if (auth.keys.some((k) => !k.revokedAt) || live) return undefined
    return this.newEnrollment()
  }

  async enroll(code: string, publicKey: string, name: string): Promise<{ keyId: string; relayId: string; owner: boolean }> {
    if (!isEd25519Spki(publicKey)) throw new AuthError(400, 'publicKey must be an Ed25519 public key (SPKI, base64)')
    return this.change((auth) => {
      const e = auth.enrollment
      const given = Buffer.from(hashOf(code), 'hex')
      const want = e ? Buffer.from(e.hash, 'hex') : Buffer.alloc(32)
      const same = given.length === want.length && timingSafeEqual(given, want)
      if (!e || !same || Date.parse(e.expiresAt) <= this.now().getTime()) throw new AuthError(401, 'that enrollment code is not right or has expired')
      const keyId = keyIdFor(publicKey)
      if (auth.keys.some((k) => k.keyId === keyId && !k.revokedAt)) throw new AuthError(409, 'this key is already enrolled')
      const owner = !auth.keys.some((k) => !k.revokedAt)
      const key: RelayKey = {
        keyId, publicKey, name: name.trim().slice(0, 80) || 'FormRec', owner, createdAt: this.now().toISOString(),
        ...(owner ? {} : { role: e.role ?? 'creator' }), ...(e.email ? { email: e.email } : {}),
      }
      return { auth: { ...auth, keys: [...auth.keys.filter((k) => k.keyId !== keyId), key], enrollment: null }, out: { keyId, relayId: auth.relayId, owner } }
    })
  }

  async revoke(keyId: string): Promise<void> {
    await this.change((auth) => {
      const key = auth.keys.find((k) => k.keyId === keyId && !k.revokedAt)
      if (!key) throw new AuthError(404, 'no such key')
      if (key.owner) throw new AuthError(409, 'the owner key cannot be revoked; enroll a new relay instead')
      return { auth: { ...auth, keys: auth.keys.map((k) => (k.keyId === keyId ? { ...k, revokedAt: this.now().toISOString() } : k)) }, out: undefined }
    })
  }

  /** Check a request's headers. Throws a 401 on anything wrong; returns the key. */
  async authenticate(method: string, pathWithQuery: string, headers: Record<string, string | string[] | undefined>): Promise<RelayKey> {
    const one = (name: string): string => {
      const v = headers[name]
      return typeof v === 'string' ? v : ''
    }
    const keyId = one(H_KEY)
    const date = one(H_DATE)
    const signature = one(H_SIG)
    const sha = one(H_SHA)
    if (!keyId || !date || !signature || !/^[0-9a-f]{64}$/.test(sha)) throw new AuthError(401, 'this request is not signed')
    const at = Date.parse(date)
    const skew = Math.abs(this.now().getTime() - at)
    if (!Number.isFinite(at) || !/^\d{4}-\d\d-\d\dT/.test(date) || skew > WINDOW_MS) throw new AuthError(401, 'the request date is outside the five minute window')
    const key = (await this.read()).keys.find((k) => k.keyId === keyId)
    if (!key || key.revokedAt) throw new AuthError(401, 'this key is not enrolled or was revoked')
    if (!verifyRequest(key.publicKey, signature, method, pathWithQuery, date, sha)) throw new AuthError(401, 'the signature is not valid')
    const stamp = this.now().getTime()
    for (const [k, until] of this.seen) if (until <= stamp) this.seen.delete(k)
    const token = `${keyId}:${signature}`
    if (this.seen.has(token)) throw new AuthError(401, 'this request was already seen')
    this.seen.set(token, stamp + 2 * WINDOW_MS)
    return key
  }
}

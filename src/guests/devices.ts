/**
 * Paired guest devices, after formwav's routers/remote.py: the host shows a
 * six-digit code that lasts five minutes and works once (a new code replaces
 * the last); a guest enters it and gets a device token in a __Host- cookie
 * (HttpOnly, Secure, SameSite=Strict). Only a hash of each token is stored.
 *
 * Guessing is limited per network address (FAILURES wrong codes block that
 * address for BLOCK_MS) and overall (PAIR_RATE attempts a minute), so one
 * device on the network can neither guess its way in nor wipe the host's code.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../store/library.js'

export const CODE_MS = 5 * 60_000
export const FAILURES = 5
export const BLOCK_MS = 10 * 60_000
export const PAIR_RATE = 30
export const DEVICE_LIMIT = 50
export const DEVICE_MAX_IDLE_MS = 30 * 86_400_000
export const SEEN_EVERY_MS = 60 * 60_000
export const COOKIE = '__Host-formrec_device'

const DeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  hash: z.string(),
  created: z.string(),
  lastSeen: z.string().optional(),
})
const StoreSchema = z.object({ devices: z.array(DeviceSchema) })

export type Device = z.infer<typeof DeviceSchema>
export type PublicDevice = Omit<Device, 'hash'>

export class PairingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex')

export class Devices {
  private code: { code: string; expiresAt: number } | undefined
  private failures = new Map<string, { count: number; firstAt: number; until: number }>()
  private attempts: number[] = []
  private cache: Device[] | undefined
  private writing: Promise<unknown> = Promise.resolve()

  constructor(private readonly dataDir: string, private readonly clock: () => number = Date.now) {}

  private get file(): string {
    return path.join(this.dataDir, 'devices.json')
  }

  /** A new one-time code for the host to show; the previous one stops working. */
  newCode(): { code: string; expiresAt: number } {
    this.code = { code: String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: this.clock() + CODE_MS }
    return this.code
  }

  liveCodes(): number {
    return this.code && this.code.expiresAt > this.clock() ? 1 : 0
  }

  /** Spend the code; returns the new device and its token. `from` is the caller's address. */
  async pair(code: string, name: string, from = 'local'): Promise<{ device: PublicDevice; token: string }> {
    const now = this.clock()
    const blocked = this.failures.get(from)
    if (blocked && blocked.until > now) throw new PairingError(429, 'too many wrong codes from this device; wait ten minutes')
    this.attempts = [...this.attempts.filter((t) => now - t < 60_000), now]
    if (this.attempts.length > PAIR_RATE) throw new PairingError(429, 'too many attempts; wait a minute')
    const live = this.code && this.code.expiresAt > now ? this.code.code : undefined
    if (!live || !safeEqual(code.replace(/\s+/g, ''), live)) {
      // Failures count within a window of their own, apart from the block that follows.
      const fresh = !blocked || now - blocked.firstAt > BLOCK_MS
      const count = fresh ? 1 : blocked.count + 1
      const firstAt = fresh ? now : blocked.firstAt
      this.failures = new Map([...this.failures, [from, { count, firstAt, until: count >= FAILURES ? now + BLOCK_MS : 0 }]])
      throw new PairingError(403, 'that code is wrong or has expired; ask the host for a new one')
    }
    this.code = undefined
    this.failures = new Map([...this.failures].filter(([k]) => k !== from))
    const token = randomBytes(32).toString('base64url')
    const device: Device = {
      id: randomBytes(8).toString('hex'),
      name: name.trim().slice(0, 60) || 'Guest',
      hash: hash(token),
      created: new Date(now).toISOString(),
      lastSeen: new Date(now).toISOString(),
    }
    await this.change((devices) => [...devices, device].slice(-DEVICE_LIMIT))
    return { device: strip(device), token }
  }

  /** The device a token belongs to, compared in constant time; marks it seen now and then. */
  async deviceFor(token: string | undefined): Promise<PublicDevice | undefined> {
    if (!token) return undefined
    const want = hash(token)
    const found = (await this.load()).find((d) => safeEqual(d.hash, want))
    if (!found) return undefined
    const now = this.clock()
    if (!found.lastSeen || now - Date.parse(found.lastSeen) > SEEN_EVERY_MS) {
      const seen = new Date(now).toISOString()
      await this.change((devices) => devices.map((d) => (d.id === found.id ? { ...d, lastSeen: seen } : d)))
    }
    return strip(found)
  }

  async list(): Promise<PublicDevice[]> {
    return (await this.load()).map(strip)
  }

  async remove(id: string): Promise<boolean> {
    const before = (await this.load()).length
    const after = await this.change((devices) => devices.filter((d) => d.id !== id))
    return after.length !== before
  }

  /** Devices, from memory once read; idle ones are dropped. */
  private async load(): Promise<Device[]> {
    if (!this.cache) this.cache = await this.readFile()
    const now = this.clock()
    return this.cache.filter((d) => now - Date.parse(d.lastSeen ?? d.created) < DEVICE_MAX_IDLE_MS)
  }

  /** Apply a change and write it; changes are serialised so none is lost. */
  private change(fn: (devices: Device[]) => Device[]): Promise<Device[]> {
    const run = this.writing.catch(() => undefined).then(async () => {
      const next = fn(await this.load())
      this.cache = next
      await atomicWrite(this.file, `${JSON.stringify({ devices: next }, null, 2)}\n`)
      return next
    })
    this.writing = run
    return run
  }

  private async readFile(): Promise<Device[]> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch {
      return []
    }
    try {
      return StoreSchema.parse(JSON.parse(text)).devices
    } catch {
      // Keep a damaged file for inspection instead of overwriting it.
      await rename(this.file, `${this.file}.damaged-${this.clock()}`).catch(() => undefined)
      return []
    }
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function strip({ hash: _hash, ...rest }: Device): PublicDevice {
  return rest
}

/** The device token from a Cookie header. */
export function tokenFromCookie(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name === COOKIE) return value.join('=') || undefined
  }
  return undefined
}

export function deviceCookie(token: string): string {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${DEVICE_MAX_IDLE_MS / 1000}`
}

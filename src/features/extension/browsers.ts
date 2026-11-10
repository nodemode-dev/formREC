/**
 * Paired browsers: the FormRec browser extension pairs once with a code the person copies from Settings, and gets an
 * extension token of its own (never the run's main token). Only a SHA-256 of each token is stored, in
 * <data>/extension/browsers.json (0600). A token can be revoked from Settings at any time.
 *
 * The code is eight characters from an unambiguous alphabet, lasts ten minutes and works once; a new code replaces the
 * last. Wrong codes are counted: after FAILURES of them the live code is dropped, so guessing needs a new code from the
 * person each time.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'

export const FEATURE_ID = 'extension'
export const CODE_MS = 10 * 60_000
export const FAILURES = 5
export const BROWSER_LIMIT = 20
/** How many studio sessions each browser remembers as its own (the newest are kept). */
export const SESSION_MEMORY = 50
export const TOKEN_PREFIX = 'fre_'
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const CODE = /^[A-HJ-NP-Z2-9]{8}$/
export const EXT_TOKEN = /^fre_[A-Za-z0-9_-]{43}$/

const BrowserSchema = z.object({
  id: z.string().regex(/^b-[a-z0-9]{10}$/),
  name: z.string().min(1).max(80),
  browser: z.string().max(40),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  created: z.string(),
  lastSeen: z.string().optional(),
  sessions: z.array(z.string().max(120)).max(SESSION_MEMORY).default([]),
})
const StoreSchema = z.object({ browsers: z.array(BrowserSchema) })

export type PairedBrowser = z.infer<typeof BrowserSchema>
export type PublicBrowser = Omit<PairedBrowser, 'hash' | 'sessions'>

export const PairSchema = z.object({
  code: z.string().min(1).max(40),
  name: z.string().trim().min(1).max(80).default('Browser'),
  browser: z.enum(['chrome', 'edge', 'firefox', 'chromium', 'other']).default('other'),
})

export class ExtensionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const sha = (token: string): string => createHash('sha256').update(token).digest('hex')

/** The code part of what Settings shows ("<port>-ABCD-EFGH"): letters and digits, upper case, without the port. */
export function codeOf(input: string): string {
  const cleaned = input.toUpperCase().replace(/[^A-Z0-9-]/g, '')
  const parts = cleaned.split('-').filter(Boolean)
  const tail = parts.length > 1 && /^\d{2,5}$/.test(parts[0]!) ? parts.slice(1) : parts
  return tail.join('')
}

export class Browsers {
  private code: { code: string; expiresAt: number } | undefined
  private failures = 0
  private cache: PairedBrowser[] | undefined
  private writing: Promise<unknown> = Promise.resolve()

  constructor(private readonly dataDir: string, private readonly clock: () => number = Date.now) {}

  newCode(): { code: string; expiresAt: number } {
    let code = ''
    for (let i = 0; i < 8; i += 1) code += ALPHABET[randomInt(0, ALPHABET.length)]
    this.code = { code, expiresAt: this.clock() + CODE_MS }
    this.failures = 0
    return this.code
  }

  private async load(): Promise<PairedBrowser[]> {
    if (!this.cache) this.cache = (await readFeatureJson(this.dataDir, FEATURE_ID, 'browsers', StoreSchema))?.browsers ?? []
    return this.cache
  }

  private async save(next: PairedBrowser[]): Promise<void> {
    this.cache = next
    const write = this.writing.then(() => writeFeatureJson(this.dataDir, FEATURE_ID, 'browsers', StoreSchema, { browsers: next }))
    this.writing = write.catch(() => undefined)
    await write
  }

  /** Spend the code: a new paired browser and its token (shown to the extension once, never stored). */
  async pair(input: z.infer<typeof PairSchema>): Promise<{ browser: PublicBrowser; token: string }> {
    const now = this.clock()
    const live = this.code && this.code.expiresAt > now ? this.code.code : undefined
    const given = codeOf(input.code)
    if (!live) throw new ExtensionError(403, 'no pairing code is live; make one in FormRec, Settings, Browser extension')
    if (!CODE.test(given) || !timingSafeEqual(Buffer.from(given.padEnd(8, '?')), Buffer.from(live))) {
      this.failures += 1
      if (this.failures >= FAILURES) this.code = undefined
      throw new ExtensionError(403, 'that pairing code is wrong or has expired')
    }
    this.code = undefined
    const all = await this.load()
    if (all.length >= BROWSER_LIMIT) throw new ExtensionError(409, `at most ${BROWSER_LIMIT} browsers can be paired; revoke one first`)
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url')
    const browser: PairedBrowser = {
      id: `b-${randomBytes(8).toString('hex').slice(0, 10)}`,
      name: input.name,
      browser: input.browser,
      hash: sha(token),
      created: new Date(now).toISOString(),
      sessions: [],
    }
    await this.save([...all, browser])
    return { browser: publicOf(browser), token }
  }

  /** The browser a token belongs to, or undefined. */
  async verify(token: string | undefined): Promise<PairedBrowser | undefined> {
    if (!token || !EXT_TOKEN.test(token)) return undefined
    const want = Buffer.from(sha(token))
    const found = (await this.load()).find((b) => timingSafeEqual(Buffer.from(b.hash), want))
    if (!found) return undefined
    const now = new Date(this.clock())
    if (!found.lastSeen || now.getTime() - Date.parse(found.lastSeen) > 60_000) {
      await this.update(found.id, (b) => ({ ...b, lastSeen: now.toISOString() }))
    }
    return found
  }

  async list(): Promise<PublicBrowser[]> {
    return (await this.load()).map(publicOf)
  }

  async revoke(id: string): Promise<boolean> {
    const all = await this.load()
    const next = all.filter((b) => b.id !== id)
    if (next.length === all.length) return false
    await this.save(next)
    return true
  }

  /** A studio session this browser started: only those can be driven and uploaded to with its token. */
  async own(id: string, session: string): Promise<void> {
    await this.update(id, (b) => ({ ...b, sessions: [...b.sessions.filter((s) => s !== session), session].slice(-SESSION_MEMORY) }))
  }

  async owns(id: string, session: string): Promise<boolean> {
    return (await this.load()).some((b) => b.id === id && b.sessions.includes(session))
  }

  private async update(id: string, change: (b: PairedBrowser) => PairedBrowser): Promise<void> {
    const all = await this.load()
    if (!all.some((b) => b.id === id)) return
    await this.save(all.map((b) => (b.id === id ? change(b) : b)))
  }
}

function publicOf(b: PairedBrowser): PublicBrowser {
  return { id: b.id, name: b.name, browser: b.browser, created: b.created, ...(b.lastSeen ? { lastSeen: b.lastSeen } : {}) }
}

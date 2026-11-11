/**
 * The live links of one app: what the owner turned on to let people watch a take while it records. A link is
 * `/l/<liveId>` on the share servers (live/link-http.ts). It has a privacy the owner picks (link, password, people),
 * kept as a share-shaped record (`asShare`) so the share gates (access.ts `gateFor`) decide who may watch exactly as
 * they do for `/v/`. The records are in `<data>/live/links.json` (0600, a password only as its scrypt hash); the
 * pictures are not: they are the take's own live folder (hls.ts), removed when the take ends. A link that has ended
 * stays as a record so the address says "ended" (or goes to the recording's share page) instead of "not found".
 */
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { writeFeatureJson } from '../store.js'
import { readText } from '../../store/sealed.js'
import { HEIGHTS, type LiveHeight } from './compose.js'
import { ShareSchema, PasswordSchema, type Share } from '../share/model.js'
import { hashPassword } from '../share/store.js'

export const LIVE_ID = /^[A-Za-z0-9_-]{22}$/
export const LIVE_PRIVACY = ['link', 'password', 'people'] as const
const FILE = 'links'
/** Ended links older than this are forgotten, and no more than this many are kept. */
const KEEP_ENDED_MS = 30 * 86_400_000
const KEEP_MAX = 200

const Email = z.string().trim().toLowerCase().max(254).regex(/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/, 'not an email address')
const Domain = z.string().trim().toLowerCase().max(253).regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/, 'not a domain')

/** What the owner asks for when turning a link on. */
export const LinkInputSchema = z.object({
  privacy: z.enum(LIVE_PRIVACY).default('link'),
  /** In clear, only on its way in; stored as a hash. */
  password: z.string().min(4).max(200).optional(),
  people: z.array(Email).max(200).default([]),
  domains: z.array(Domain).max(20).default([]),
  title: z.string().trim().max(120).optional(),
  /** The picture height of a stream made for the link alone (a destination's stream has its own); 720 by default. */
  height: z.number().refine((n): n is LiveHeight => (HEIGHTS as readonly number[]).includes(n), { message: `height is one of ${HEIGHTS.join(', ')}` }).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.privacy === 'password' && !v.password) ctx.addIssue({ code: 'custom', path: ['password'], message: 'a password link needs a password (4 characters or more)' })
  if (v.privacy === 'people' && v.people.length === 0 && v.domains.length === 0) ctx.addIssue({ code: 'custom', path: ['people'], message: 'a link for people needs an email or a domain' })
})
export type LinkInput = z.infer<typeof LinkInputSchema>

const RecordSchema = z.object({
  liveId: z.string().regex(LIVE_ID),
  sessionId: z.string().max(120),
  createdAt: z.string(),
  privacy: z.enum(LIVE_PRIVACY),
  password: PasswordSchema.optional(),
  people: z.array(Email).default([]),
  domains: z.array(Domain).default([]),
  title: z.string().max(120).default(''),
  height: z.number().int().min(100).max(4320).default(720),
  /** Set when the link stopped: the owner turned it off, or the take ended. */
  endedAt: z.string().optional(),
})
export type LinkRecord = z.infer<typeof RecordSchema>
const FileSchema = z.object({ links: z.array(RecordSchema).max(1000).default([]) })

/** What the owner and agents see of a link: never the password hash. */
export function publicLink(r: LinkRecord): { liveId: string; sessionId: string; privacy: LinkRecord['privacy']; people: string[]; domains: string[]; title: string; createdAt: string; ended: boolean; hasPassword: boolean } {
  return { liveId: r.liveId, sessionId: r.sessionId, privacy: r.privacy, people: r.people, domains: r.domains, title: r.title, createdAt: r.createdAt, ended: r.endedAt !== undefined, hasPassword: Boolean(r.password) }
}

/** The link as a share, for the gates: a share with this link's privacy, no expiry, no email gate. */
export function asShare(r: LinkRecord): Share {
  return ShareSchema.parse({
    shareId: r.liveId, createdAt: r.createdAt, updatedAt: r.createdAt, by: 'person',
    privacy: r.privacy, ...(r.password ? { password: r.password } : {}), people: r.people, domains: r.domains,
    message: '', expiresAt: null, requireEmail: 'off',
  })
}

export class LinkError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export class LiveLinks {
  private cache: LinkRecord[] | undefined
  private chain: Promise<unknown> = Promise.resolve()
  private readonly paused = new Set<string>()

  constructor(private readonly dataDir: string, private readonly now: () => Date = () => new Date()) {}

  private async load(): Promise<LinkRecord[]> {
    // Read without making the folder: a share server that never had a live (the relay) must not grow one by being asked.
    this.cache ??= await readText(path.join(this.dataDir, 'live', `${FILE}.json`)).then((text) => FileSchema.parse(JSON.parse(text)).links, () => [] as LinkRecord[])
    return this.cache
  }

  /** One change at a time, saved before it returns. */
  private change<T>(fn: (all: LinkRecord[]) => { next: LinkRecord[]; value: T }): Promise<T> {
    const run = this.chain.then(async () => {
      const { next, value } = fn(await this.load())
      const cutoff = this.now().getTime() - KEEP_ENDED_MS
      const kept = next.filter((r) => !r.endedAt || Date.parse(r.endedAt) > cutoff).slice(-KEEP_MAX)
      this.cache = kept
      await writeFeatureJson(this.dataDir, 'live', FILE, FileSchema, { links: kept })
      return value
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  /** The take is paused (the page says so; the feed carries the slate). Kept in memory: a pause does not outlive the app. */
  setPaused(sessionId: string, paused: boolean): void {
    if (paused) this.paused.add(sessionId)
    else this.paused.delete(sessionId)
  }

  isPaused(sessionId: string): boolean {
    return this.paused.has(sessionId)
  }

  async get(liveId: string): Promise<LinkRecord | undefined> {
    if (!LIVE_ID.test(liveId)) return undefined
    return (await this.load()).find((r) => r.liveId === liveId)
  }

  /** The link on for this take, if any. */
  async active(sessionId: string): Promise<LinkRecord | undefined> {
    return (await this.load()).find((r) => r.sessionId === sessionId && !r.endedAt)
  }

  async forSession(sessionId: string): Promise<LinkRecord | undefined> {
    const all = (await this.load()).filter((r) => r.sessionId === sessionId)
    return all.find((r) => !r.endedAt) ?? all[all.length - 1]
  }

  async create(sessionId: string, input: LinkInput): Promise<LinkRecord> {
    if (await this.active(sessionId)) throw new LinkError(409, 'this take already has a live link; turn it off first')
    const password = input.privacy === 'password' && input.password ? await hashPassword(input.password) : undefined
    const record: LinkRecord = RecordSchema.parse({
      liveId: randomBytes(16).toString('base64url'),
      sessionId,
      createdAt: this.now().toISOString(),
      privacy: input.privacy,
      ...(password ? { password } : {}),
      people: input.privacy === 'people' ? input.people : [],
      domains: input.privacy === 'people' ? input.domains : [],
      title: input.title ?? '',
      height: input.height ?? 720,
    })
    return this.change((all) => ({ next: [...all, record], value: record }))
  }

  /** Stop the link of this take (the owner turned it off, or the take ended). Returns the record that was on. */
  async end(sessionId: string): Promise<LinkRecord | undefined> {
    const on = await this.active(sessionId)
    if (!on) return undefined
    return this.change((all) => {
      const ended: LinkRecord = { ...on, endedAt: this.now().toISOString() }
      return { next: all.map((r) => (r.liveId === on.liveId ? ended : r)), value: ended }
    })
  }

  /** Every link that is on, ended: no stream carries them after a restart. Answers the ones that were on. */
  async endAll(): Promise<LinkRecord[]> {
    const on = (await this.load()).filter((r) => !r.endedAt)
    if (on.length === 0) return []
    const at = this.now().toISOString()
    await this.change((all) => ({ next: all.map((r) => (r.endedAt ? r : { ...r, endedAt: at })), value: undefined }))
    return on
  }
}

const stores = new Map<string, LiveLinks>()

/** The live links of the app whose data folder this is: the app's own routes and every share server read the same ones. */
export function linksFor(dataDir: string): LiveLinks {
  let known = stores.get(dataDir)
  if (!known) {
    known = new LiveLinks(dataDir)
    stores.set(dataDir, known)
  }
  return known
}

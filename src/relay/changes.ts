/**
 * What happened on the relay that the computer has to hear about: views, comments, reactions, replies, follows,
 * call-to-action clicks, identified emails and video request answers. The relay keeps these in its own stores exactly
 * as a FormRec does (share-events.jsonl, engage.json, the requests); this file adds the ordered journal
 * <data>/relay/changes.jsonl that GET /relay-api/changes reads with a cursor, and the capture that fills it:
 * after a viewer's request finishes, engage.json is compared with what was last seen and the difference is appended.
 * The owner's own merges (POST /relay-api/recordings/:id/engage) are captured first and marked seen, so they never
 * come back as news. Idempotent by id on the receiving side (merge.ts).
 */
import { createHash } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite, type Library } from '../store/library.js'
import { appendText, readText } from '../store/sealed.js'
import { EngageSchema, type Comment, type Engage, type Reaction } from '../features/engage/model.js'
import { readSidecar, writeSidecar } from '../features/store.js'
import type { EngageStore } from '../features/engage/store.js'
import type { Share, ShareEvent } from '../features/share/model.js'
import { getShare, readEvents } from '../features/share/store.js'
import { readActivity, type Activity } from '../features/workspace/activity.js'
import { addTombstones, diffAgainst, EMPTY_SNAPSHOT, mergeEngage, snapshotOf, type EngageDelta, type Snapshot, type Tombstone } from './merge.js'

export type ChangeBody =
  | { type: 'view'; event: ShareEvent }
  | { type: 'identify'; shareId: string; email: string }
  | { type: 'comment'; comment: Comment }
  | { type: 'reaction'; reaction: Reaction }
  | { type: 'follow'; follow: { personId: string; since: string } }
  | { type: 'gone'; tomb: Tombstone }
  | { type: 'cta-click'; title: string; body: string; clickedAt?: string }
  | { type: 'sdk-recording'; appId: string; appName: string; origin: string; guest: string; recording: { title: string; summary: string; createdAt: string; mode: 'walkthrough' | 'screen' | 'camera' | 'audio'; video: string; durationMs: number }; share: Share }
  | { type: 'request-answer'; requestId: string; fulfilledBy: string; fulfilledAt: string; durationMs: number; title: string; note: string }

export type Change = ChangeBody & { seq: number; cursor: string; at: string; recordingId: string }

export const JOURNAL_CAP = 64 * 1024 * 1024
/** How many of a recording's newest call-to-action clicks the full pull hands over. */
export const RESYNC_CLICKS = 50

export interface JournalOptions {
  /** The size at which the journal is compacted (default 64 MiB; tests pass a small one). */
  cap?: number
  /** The key ids of the installs that are enrolled and not revoked: only these hold entries back. Without it, every key that has asked. */
  activeKeys?: () => Promise<string[]>
}

const StateSchema = z.object({
  /** The highest sequence number ever dropped: numbers are never reused, and a cursor below it has lost entries. */
  dropped: z.number().int().min(0).default(0),
  /** What each install has confirmed: the highest sequence number it asked after. */
  acks: z.record(z.string(), z.number().int().min(0)).default({}),
})
type JournalState = z.infer<typeof StateSchema>

/** What since() answers: the changes after a cursor, or that the cursor fell behind what is kept (behind, with the head to resume from). */
export interface Page {
  changes: Change[]
  cursor: string
  more: boolean
  /** True when this page is a snapshot of the relay's own records, not the journal: the full pull (Capture.snapshotPage). */
  resync?: true
}
export type Since = Page | { behind: true; head: number }

/**
 * The ordered journal. Compacted instead of failing: past the cap, entries every enrolled install has acknowledged are
 * dropped (an install acknowledges a sequence number by asking for the changes after it); if the slowest install still
 * holds more than half the cap, the oldest entries go anyway. Sequence numbers are never reused (state.dropped), and an
 * install whose cursor is older than the oldest kept entry is told to do the full pull (Capture.snapshotPage).
 */
export class Journal {
  private chain: Promise<unknown> = Promise.resolve()
  private next: number | undefined
  private readonly cap: number

  constructor(private readonly dataDir: string, private readonly now: () => Date, private readonly opts: JournalOptions = {}) {
    this.cap = opts.cap ?? JOURNAL_CAP
  }

  private get file(): string {
    return path.join(this.dataDir, 'relay', 'changes.jsonl')
  }

  private get stateFile(): string {
    return path.join(this.dataDir, 'relay', 'changes-state.json')
  }

  private async lines(): Promise<Change[]> {
    const text = await readText(this.file).catch(() => '')
    const out: Change[] = []
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        out.push(JSON.parse(line) as Change)
      } catch {
        // a torn last line (a crash mid-append) is skipped
      }
    }
    return out
  }

  private async readState(): Promise<JournalState> {
    try {
      return StateSchema.parse(JSON.parse(await readText(this.stateFile)))
    } catch {
      return StateSchema.parse({})
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  /** The highest sequence number handed out so far. */
  async head(): Promise<number> {
    await this.chain.catch(() => undefined)
    return Math.max((await this.lines()).at(-1)?.seq ?? 0, (await this.readState()).dropped)
  }

  append(recordingId: string, bodies: ChangeBody[]): Promise<Change[]> {
    if (bodies.length === 0) return Promise.resolve([])
    return this.serial(async () => {
      if (this.next === undefined) this.next = Math.max((await this.lines()).at(-1)?.seq ?? 0, (await this.readState()).dropped) + 1
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const at = this.now().toISOString()
      const made = bodies.map((b): Change => {
        const seq = this.next!
        this.next = seq + 1
        return { ...b, seq, cursor: `c${seq}`, at, recordingId }
      })
      if (((await stat(this.file).catch(() => undefined))?.size ?? 0) > this.cap) await this.compact()
      await appendText(this.file, made.map((c) => `${JSON.stringify(c)}\n`).join(''))
      return made
    })
  }

  /** Drop what every enrolled install has acknowledged; then, if more than half the cap is still held, the oldest. */
  private async compact(): Promise<void> {
    const all = await this.lines()
    if (all.length === 0) return
    const state = await this.readState()
    const active = new Set(this.opts.activeKeys ? await this.opts.activeKeys() : Object.keys(state.acks))
    const floor = active.size === 0 ? all[all.length - 1]!.seq : Math.min(...[...active].map((k) => state.acks[k] ?? 0))
    let from = all.findIndex((c) => c.seq > floor)
    if (from < 0) from = all.length
    const size = (c: Change): number => Buffer.byteLength(JSON.stringify(c)) + 1
    let held = all.slice(from).reduce((n, c) => n + size(c), 0)
    while (from < all.length - 1 && held > this.cap / 2) {
      held -= size(all[from]!)
      from += 1
    }
    if (from === 0) return
    const acks = Object.fromEntries(Object.entries(state.acks).filter(([k]) => active.has(k)))
    await atomicWrite(this.stateFile, `${JSON.stringify({ dropped: Math.max(state.dropped, all[from - 1]!.seq), acks })}\n`)
    await atomicWrite(this.file, all.slice(from).map((c) => `${JSON.stringify(c)}\n`).join(''))
  }

  /** Changes after a cursor ("" or "c0" for the beginning), oldest first, and the cursor to ask next. keyId is the install asking: its cursor is its acknowledgement. */
  async since(cursor: string, limit = 500, keyId?: string): Promise<Since> {
    await this.chain.catch(() => undefined)
    const after = Number(/^c(\d{1,12})$/.exec(cursor)?.[1] ?? '0')
    // Lines first, then the state: a compaction writes the state before it rewrites the lines, so a reader that sees the
    // compacted lines also sees the state that says so (the other order could skip dropped entries without saying behind).
    const all = await this.lines()
    const state = await this.readState()
    if (after < state.dropped) return { behind: true, head: Math.max(all.at(-1)?.seq ?? 0, state.dropped) }
    if (keyId && (state.acks[keyId] ?? -1) < after) {
      await this.serial(async () => {
        const now = await this.readState()
        if ((now.acks[keyId] ?? -1) < after) await atomicWrite(this.stateFile, `${JSON.stringify({ ...now, acks: { ...now.acks, [keyId]: after } })}\n`)
      })
    }
    const rest = all.filter((c) => c.seq > after)
    const changes = rest.slice(0, Math.max(1, Math.min(2000, limit)))
    return { changes, cursor: changes.length ? changes[changes.length - 1]!.cursor : cursor || 'c0', more: rest.length > changes.length }
  }
}

const SeenSchema = z.object({
  engage: z.record(z.string(), z.object({ comments: z.record(z.string(), z.string()), reactions: z.array(z.string()), follows: z.record(z.string(), z.string()) })).default({}),
  identified: z.array(z.string()).default([]),
  requests: z.array(z.string()).default([]),
})
type Seen = z.infer<typeof SeenSchema>

const TombsSchema = z.object({ tombstones: z.array(z.object({ kind: z.enum(['comment', 'reaction', 'follow']), id: z.string(), at: z.string() })).default([]) })

export interface News {
  type: 'viewed' | 'commented' | 'reacted' | 'replied'
  recordingId: string
  who: string
  detail?: string
  atMs?: number
}

/** A view, a progress mark or the end of a play as an app's "viewed" news: who is the verified email, detail is "NN%". */
export function viewedNews(recordingId: string, event: ShareEvent): News | undefined {
  const percent = event.type === 'view' ? 0 : event.type === 'complete' ? 100 : event.type === 'progress' ? Math.round(event.percent ?? 0) : undefined
  if (percent === undefined) return undefined
  return { type: 'viewed', recordingId, who: event.email ?? 'Someone', detail: `${percent}%`, atMs: event.atMs }
}

export class Capture {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly library: Library,
    private readonly engage: EngageStore,
    readonly journal: Journal,
    private readonly dataDir: string,
    private readonly now: () => Date,
    private readonly announce: (news: News) => void = () => undefined,
  ) {}

  private get seenFile(): string {
    return path.join(this.dataDir, 'relay', 'seen.json')
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  private async readSeen(): Promise<Seen> {
    try {
      return SeenSchema.parse(JSON.parse(await readText(this.seenFile)))
    } catch {
      return SeenSchema.parse({})
    }
  }

  private async writeSeen(seen: Seen): Promise<void> {
    await mkdir(path.dirname(this.seenFile), { recursive: true, mode: 0o700 })
    await atomicWrite(this.seenFile, JSON.stringify(seen))
  }

  async tombstones(recordingId: string): Promise<Tombstone[]> {
    return (await readSidecar(this.library, recordingId, 'relay-tombstones', TombsSchema).catch(() => undefined))?.tombstones ?? []
  }

  private async saveTombstones(recordingId: string, tombs: Tombstone[]): Promise<void> {
    await writeSidecar(this.library, recordingId, 'relay-tombstones', TombsSchema, { tombstones: tombs })
  }

  /** The differences between engage.json now and what was last seen, journalled; returns how many changes were made. */
  private async capture(recordingId: string, value: Engage, seen: Seen): Promise<number> {
    const before: Snapshot = seen.engage[recordingId] ?? EMPTY_SNAPSHOT
    const d = diffAgainst(value, before, this.now().toISOString())
    const bodies: ChangeBody[] = [
      ...d.comments.map((comment): ChangeBody => ({ type: 'comment', comment })),
      ...d.reactions.map((reaction): ChangeBody => ({ type: 'reaction', reaction })),
      ...d.follows.map((follow): ChangeBody => ({ type: 'follow', follow })),
      ...d.gone.map((tomb): ChangeBody => ({ type: 'gone', tomb })),
    ]
    if (d.gone.length) await this.saveTombstones(recordingId, addTombstones(await this.tombstones(recordingId), d.gone))
    await this.journal.append(recordingId, bodies)
    for (const comment of d.comments) {
      if (before.comments[comment.id] !== undefined) continue
      this.announce({ type: comment.reply ? 'replied' : 'commented', recordingId, who: comment.authorName, detail: comment.text, atMs: comment.atMs })
    }
    for (const r of d.reactions) this.announce({ type: 'reacted', recordingId, who: r.authorName, detail: r.kind, atMs: r.atMs })
    seen.engage[recordingId] = snapshotOf(value)
    return bodies.length
  }

  /** After a viewer's engage request finished. */
  afterViewer(recordingId: string): Promise<number> {
    return this.serial(async () => {
      if (!(await this.library.exists(recordingId))) return 0
      const seen = await this.readSeen()
      const n = await this.capture(recordingId, await this.engage.read(recordingId), seen)
      await this.writeSeen(seen)
      return n
    })
  }

  /**
   * The owner's comments, reactions and follows arrive (and deletions as tombstones): merged by id under engage's own
   * write chain, with whatever viewers did meanwhile captured first.
   */
  mergeFromOwner(recordingId: string, delta: EngageDelta, tombs: Tombstone[]): Promise<Engage> {
    return this.serial(async () => {
      const seen = await this.readSeen()
      const kept = addTombstones(await this.tombstones(recordingId), tombs)
      const result = await this.engage.update(recordingId, async (current) => {
        await this.capture(recordingId, current, seen)
        const next = mergeEngage(current, delta, kept)
        seen.engage[recordingId] = snapshotOf(next)
        return EngageSchema.parse(next)
      })
      await this.saveTombstones(recordingId, kept)
      await this.writeSeen(seen)
      return result
    })
  }

  /** A view event was appended by the share page; the first with an email also identifies that email. */
  view(recordingId: string, event: ShareEvent): Promise<void> {
    return this.serial(async () => {
      const bodies: ChangeBody[] = [{ type: 'view', event }]
      const news = viewedNews(recordingId, event)
      if (news) this.announce(news)
      if (event.email) {
        const seen = await this.readSeen()
        const key = `${event.shareId}|${event.email}`
        if (!seen.identified.includes(key)) {
          seen.identified = [...seen.identified, key].slice(-20000)
          bodies.push({ type: 'identify', shareId: event.shareId, email: event.email })
          await this.writeSeen(seen)
        }
      }
      await this.journal.append(recordingId, bodies)
    })
  }

  ctaClick(recordingId: string | undefined, title: string, body: string): Promise<void> {
    return this.serial(async () => {
      if (recordingId) await this.journal.append(recordingId, [{ type: 'cta-click', title, body }])
    })
  }

  /**
   * The full pull: for an install whose cursor fell behind the oldest kept journal entry (or that has none and the
   * journal was compacted), the relay's own records as changes, a few recordings at a time. Everything the journal
   * would have said and still holds is in the records: comments, reactions and follows (engage.json), deletions
   * (tombstones), view events and who identified, answered video requests, recorder SDK recordings and call-to-action
   * clicks (the relay logs each in its activity log; the newest RESYNC_CLICKS per recording come back as cta-click
   * changes with their own cursor `x<hash>` and `clickedAt`, which the computer uses to skip clicks it already heard
   * of). The receiving side applies changes by id, so what it already has changes nothing. The cursor `r<head>.<next>` walks the recordings; the last page
   * hands over `c<head>`, the journal's head when the pull began, so what happened meanwhile is read from the journal.
   */
  snapshotPage(entries: readonly { id: string; sdkApp?: string }[], head: number, from: number, limit: number): Promise<Page> {
    return this.serial(async () => {
      const at = this.now().toISOString()
      const changes: Change[] = []
      let index = from
      const requests = (await this.engage.requests()).filter((r) => r.status === 'fulfilled' && r.recordingId)
      const clicks = (await readActivity(this.dataDir, { action: 'cta-click', limit: 10_000 }).catch(() => ({ entries: [] as Activity[] }))).entries
      for (; index < entries.length && changes.length < Math.max(1, limit); index += 1) {
        const { id, sdkApp } = entries[index]!
        const rec = await this.library.get(id).catch(() => undefined)
        if (!rec) continue
        const body: ChangeBody[] = []
        const value = await this.engage.read(id)
        const d = diffAgainst(value, EMPTY_SNAPSHOT, at)
        body.push(...d.comments.map((comment): ChangeBody => ({ type: 'comment', comment })))
        body.push(...d.reactions.map((reaction): ChangeBody => ({ type: 'reaction', reaction })))
        body.push(...d.follows.map((follow): ChangeBody => ({ type: 'follow', follow })))
        body.push(...(await this.tombstones(id)).map((tomb): ChangeBody => ({ type: 'gone', tomb })))
        const events = await readEvents(this.library, id)
        const identified = new Set<string>()
        for (const event of events) {
          body.push({ type: 'view', event })
          if (event.email && !identified.has(`${event.shareId}|${event.email}`)) {
            identified.add(`${event.shareId}|${event.email}`)
            body.push({ type: 'identify', shareId: event.shareId, email: event.email })
          }
        }
        for (const r of requests.filter((x) => x.recordingId === id)) {
          body.push({ type: 'request-answer', requestId: r.id, fulfilledBy: r.fulfilledBy ?? 'Someone', fulfilledAt: r.fulfilledAt ?? at, durationMs: rec.durationMs, title: r.title, note: rec.summary })
        }
        const share = sdkApp ? await getShare(this.library, id).catch(() => undefined) : undefined
        if (sdkApp && share) {
          body.push({ type: 'sdk-recording', appId: sdkApp, appName: sdkApp, origin: '', guest: '', recording: { title: rec.title, summary: rec.summary, createdAt: rec.createdAt, mode: rec.mode, video: rec.video ?? 'video.webm', durationMs: rec.durationMs }, share })
        }
        const cursor = `r${head}.${index + 1}`
        changes.push(...body.map((b): Change => ({ ...b, seq: 0, cursor, at, recordingId: id })))
        for (const click of clicks.filter((a) => a.target === id && a.actor !== 'owner').slice(0, RESYNC_CLICKS).reverse()) {
          const label = click.detail ?? ''
          const key = createHash('sha256').update(`${id}|${click.at}|${click.actor}|${label}`).digest('hex').slice(0, 24)
          changes.push({ type: 'cta-click', title: `${click.actor} clicked "${label}" on "${rec.title}"`, body: value.ctas.find((c) => c.label === label)?.url ?? '', clickedAt: click.at, seq: 0, cursor: `x${key}`, at, recordingId: id })
        }
      }
      const more = index < entries.length
      return { changes, cursor: more ? `r${head}.${index}` : `c${head}`, more, resync: true }
    })
  }

  /** After a request page took a recording: every fulfilled request not yet journalled. */
  afterRequest(): Promise<number> {
    return this.serial(async () => {
      const seen = await this.readSeen()
      let n = 0
      for (const r of await this.engage.requests()) {
        if (r.status !== 'fulfilled' || !r.recordingId || seen.requests.includes(r.id)) continue
        const rec = await this.engage.recording(r.recordingId)
        await this.journal.append(r.recordingId, [{
          type: 'request-answer', requestId: r.id, fulfilledBy: r.fulfilledBy ?? 'Someone', fulfilledAt: r.fulfilledAt ?? this.now().toISOString(),
          durationMs: rec?.durationMs ?? 0, title: r.title, note: rec?.summary ?? '',
        }])
        seen.requests = [...seen.requests, r.id].slice(-5000)
        n += 1
      }
      if (n) await this.writeSeen(seen)
      return n
    })
  }
}

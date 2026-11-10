/**
 * What happened on the relay that the computer has to hear about: views, comments, reactions, replies, follows,
 * call-to-action clicks, identified emails and video request answers. The relay keeps these in its own stores exactly
 * as a FormRec does (share-events.jsonl, engage.json, the requests); this file adds the ordered journal
 * <data>/relay/changes.jsonl that GET /relay-api/changes reads with a cursor, and the capture that fills it:
 * after a viewer's request finishes, engage.json is compared with what was last seen and the difference is appended.
 * The owner's own merges (POST /relay-api/recordings/:id/engage) are captured first and marked seen, so they never
 * come back as news. Idempotent by id on the receiving side (merge.ts).
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite, type Library } from '../store/library.js'
import { EngageSchema, type Comment, type Engage, type Reaction } from '../features/engage/model.js'
import { readSidecar, writeSidecar } from '../features/store.js'
import type { EngageStore } from '../features/engage/store.js'
import type { Share, ShareEvent } from '../features/share/model.js'
import { addTombstones, diffAgainst, EMPTY_SNAPSHOT, mergeEngage, snapshotOf, type EngageDelta, type Snapshot, type Tombstone } from './merge.js'

export type ChangeBody =
  | { type: 'view'; event: ShareEvent }
  | { type: 'identify'; shareId: string; email: string }
  | { type: 'comment'; comment: Comment }
  | { type: 'reaction'; reaction: Reaction }
  | { type: 'follow'; follow: { personId: string; since: string } }
  | { type: 'gone'; tomb: Tombstone }
  | { type: 'cta-click'; title: string; body: string }
  | { type: 'sdk-recording'; appId: string; appName: string; origin: string; guest: string; recording: { title: string; summary: string; createdAt: string; mode: 'walkthrough' | 'screen' | 'camera' | 'audio'; video: string; durationMs: number }; share: Share }
  | { type: 'request-answer'; requestId: string; fulfilledBy: string; fulfilledAt: string; durationMs: number; title: string; note: string }

export type Change = ChangeBody & { seq: number; cursor: string; at: string; recordingId: string }

const JOURNAL_CAP = 64 * 1024 * 1024

export class Journal {
  private chain: Promise<unknown> = Promise.resolve()
  private next: number | undefined

  constructor(private readonly dataDir: string, private readonly now: () => Date) {}

  private get file(): string {
    return path.join(this.dataDir, 'relay', 'changes.jsonl')
  }

  private async lines(): Promise<Change[]> {
    const text = await readFile(this.file, 'utf8').catch(() => '')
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

  append(recordingId: string, bodies: ChangeBody[]): Promise<Change[]> {
    if (bodies.length === 0) return Promise.resolve([])
    const run = this.chain.then(async () => {
      if (this.next === undefined) this.next = ((await this.lines()).at(-1)?.seq ?? 0) + 1
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const at = this.now().toISOString()
      const made = bodies.map((b): Change => {
        const seq = this.next!
        this.next = seq + 1
        return { ...b, seq, cursor: `c${seq}`, at, recordingId }
      })
      const size = await readFile(this.file).then((b) => b.length, () => 0)
      if (size > JOURNAL_CAP) throw new Error('the changes journal is full; sync the computer to drain it')
      await appendFile(this.file, made.map((c) => `${JSON.stringify(c)}\n`).join(''), { mode: 0o600 })
      return made
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Changes after a cursor ("" or "c0" for the beginning), oldest first, and the cursor to ask next. */
  async since(cursor: string, limit = 500): Promise<{ changes: Change[]; cursor: string; more: boolean }> {
    await this.chain.catch(() => undefined)
    const after = /^c(\d{1,12})$/.exec(cursor)?.[1] ?? '0'
    const all = (await this.lines()).filter((c) => c.seq > Number(after))
    const changes = all.slice(0, Math.max(1, Math.min(2000, limit)))
    return { changes, cursor: changes.length ? changes[changes.length - 1]!.cursor : cursor || 'c0', more: all.length > changes.length }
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
      return SeenSchema.parse(JSON.parse(await readFile(this.seenFile, 'utf8')))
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

/**
 * The engage store: one recording's engage.json, and the library-wide files in <data>/engage/. Writes to one file are
 * serialised (a chain per file) so two viewers commenting at once never lose a comment. Every handler in handlers.ts
 * goes through here; nothing else writes these files.
 */
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { readBytes, readText } from '../../store/sealed.js'
import type { z } from 'zod'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import { logActivity, readActivity, redactActivityDetail } from '../workspace/activity.js'
import { readAccount, readPeople, setAccount } from '../workspace/people.js'
import { videoSettings, type VideoSettings } from '../workspace/video-settings.js'
import { ACTIVITY_KINDS, type History } from './model.js'
import {
  ActivitySchema, EngageSchema, FEATURE_ID, HistorySchema, NotificationsSchema, PeopleSchema, PlaysSchema, RequestsSchema,
  SettingsSchema, ShareEventSchema,
  type Activity, type Engage, type Notification, type NotifyKind, type Person, type Settings,
} from './model.js'

/** Engage's switch names as the workspace's video settings call them. */
export function switchesToVideo(s: Partial<Engage['switches']>): Partial<VideoSettings> {
  const { showViewCount, ...rest } = s
  return showViewCount === undefined ? rest : { ...rest, viewCounts: showViewCount }
}

type Play = z.infer<typeof PlaysSchema>['items'][number]
const WEEK_MS = 7 * 24 * 3600_000

/** The one play log (<data>/engage/plays.json): every play in the owner's app, logged once. The library reads it too. */
export async function readPlays(dataDir: string): Promise<Play[]> {
  return ((await readFeatureJson(dataDir, FEATURE_ID, 'plays', PlaysSchema).catch(() => undefined)) ?? { items: [] }).items
}

/**
 * The video history from the plays: one entry per recording, newest first, with where it was last left; it starts over
 * after a week without watching (R4-20), so plays before a gap longer than a week are left out.
 */
export function playHistory(plays: readonly Play[], limit = 200): { recordingId: string; at: string; positionMs: number }[] {
  const sorted = [...plays].sort((a, b) => b.at.localeCompare(a.at))
  const out: { recordingId: string; at: string; positionMs: number }[] = []
  const seen = new Set<string>()
  let previous: string | undefined
  for (const p of sorted) {
    if (previous && Date.parse(previous) - Date.parse(p.at) > WEEK_MS) break
    previous = p.at
    if (seen.has(p.recordingId)) continue
    seen.add(p.recordingId)
    out.push({ recordingId: p.recordingId, at: p.at, positionMs: p.positionMs })
    if (out.length >= limit) break
  }
  return out
}

/** Who is acting: the owner of this FormRec, or a viewer the share page identified (name, maybe email). */
export interface Viewer {
  id: string
  name: string
  email?: string
  /** The owner moderates: resolves, edits and deletes anyone's comments, edits CTAs and tasks. */
  owner: boolean
}

export const OWNER_ID = 'owner'

/** A short random id for comments, reactions and the rest. */
export function newId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

/** The viewer id the share page's identity maps to: by email when there is one, else by the share page's own id. */
export function viewerIdFor(input: { email?: string; id?: string; name?: string }): string {
  const key = (input.email ?? input.id ?? input.name ?? 'anonymous').toLowerCase()
  let hash = 0
  for (const ch of key) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0
  const slug = key.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'viewer'
  return `v-${slug}-${hash.toString(36)}`.slice(0, 41)
}

export interface EngageEvents {
  notification: [Notification]
  digest: [DigestValue]
}

export interface DigestValue {
  since: string
  until: string
  views: number
  comments: number
  reactions: number
  ctaClicks: number
  replies: number
  recordings: { id: string; title: string; views: number; comments: number }[]
}

export class EngageStore {
  readonly events = new EventEmitter<EngageEvents>()
  private chains = new Map<string, Promise<unknown>>()

  constructor(readonly library: Library, readonly dataDir: string, readonly now: () => Date = () => new Date()) {}

  iso(): string {
    return this.now().toISOString()
  }

  /** Run fn after every earlier write to the same key, so read-modify-write never interleaves. */
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.chains.get(key) ?? Promise.resolve()
    const run = before.then(fn, fn)
    this.chains.set(key, run.catch(() => undefined))
    return run
  }

  async recording(id: string): Promise<Recording | undefined> {
    try {
      return await this.library.get(id)
    } catch {
      return undefined
    }
  }

  /** The recording's engage.json with its viewer switches from the workspace's per-video settings (their one owner). */
  async read(recordingId: string): Promise<Engage> {
    const value = (await readSidecar(this.library, recordingId, FEATURE_ID, EngageSchema)) ?? EngageSchema.parse({})
    const v = await videoSettings(this.library, recordingId)
    return { ...value, switches: { comments: v.comments, reactions: v.reactions, replies: v.replies, showViewCount: v.viewCounts, notifyComments: v.notifyComments } }
  }

  /** Change one recording's engage.json: fn gets a copy and returns the new value (values, never edited in place). */
  update(recordingId: string, fn: (value: Engage) => Engage | Promise<Engage>): Promise<Engage> {
    return this.serial(`rec:${recordingId}`, async () => {
      const next = await fn(structuredClone(await this.read(recordingId)))
      return writeSidecar(this.library, recordingId, FEATURE_ID, EngageSchema, next)
    })
  }

  /**
   * Replace the text of comments (redaction): the comment itself, the notification bodies made from it and the
   * activity log's lines that kept its first characters, so none of the old text stays anywhere engage wrote it.
   */
  async rewriteComments(recordingId: string, changes: ReadonlyMap<string, string>): Promise<void> {
    const old = new Map<string, string>()
    await this.update(recordingId, (v) => ({
      ...v,
      comments: v.comments.map((c) => {
        const next = changes.get(c.id)
        if (next === undefined || next === c.text) return c
        old.set(c.id, c.text)
        return { ...c, text: next, editedAt: this.iso() }
      }),
    }))
    if (old.size === 0) return
    await this.updateLib('notifications', NotificationsSchema, (value) => ({
      ...value,
      items: value.items.map((n) => {
        const was = n.commentId ? old.get(n.commentId) : undefined
        return was !== undefined && n.body === was.slice(0, 600) ? { ...n, body: changes.get(n.commentId!)!.slice(0, 600) } : n
      }),
    }))
    const heads = new Map([...old].map(([id, was]) => [was.slice(0, 120), changes.get(id)!.slice(0, 120)]))
    const kinds = new Set(['comment', 'reply', 'edit'])
    await redactActivityDetail(this.dataDir, (e) => (e.target === recordingId && kinds.has(e.action) && e.detail !== undefined ? heads.get(e.detail) : undefined))
  }

  private async readLib<T>(name: string, schema: z.ZodType<T>): Promise<T> {
    return (await readFeatureJson(this.dataDir, FEATURE_ID, name, schema)) ?? schema.parse({})
  }

  private updateLib<T>(name: string, schema: z.ZodType<T>, fn: (value: T) => T): Promise<T> {
    return this.serial(`lib:${name}`, async () => writeFeatureJson(this.dataDir, FEATURE_ID, name, schema, fn(await this.readLib(name, schema))))
  }

  /**
   * The notification settings. The owner's name and email are the workspace account's (Settings, People: the one
   * owner identity); engage's own ownerName is only the fallback while the account has no name.
   */
  async settings(): Promise<Settings> {
    const [s, account] = await Promise.all([this.readLib('settings', SettingsSchema), readAccount(this.dataDir)])
    return { ...s, ownerName: account.name || s.ownerName, ownerEmail: account.email || s.ownerEmail }
  }

  /** Change the settings; a new owner name or email goes to the workspace account, its one owner. */
  async setSettings(patch: unknown): Promise<Settings> {
    const p = (patch ?? {}) as { ownerName?: unknown; ownerEmail?: unknown }
    const saved = await this.updateLib('settings', SettingsSchema, (current) => SettingsSchema.parse(deepMerge(current, patch)))
    if (p.ownerName !== undefined || p.ownerEmail !== undefined) {
      await setAccount(this.dataDir, { ...(p.ownerName !== undefined ? { name: saved.ownerName } : {}), ...(p.ownerEmail !== undefined ? { email: saved.ownerEmail ?? '' } : {}) })
    }
    return this.settings()
  }

  /**
   * Who mentions can name: the owner (the workspace account), the active people the workspace knows (Settings,
   * People, the one contact list; their ids are the ones a share page gives the same email), and viewers share pages
   * identified who are not in it.
   */
  async people(): Promise<Person[]> {
    const settings = await this.settings()
    const [{ people }, known] = await Promise.all([this.readLib('people', PeopleSchema), readPeople(this.dataDir).catch(() => ({ people: [], groups: [] }))])
    const owner: Person = { id: OWNER_ID, name: settings.ownerName, email: settings.ownerEmail, kind: 'owner', firstSeen: '1970-01-01T00:00:00.000Z', lastSeen: this.iso() }
    const contacts: Person[] = known.people.filter((p) => p.active).map((p) => ({ id: viewerIdFor({ email: p.email }), name: p.name, email: p.email, kind: 'viewer', firstSeen: p.addedAt, lastSeen: p.addedAt }))
    const ids = new Set([OWNER_ID, ...contacts.map((c) => c.id)])
    const inactive = new Set(known.people.filter((p) => !p.active).map((p) => p.email))
    return [owner, ...contacts, ...people.filter((p) => !ids.has(p.id) && !(p.email && inactive.has(p.email)))]
  }

  /** Remember a viewer the share page identified, so mentions can find them later. */
  async remember(viewer: Viewer): Promise<void> {
    if (viewer.owner) return
    const at = this.iso()
    await this.updateLib('people', PeopleSchema, (value) => {
      const known = value.people.find((p) => p.id === viewer.id)
      const others = value.people.filter((p) => p.id !== viewer.id)
      return { people: [...others, { id: viewer.id, name: viewer.name, email: viewer.email ?? known?.email, kind: 'viewer' as const, firstSeen: known?.firstSeen ?? at, lastSeen: at }].slice(-5000) }
    })
  }

  async notifications(): Promise<{ items: Notification[]; scannedBytes: Record<string, number> }> {
    return this.readLib('notifications', NotificationsSchema)
  }

  /** Add a notification when its kind is turned on in the settings. Returns it, or undefined when muted. */
  async notify(input: Omit<Notification, 'id' | 'at' | 'read'>): Promise<Notification | undefined> {
    const settings = await this.settings()
    if (!settings.kinds[input.kind as NotifyKind]) return undefined
    const item: Notification = { ...input, id: newId('n'), at: this.iso(), read: false }
    await this.updateLib('notifications', NotificationsSchema, (value) => ({ ...value, items: [...value.items, item].slice(-2000) }))
    this.events.emit('notification', item)
    return item
  }

  markRead(ids: string[] | 'all'): Promise<unknown> {
    return this.updateLib('notifications', NotificationsSchema, (value) => ({
      ...value,
      items: value.items.map((n) => (ids === 'all' || ids.includes(n.id) ? { ...n, read: true } : n)),
    }))
  }

  setScanned(file: string, bytes: number): Promise<unknown> {
    return this.updateLib('notifications', NotificationsSchema, (value) => ({ ...value, scannedBytes: { ...value.scannedBytes, [file]: bytes } }))
  }

  /**
   * Engage's view of the one activity log (the workspace's activity.jsonl): its own kinds, oldest first, in engage's
   * shape for the Activity route and CSV. Everything else in the log is in Settings, Activity.
   */
  async activity(): Promise<Activity[]> {
    const [{ entries }, settings] = await Promise.all([readActivity(this.dataDir, { limit: 10_000 }), this.settings()])
    const kinds = new Set<string>(ACTIVITY_KINDS)
    const out: Activity[] = []
    for (const e of entries) {
      if (!kinds.has(e.action)) continue
      const own = e.actor === 'owner' || e.actor === 'agent' || e.actor === 'system'
      out.push({
        at: e.at, kind: e.action as Activity['kind'],
        actorId: own ? OWNER_ID : e.actor.includes('@') ? viewerIdFor({ email: e.actor }) : viewerIdFor({ name: e.actor }),
        actorName: (own ? settings.ownerName : e.actor).slice(0, 80),
        recordingId: e.target, detail: (e.detail ?? '').slice(0, 300),
      })
    }
    return out.reverse()
  }

  /** Comments, reactions, views and the rest go in the workspace's one activity log (engage keeps none of its own). */
  async log(viewer: Viewer, kind: Activity['kind'], recordingId: string | undefined, detail = ''): Promise<unknown> {
    return logActivity(this.dataDir, { actor: viewer.owner ? 'owner' : (viewer.email ?? viewer.name).slice(0, 254) || 'viewer', action: kind, target: recordingId, detail: detail.slice(0, 300) || undefined }, this.now())
  }

  /** Video history (R4-20), read from the one play log (plays.json): see playHistory. */
  async history(): Promise<History> {
    return { items: playHistory(await this.plays()) }
  }

  /**
   * Kept for callers: a play is logged once, by addPlay, and the history is read from the plays, so there is nothing
   * more to write here.
   */
  watched(_recordingId: string, _positionMs: number): Promise<unknown> {
    return Promise.resolve()
  }

  async requests() {
    return (await this.readLib('requests', RequestsSchema)).items
  }

  updateRequests(fn: (items: z.infer<typeof RequestsSchema>['items']) => z.infer<typeof RequestsSchema>['items']) {
    return this.updateLib('requests', RequestsSchema, (value) => ({ items: fn(value.items) }))
  }

  async plays() {
    return (await this.readLib('plays', PlaysSchema)).items
  }

  addPlay(play: z.infer<typeof PlaysSchema>['items'][number]): Promise<unknown> {
    return this.updateLib('plays', PlaysSchema, (value) => ({ items: [...value.items, play].slice(-20000) }))
  }

  /** The share files this store reads: <data>/share/share-events.jsonl and each recording's own share-events.jsonl. */
  shareEventFiles(recordingId?: string): string[] {
    const files = [path.join(this.dataDir, 'share', 'share-events.jsonl')]
    if (recordingId) files.push(path.join(this.library.folder(recordingId), 'share-events.jsonl'))
    return files
  }

  /** The share agent's events, parsed leniently; lines that do not parse are skipped. */
  async shareEvents(recordingId?: string): Promise<ShareEvent[]> {
    const out: ShareEvent[] = []
    const shares = await this.shareIndex()
    for (const file of this.shareEventFiles(recordingId)) out.push(...parseShareEvents(await readText(file).catch(() => ''), this.recordingOfFile(file) ?? recordingId, shares))
    return recordingId ? out.filter((e) => e.recordingId === recordingId) : out
  }

  /** The share feature's index (<data>/share/index.json: shareId to recording id), read defensively. */
  async shareIndex(): Promise<Record<string, string>> {
    try {
      const value = JSON.parse(await readText(path.join(this.dataDir, 'share', 'index.json'))) as { shares?: unknown }
      const shares = value.shares && typeof value.shares === 'object' ? value.shares as Record<string, unknown> : {}
      return Object.fromEntries(Object.entries(shares).filter((e): e is [string, string] => typeof e[1] === 'string'))
    } catch {
      return {}
    }
  }

  /** The recording a per-recording events file belongs to (<data>/recordings/<id>/share-events.jsonl), else undefined. */
  recordingOfFile(file: string): string | undefined {
    const dir = path.dirname(file)
    if (path.dirname(dir) !== this.library.root) return undefined
    const id = path.basename(dir)
    try {
      return this.library.folder(id) === dir ? id : undefined
    } catch {
      return undefined
    }
  }

  /** Lines added to a share-events file since `from` bytes (for first-view notifications), and the new size. */
  async shareTail(file: string, from: number): Promise<{ events: ShareEvent[]; size: number }> {
    const all = await readBytes(file).catch(() => undefined)
    if (!all) return { events: [], size: 0 }
    const start = all.length < from ? 0 : from
    if (all.length === start) return { events: [], size: all.length }
    const text = all.subarray(start, start + Math.min(all.length - start, 8 * 1024 * 1024)).toString('utf8')
    const cut = text.lastIndexOf('\n') + 1
    return { events: parseShareEvents(text.slice(0, cut), this.recordingOfFile(file), await this.shareIndex()), size: start + Buffer.byteLength(text.slice(0, cut)) }
  }
}

/** A share event in one shape, whatever spelling the line used. */
export interface ShareEvent {
  type: 'start' | 'progress' | 'complete' | 'cta-click'
  at: string
  recordingId: string
  viewerId: string
  viewId: string
  email?: string
  name?: string
  positionMs: number
  durationMs?: number
  ctaId?: string
}

const TYPE_ALIASES: Record<string, ShareEvent['type']> = {
  start: 'start', started: 'start', 'view-start': 'start', 'view-started': 'start', view_start: 'start', view_started: 'start', view: 'start',
  progress: 'progress', heartbeat: 'progress', 'view-progress': 'progress',
  complete: 'complete', completed: 'complete', 'view-complete': 'complete', 'view-completed': 'complete', ended: 'complete',
  'cta-click': 'cta-click', cta_click: 'cta-click', 'cta-clicked': 'cta-click', cta: 'cta-click',
  // The share page's player events: a play or a pause says where the viewer was. Seeks, speed and downloads say
  // nothing about what was watched and are skipped.
  play: 'progress', pause: 'progress',
}

/**
 * Lines of a share-events file in one shape. Both spellings are read: the agreed one (at or t, viewId, positionMs,
 * recordingId) and what the share listener's appendEvent writes (ts, visit, atMs, shareId, label for a CTA). The
 * recording comes from the line, else the share index (shareId), else the file's own recording.
 */
export function parseShareEvents(text: string, fallbackRecording?: string, shares: Record<string, string> = {}): ShareEvent[] {
  const out: ShareEvent[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      continue
    }
    const parsed = ShareEventSchema.safeParse(raw)
    if (!parsed.success) continue
    const e = parsed.data
    const type = TYPE_ALIASES[e.type.toLowerCase()]
    const fromShare = e.shareId && Object.hasOwn(shares, e.shareId) ? shares[e.shareId] : undefined
    const recordingId = e.recordingId ?? fromShare ?? fallbackRecording
    if (!type || !recordingId) continue
    const when = e.at ?? e.t ?? e.ts
    const at = typeof when === 'number' ? new Date(when).toISOString() : when && !Number.isNaN(Date.parse(when)) ? new Date(when).toISOString() : undefined
    if (!at) continue
    const email = e.email?.trim().toLowerCase() || undefined
    const session = e.viewId ?? e.sessionId ?? e.visit
    const viewerId = email ? viewerIdFor({ email }) : viewerIdFor({ id: e.viewerId ?? session ?? 'anonymous' })
    out.push({
      type, at, recordingId, viewerId,
      viewId: (session ?? `${viewerId}-${at.slice(0, 13)}`).slice(0, 80),
      email, name: e.name?.trim() || undefined,
      positionMs: Math.round(e.positionMs ?? e.atMs ?? e.watchedMs ?? 0),
      durationMs: e.durationMs, ctaId: e.ctaId ?? e.label,
    })
  }
  return out
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !base || typeof base !== 'object') return patch === undefined ? base : patch
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) out[k] = deepMerge(out[k], v)
  return out
}

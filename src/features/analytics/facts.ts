/**
 * Builds the analytics tables (schema.ts) from what FormRec keeps on this computer: the share listener's
 * share-events.jsonl (per recording and library-wide), the plays in this app (engage/plays.json), engage's comments and
 * reactions, the library's organisation, the share index and the workspace's people and activity log. Nothing is
 * stored: every run reads the files and derives the rows, so the tables always agree with Insights.
 *
 * A view is judged exactly as engage's insights judge it (engage/insights.ts: 5 seconds, 75 percent, the end or a CTA
 * click make a view; watch time is the whole length when finished, else the furthest point), so `qualified` rows add up
 * to the numbers on the Insights page.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { EngageStore, viewerIdFor } from '../engage/store.js'
import { ShareEventSchema, type Engage } from '../engage/model.js'
import { LibraryStore } from '../library/store.js'
import { listShares } from '../share/store.js'
import { readActivity } from '../workspace/activity.js'
import { readPeople } from '../workspace/people.js'
import type { Row } from './schema.js'

export interface Source {
  library: Library
  dataDir: string
  now(): Date
}

export type Tables = Record<string, Row[]>

const MIN_VIEW_MS = 5000

const sha = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 24)

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const t = typeof value === 'number' ? value : Date.parse(value)
  return Number.isNaN(t) ? undefined : new Date(t).toISOString()
}

/** One event of a visit, in one shape whichever spelling the line used (engage/store.ts parseShareEvents has the same set). */
interface Ev {
  kind: 'view' | 'play' | 'pause' | 'seek' | 'progress' | 'complete' | 'speed' | 'cta' | 'download'
  at: string
  pos: number
  recordingId: string
  shareId?: string
  visit: string
  email?: string
  name?: string
  viewerKey?: string
  label?: string
  speed?: number
  quality?: number
  eventId: string
}

const KIND: Record<string, Ev['kind']> = {
  view: 'view', start: 'view', started: 'view', 'view-start': 'view', 'view-started': 'view', view_start: 'view', view_started: 'view',
  play: 'play', pause: 'pause', seek: 'seek', progress: 'progress', heartbeat: 'progress', 'view-progress': 'progress',
  complete: 'complete', completed: 'complete', 'view-complete': 'complete', 'view-completed': 'complete', ended: 'complete',
  speed: 'speed', cta: 'cta', 'cta-click': 'cta', cta_click: 'cta', 'cta-clicked': 'cta', download: 'download',
}

function parseEvents(text: string, fallbackRecording: string | undefined, shares: Record<string, string>): Ev[] {
  const out: Ev[] = []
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
    const e = parsed.data as Record<string, unknown> & typeof parsed.data
    const kind = KIND[e.type.toLowerCase()]
    const recordingId = e.recordingId ?? (e.shareId && Object.hasOwn(shares, e.shareId) ? shares[e.shareId] : undefined) ?? fallbackRecording
    const at = iso(e.at ?? e.t ?? e.ts)
    if (!kind || !recordingId || !at) continue
    const email = e.email?.trim().toLowerCase() || undefined
    const session = e.viewId ?? e.sessionId ?? e.visit
    const viewerKey = e.viewerId ?? session
    out.push({
      kind, at, recordingId, shareId: e.shareId, visit: (session ?? `${viewerIdFor({ email, id: viewerKey ?? 'anonymous' })}-${at.slice(0, 13)}`).slice(0, 80),
      email, name: e.name?.trim() || undefined, viewerKey, label: e.label ?? e.ctaId,
      pos: Math.round(e.positionMs ?? e.atMs ?? e.watchedMs ?? 0),
      speed: typeof e['speed'] === 'number' && e['speed'] > 0 ? e['speed'] : undefined,
      quality: typeof e['quality'] === 'number' && e['quality'] > 0 ? Math.round(e['quality']) : undefined,
      eventId: sha(`${recordingId}\n${line}`),
    })
  }
  return out
}

interface PlayLike { recordingId: string; viewerId: string; viewId: string; type: string; positionMs: number; at: string }

function playEvents(plays: readonly PlayLike[]): (Ev & { owner: boolean })[] {
  return plays.map((p) => ({
    kind: p.type === 'complete' ? 'complete' : p.type === 'start' ? 'view' : 'progress', at: iso(p.at) ?? p.at, pos: p.positionMs,
    recordingId: p.recordingId, visit: p.viewId, viewerKey: p.viewerId, owner: p.viewerId === 'owner', eventId: sha(`${p.recordingId}\n${p.viewId}\n${p.type}\n${p.at}`),
  }))
}

const bool = (v: boolean): boolean => v

function viewRows(rec: Recording, events: (Ev & { owner?: boolean })[], share: { shareId: string; speed: number } | undefined, source: 'share' | 'local'): Row[] {
  const duration = Math.max(1, rec.durationMs)
  const byVisit = new Map<string, (Ev & { owner?: boolean })[]>()
  for (const e of events) byVisit.set(e.visit, [...(byVisit.get(e.visit) ?? []), e])
  const rows: Row[] = []
  for (const [visit, list] of byVisit) {
    const sorted = [...list].sort((a, b) => a.at.localeCompare(b.at))
    const watching = sorted.filter((e) => e.kind === 'view' || e.kind === 'play' || e.kind === 'pause' || e.kind === 'progress' || e.kind === 'complete')
    const furthest = Math.min(duration, Math.max(0, ...watching.map((e) => e.pos)))
    const cta = sorted.filter((e) => e.kind === 'cta').length
    const done = watching.some((e) => e.kind === 'complete') || furthest >= duration * 0.95
    const qualified = done || furthest >= MIN_VIEW_MS || furthest >= duration * 0.75 || cta > 0
    const watched = done ? duration : furthest
    const email = sorted.find((e) => e.email)?.email
    const name = sorted.find((e) => e.name)?.name
    const owner = sorted.some((e) => e.owner === true)
    const viewerId = owner ? 'owner' : email ? viewerIdFor({ email }) : viewerIdFor({ id: sorted.find((e) => e.viewerKey)?.viewerKey ?? visit })
    rows.push({
      recording_id: rec.id, view_id: visit, share_id: sorted.find((e) => e.shareId)?.shareId ?? share?.shareId ?? null, source,
      viewer_id: viewerId, viewer_name: owner ? 'You' : name ?? email ?? null, viewer_email: email ?? null, is_owner: bool(owner),
      started_at: sorted[0]!.at, percent: Math.round((watched / duration) * 1000) / 10, watched_ms: watched, duration_ms: rec.durationMs,
      plays: sorted.filter((e) => e.kind === 'play').length, seeks: sorted.filter((e) => e.kind === 'seek').length,
      speed: [...sorted].reverse().find((e) => e.speed !== undefined)?.speed ?? share?.speed ?? 1,
      quality: [...sorted].reverse().find((e) => e.quality !== undefined)?.quality ?? null,
      cta_clicks: cta, downloads: sorted.filter((e) => e.kind === 'download').length, completed: done, qualified,
      updated_at: sorted[sorted.length - 1]!.at,
    })
  }
  return rows
}

function commentRows(rec: Recording, engage: Engage): Row[] {
  return engage.comments.map((c) => ({
    comment_id: c.id, recording_id: rec.id, parent_id: c.parentId ?? null, author_id: c.authorId, author_name: c.authorName, body: c.text,
    at_ms: c.atMs ?? null, has_recorded_reply: c.reply !== undefined, mentions: c.mentions.length, resolved: c.resolved, resolved_at: iso(c.resolvedAt) ?? null,
    created_at: iso(c.createdAt) ?? c.createdAt, edited_at: iso(c.editedAt) ?? null,
    updated_at: [c.createdAt, c.editedAt, c.resolvedAt].map(iso).filter((x): x is string => x !== undefined).sort().at(-1) ?? c.createdAt,
  }))
}

function reactionRows(rec: Recording, engage: Engage): Row[] {
  return engage.reactions.map((r) => ({
    reaction_id: r.id, recording_id: rec.id, kind: r.kind, at_ms: r.atMs, author_id: r.authorId, author_name: r.authorName,
    created_at: iso(r.createdAt) ?? r.createdAt, updated_at: iso(r.createdAt) ?? r.createdAt,
  }))
}

async function read(file: string): Promise<string> {
  return readFile(file, 'utf8').catch(() => '')
}

export async function collectFacts(src: Source): Promise<Tables> {
  const store = new EngageStore(src.library, src.dataDir, () => src.now())
  const recordings = await src.library.list()
  const shares = await listShares(src.library)
  const shareOf = new Map(shares.map((s) => [s.recordingId, s.share]))
  const index = await store.shareIndex()
  const plays = await store.plays()
  const org = await new LibraryStore(src.library, src.dataDir).org()
  const known = await readPeople(src.dataDir).catch(() => ({ people: [], groups: [] }))
  const libraryWide = parseEvents(await read(store.shareEventFiles()[0]!), undefined, index)

  const t: Tables = {}
  for (const name of ['fact_views', 'fact_cta_clicks', 'fact_downloads', 'fact_comments', 'fact_reactions', 'fact_activity']) t[name] = []
  for (const rec of recordings) {
    const events = [...parseEvents(await read(store.shareEventFiles(rec.id)[1]!), rec.id, index), ...libraryWide.filter((e) => e.recordingId === rec.id)]
    const share = shareOf.get(rec.id)
    const own = { shareId: share?.shareId ?? '', speed: share?.speed ?? 1 }
    t['fact_views']!.push(...viewRows(rec, events, share ? own : undefined, 'share'))
    t['fact_views']!.push(...viewRows(rec, playEvents(plays.filter((p) => p.recordingId === rec.id)), undefined, 'local'))
    const viewerOf = (e: Ev): string => (e.email ? viewerIdFor({ email: e.email }) : viewerIdFor({ id: e.viewerKey ?? e.visit }))
    for (const e of events) {
      const base = { event_id: e.eventId, recording_id: rec.id, view_id: e.visit, share_id: e.shareId ?? share?.shareId ?? null, viewer_id: viewerOf(e) }
      if (e.kind === 'cta') t['fact_cta_clicks']!.push({ ...base, label: e.label ?? null, at_ms: e.pos, clicked_at: e.at, updated_at: e.at })
      if (e.kind === 'download') t['fact_downloads']!.push({ ...base, downloaded_at: e.at, updated_at: e.at })
    }
    const engage = await store.read(rec.id)
    t['fact_comments']!.push(...commentRows(rec, engage))
    t['fact_reactions']!.push(...reactionRows(rec, engage))
  }
  const ids = new Set(recordings.map((r) => r.id))
  for (const a of (await readActivity(src.dataDir, { limit: 10_000 })).entries) {
    const at = iso(a.at) ?? a.at
    t['fact_activity']!.push({
      event_id: sha(`${a.at}|${a.actor}|${a.action}|${a.target ?? ''}|${a.detail ?? ''}`), at, action: a.action, actor: a.actor,
      recording_id: a.target && ids.has(a.target) ? a.target : null, target: a.target ?? null, detail: a.detail ?? null, updated_at: at,
    })
  }

  const folderName = new Map(org.folders.map((f) => [f.id, f.name]))
  const tagCount = new Map<string, number>()
  t['dim_recordings'] = recordings.map((rec) => {
    const place = org.placements[rec.id]
    for (const tag of place?.tags ?? []) tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1)
    return {
      recording_id: rec.id, title: rec.title, created_at: iso(rec.createdAt) ?? rec.createdAt, duration_ms: rec.durationMs, source: rec.source, mode: rec.mode,
      folder_id: place?.folderId ?? null, folder_name: place?.folderId ? folderName.get(place.folderId) ?? null : null, archived_at: iso(place?.archivedAt) ?? null,
      tags: (place?.tags ?? []).join(';'), spaces: (place?.spaces ?? []).join(';'), share_id: shareOf.get(rec.id)?.shareId ?? null,
    }
  })
  const groupNames = new Map(known.groups.map((g) => [g.id, g.name]))
  const groupsOf = new Map(known.people.map((p) => [p.email, p.groups.map((g) => groupNames.get(g) ?? g).join(';')]))
  t['dim_people'] = (await store.people()).map((p) => ({
    person_id: p.id, name: p.name, email: p.email ?? null, kind: p.kind, groups: p.email ? groupsOf.get(p.email) ?? '' : '',
    // The owner's times are "now", which would make this table change on every read.
    first_seen: p.kind === 'owner' ? null : iso(p.firstSeen) ?? p.firstSeen, last_seen: p.kind === 'owner' ? null : iso(p.lastSeen) ?? p.lastSeen,
  }))
  t['dim_spaces'] = org.spaces.map((s) => ({ space_id: s.id, name: s.name, visibility: s.visibility, kind: s.kind, members: s.members.length, archived: s.archived, created_at: iso(s.createdAt) ?? s.createdAt }))
  t['dim_tags'] = [...tagCount].sort(([a], [b]) => a.localeCompare(b)).map(([tag, n]) => ({ tag, recordings: n, pinned: org.pinnedTags.includes(tag) }))
  t['dim_recording_tags'] = recordings.flatMap((rec) => (org.placements[rec.id]?.tags ?? []).map((tag) => ({ recording_id: rec.id, tag })))
  t['dim_recording_spaces'] = recordings.flatMap((rec) => (org.placements[rec.id]?.spaces ?? []).map((space_id) => ({ recording_id: rec.id, space_id })))
  t['dim_shares'] = shares.filter((s) => ids.has(s.recordingId)).map(({ recordingId, share }) => ({
    share_id: share.shareId, recording_id: recordingId, privacy: share.privacy, created_at: iso(share.createdAt) ?? share.createdAt, expires_at: iso(share.expiresAt) ?? null,
    download: share.download, require_email: share.requireEmail, listed: share.listed, default_speed: share.speed,
  }))
  return t
}

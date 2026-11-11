/**
 * The object tools' handlers, plain functions over a library so tests call them without a transport. FormRec's
 * "object" is a recording: an async video, a meeting recording (a studio take marked as a meeting, a notetaker run, a
 * Zoom import) or an agent's walkthrough. They are one set, as Loom's MCP V2 object tools are one set:
 *
 * - listObjects: browse by kind, scope (all, shared, unshared), folder, space, tag, who made it, date and words; paged.
 * - objectsContent: up to MAX_BATCH recordings in one call, in the order asked, one result each with its own status
 *   and, per requested component, a status of its own (ready, empty or unavailable, with the reason).
 * - shareObject: share with specific people (a people share), with a note.
 * - interact: a comment or a reaction at a moment, on any kind of recording.
 * - folder create, update and delete: the library's folders (formrec_library_move already puts recordings in them).
 *
 * Nothing here is new storage: it reads and writes through the library, share, engage, transcripts, ai and library
 * stores that own the data.
 */
import path from 'node:path'
import type { Library } from '../../store/library.js'
import { BadId } from '../../store/library.js'
import { readText } from '../../store/sealed.js'
import type { Recording } from '../../model/recording.js'
import { defaultWebDir } from '../../server/http.js'
import { readSidecar } from '../store.js'
import { AiEngine } from '../ai/engine.js'
import { agentPromptText } from '../ai/prompt-text.js'
import { consoleErrorLines, failedRequestLines } from '../ai/bugreport.js'
import { readBugReport } from '../extension/bugreport.js'
import { EngageStore, type Viewer } from '../engage/store.js'
import { addComment, addReaction, getState } from '../engage/handlers.js'
import { LibraryStore } from '../library/store.js'
import { MeetingFileSchema } from '../meetings/meeting-file.js'
import { ZoomFileSchema } from '../zoom/import.js'
import { describe } from '../share/routes.js'
import { runtimeFor } from '../share/runtime.js'
import { getShare, listShares, saveShare } from '../share/store.js'
import { transcriptOf } from '../transcripts/index.js'
import { toText } from '../transcripts/formats.js'
import { REACTION_KINDS } from '../engage/model.js'
import type { FeatureMcpDeps } from '../types.js'

export const MAX_BATCH = 20
export const TRANSCRIPT_CHARS = 12_000
export const RECAP_CHARS = 8_000
export const COMPONENTS = ['summary', 'chapters', 'transcript', 'comments', 'tasks', 'links', 'meeting', 'share', 'dev_log', 'agent_prompt'] as const
export type Component = (typeof COMPONENTS)[number]
export const DEFAULT_COMPONENTS: readonly Component[] = ['summary', 'chapters', 'transcript', 'share']

const AGENT: Viewer = { id: 'agent', name: 'Agent', owner: true }

export type ObjectKind = 'video' | 'meeting'

export interface Part<T = unknown> { status: 'ready' | 'empty' | 'unavailable'; value?: T; reason?: string }
const ready = <T>(value: T): Part<T> => ({ status: 'ready', value })
const empty = (reason: string): Part => ({ status: 'empty', reason })
const unavailable = (reason: string): Part => ({ status: 'unavailable', reason })

async function sidecarOrUndefined<T>(library: Library, id: string, feature: string, schema: Parameters<typeof readSidecar<T>>[3]): Promise<T | undefined> {
  return readSidecar(library, id, feature, schema).catch(() => undefined)
}

/** A meeting recording is one the meetings feature (studio meeting, notetaker) or the Zoom import marked; all else is a video. */
export async function kindOf(library: Library, id: string): Promise<{ kind: ObjectKind; via?: string }> {
  const meeting = await sidecarOrUndefined(library, id, 'meetings', MeetingFileSchema)
  if (meeting) return { kind: 'meeting', via: meeting.via }
  if (await sidecarOrUndefined(library, id, 'zoom', ZoomFileSchema)) return { kind: 'meeting', via: 'zoom' }
  return { kind: 'video' }
}

// --- list ---

export interface ListInput {
  kind?: ObjectKind | 'any'
  scope?: 'all' | 'shared' | 'unshared'
  folder?: string
  space?: string
  tag?: string
  source?: 'person' | 'agent'
  createdAfter?: string
  createdBefore?: string
  query?: string
  limit?: number
  cursor?: string
}

export async function listObjects(deps: Pick<FeatureMcpDeps, 'library' | 'dataDir'>, input: ListInput = {}) {
  const org = await new LibraryStore(deps.library, deps.dataDir, deps.library.events).org()
  const shares = new Map((await listShares(deps.library)).map((s) => [s.recordingId, s.share]))
  const words = (input.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const after = input.createdAfter ? Date.parse(input.createdAfter) : undefined
  const before = input.createdBefore ? Date.parse(input.createdBefore) : undefined
  if ((after !== undefined && Number.isNaN(after)) || (before !== undefined && Number.isNaN(before))) throw new Error('createdAfter and createdBefore are ISO dates, for example 2026-10-01')
  const found: { rec: Recording; kind: ObjectKind; via?: string }[] = []
  for (const rec of await deps.library.list()) {
    const place = org.placements[rec.id]
    if (place?.trashedAt) continue
    if (input.source && rec.source !== input.source) continue
    if (input.scope === 'shared' && !shares.has(rec.id)) continue
    if (input.scope === 'unshared' && shares.has(rec.id)) continue
    if (input.folder && place?.folderId !== input.folder) continue
    if (input.space && !place?.spaces.includes(input.space)) continue
    if (input.tag && !place?.tags.includes(input.tag.replace(/^#/, '').toLowerCase())) continue
    const t = Date.parse(rec.createdAt)
    if ((after !== undefined && t < after) || (before !== undefined && t >= before)) continue
    const hay = `${rec.title} ${rec.summary} ${rec.id}`.toLowerCase()
    if (!words.every((w) => hay.includes(w))) continue
    const k = await kindOf(deps.library, rec.id)
    if (input.kind && input.kind !== 'any' && k.kind !== input.kind) continue
    found.push({ rec, ...k })
  }
  const limit = Math.min(100, Math.max(1, input.limit ?? 25))
  const offset = input.cursor ? Number(input.cursor) : 0
  if (!Number.isInteger(offset) || offset < 0) throw new Error('cursor is the nextCursor of a previous call')
  const page = found.slice(offset, offset + limit)
  const objects = page.map(({ rec, kind, via }) => {
    const place = org.placements[rec.id]
    const share = shares.get(rec.id)
    return {
      id: rec.id, title: rec.title, kind, ...(via ? { via } : {}), source: rec.source, createdAt: rec.createdAt, durationMs: rec.durationMs,
      chapters: rec.chapters.length, ...(place?.folderId ? { folder: place.folderId } : {}), spaces: place?.spaces ?? [], tags: place?.tags ?? [],
      shared: share !== undefined, ...(share ? { privacy: share.privacy } : {}),
    }
  })
  return { objects, count: objects.length, total: found.length, ...(offset + limit < found.length ? { nextCursor: String(offset + limit) } : {}) }
}

// --- batch content ---

export interface ContentInput { ids: string[]; include?: Component[]; maxTranscriptChars?: number; target?: 'claude' | 'cursor' | 'codex' }

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: `${text.slice(0, max)}...`, truncated: true } : { text, truncated: false }
}

export async function objectsContent(deps: FeatureMcpDeps, input: ContentInput) {
  if (input.ids.length === 0) throw new Error('pass at least one recording id')
  if (input.ids.length > MAX_BATCH) throw new Error(`at most ${MAX_BATCH} recordings per call; got ${input.ids.length}`)
  const include = [...new Set(input.include?.length ? input.include : DEFAULT_COMPONENTS)]
  const ctx = { deps, store: new EngageStore(deps.library, deps.dataDir), max: input.maxTranscriptChars ?? TRANSCRIPT_CHARS, target: input.target ?? 'claude', engine: undefined as AiEngine | undefined }
  const trashed = (await new LibraryStore(deps.library, deps.dataDir, deps.library.events).org()).placements
  const objects = []
  for (const id of input.ids) objects.push(trashed[id]?.trashedAt ? trashedResult(id) : await one(ctx, id, include))
  return { objects, requested: input.ids.length, found: objects.filter((o) => o.status === 'ok').length, components: include }
}

/** A recording in the Trash has no content to give: it is reported as trashed, with the way back. */
function trashedResult(id: string) {
  return { id, status: 'trashed' as const, error: `${id} is in the Trash; formrec_library_trash with action "restore" brings it back` }
}

interface Ctx { deps: FeatureMcpDeps; store: EngageStore; max: number; target: 'claude' | 'cursor' | 'codex'; engine: AiEngine | undefined }

async function one(ctx: Ctx, id: string, include: readonly Component[]) {
  let rec: Recording | undefined
  try {
    rec = await ctx.deps.library.get(id)
  } catch (error) {
    return { id, status: 'not_found' as const, error: error instanceof BadId ? `not a recording id: ${id}` : (error as Error).message }
  }
  if (!rec) return { id, status: 'not_found' as const, error: `no recording ${id}; formrec_objects_list has the ids` }
  const { kind, via } = await kindOf(ctx.deps.library, id)
  const content: Record<string, Part> = {}
  for (const name of include) {
    try {
      content[name] = await component(ctx, rec, name)
    } catch (error) {
      content[name] = unavailable((error as Error).message)
    }
  }
  return { id, status: 'ok' as const, title: rec.title, kind, ...(via ? { via } : {}), source: rec.source, createdAt: rec.createdAt, durationMs: rec.durationMs, content }
}

async function aiOutputs(ctx: Ctx, id: string) {
  ctx.engine ??= new AiEngine({
    library: ctx.deps.library, dataDir: ctx.deps.dataDir,
    player: async (rid) => { const base = await ctx.deps.playerBase(); return base ? `${base}#/f/${rid}` : undefined },
  })
  return (await ctx.engine.read(id)).outputs
}

async function component(ctx: Ctx, rec: Recording, name: Component): Promise<Part> {
  const { library, dataDir } = ctx.deps
  switch (name) {
    case 'summary': {
      const text = rec.summary || (await aiOutputs(ctx, rec.id))['summary']?.text || ''
      return text ? ready(text) : empty('no summary yet; formrec_ai_generate makes one')
    }
    case 'chapters': {
      if (rec.chapters.length > 0) return ready(rec.chapters.map((c) => ({ title: c.title, startMs: c.startMs, endMs: c.endMs })))
      const items = (await aiOutputs(ctx, rec.id))['chapters']?.items ?? []
      return items.length > 0 ? ready(items.map((i) => ({ title: i.text, startMs: i.atMs ?? 0 }))) : empty('no chapters yet')
    }
    case 'transcript': {
      const t = await transcriptOf(library, rec.id)
      if (!t || t.segments.length === 0) return empty('no transcript yet; formrec_transcribe makes one')
      const { text, truncated } = cut(toText(t.segments), ctx.max)
      return ready({ language: t.language, text, truncated })
    }
    case 'comments': {
      const s = await getState(ctx.store, AGENT, rec.id)
      return ready({ comments: s.comments, reactions: s.reactions })
    }
    case 'tasks': {
      const s = await getState(ctx.store, AGENT, rec.id)
      return s.tasks.length > 0 ? ready(s.tasks) : empty('no tasks or action items')
    }
    case 'links': {
      const s = await getState(ctx.store, AGENT, rec.id)
      const links = s.ctas.filter((c) => c.enabled).map((c) => ({ label: c.label, url: c.url }))
      return links.length > 0 ? ready(links) : empty('no links attached')
    }
    case 'meeting': return meetingPart(ctx, rec)
    case 'share': {
      const share = await getShare(library, rec.id)
      if (!share) return empty('not shared; formrec_share makes a link')
      const view = await describe(runtimeFor({ library, dataDir, webDir: defaultWebDir(), now: () => new Date() }), { library, now: () => new Date() }, rec.id, share, rec.title)
      return ready({ privacy: share.privacy, links: view.links, expired: view.expired, views: view.views, ...(view.links.length === 0 ? { note: 'sharing on this network is off, so there is no link yet' } : {}) })
    }
    case 'dev_log': {
      const report = await readBugReport(library, rec.id)
      if (!report) return empty('no console and network capture; only the browser extension in Bug report mode records one')
      return ready({ page: report.page.url, consoleErrors: consoleErrorLines(report), failedRequests: failedRequestLines(report) })
    }
    case 'agent_prompt': {
      ctx.engine ??= new AiEngine({ library, dataDir, player: async (rid) => { const base = await ctx.deps.playerBase(); return base ? `${base}#/f/${rid}` : undefined } })
      return ready({ target: ctx.target, text: await agentPromptText(ctx.engine, rec.id, ctx.target) })
    }
  }
}

async function meetingPart(ctx: Ctx, rec: Recording): Promise<Part> {
  const { library } = ctx.deps
  const meeting = await sidecarOrUndefined(library, rec.id, 'meetings', MeetingFileSchema)
  const zoom = await sidecarOrUndefined(library, rec.id, 'zoom', ZoomFileSchema)
  if (!meeting && !zoom) return empty('not a meeting recording')
  const recap = meeting?.recap ? await readText(path.join(library.folder(rec.id), meeting.recap.file)).catch(() => undefined) : undefined
  const tasks = (await getState(ctx.store, AGENT, rec.id)).tasks
  return ready({
    via: meeting?.via ?? 'zoom',
    title: meeting?.title ?? zoom?.topic,
    startedAt: meeting?.startedAt ?? zoom?.startTime,
    ...(meeting?.link ? { link: meeting.link } : {}),
    ...(meeting?.product ? { product: meeting.product } : {}),
    attendees: meeting?.attendees ?? [],
    ...(meeting?.ended ? { ended: meeting.ended } : {}),
    ...(zoom ? { zoom: { meetingId: zoom.meetingId, importedAt: zoom.importedAt, transcriptFromZoom: zoom.files.transcript, chat: zoom.files.chat !== undefined } } : {}),
    recap: recap ? cut(recap, RECAP_CHARS).text : null,
    actionItems: tasks.map((t) => ({ id: t.id, text: t.text, done: t.done, ...(t.atMs !== undefined ? { atMs: t.atMs } : {}) })),
  })
}

// --- share with people ---

export interface ShareInput { id: string; people: string[]; message?: string; expiresInDays?: number }

export async function shareObject(deps: FeatureMcpDeps, input: ShareInput) {
  const rec = await deps.library.get(input.id).catch(() => undefined)
  if (!rec) throw new Error(`no recording ${input.id}; formrec_objects_list has the ids`)
  const old = await getShare(deps.library, input.id)
  const people = [...new Set([...(old?.privacy === 'people' ? old.people : []), ...input.people.map((p) => p.trim().toLowerCase())])]
  const share = await saveShare(deps.library, input.id, { privacy: 'people', people, ...(input.message !== undefined ? { message: input.message } : {}), ...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {}) }, 'agent')
  const view = await describe(runtimeFor({ library: deps.library, dataDir: deps.dataDir, webDir: defaultWebDir(), now: () => new Date() }), { library: deps.library, now: () => new Date() }, input.id, share, rec.title)
  return {
    id: input.id, title: rec.title, privacy: share.privacy, people: share.people, added: input.people.filter((p) => !(old?.people ?? []).includes(p.trim().toLowerCase())).map((p) => p.trim().toLowerCase()),
    links: view.links,
    note: view.links.length === 0
      ? 'The people are on the share, but sharing on this network is off, so there is no link yet. Ask the person to turn it on in Settings, Sharing.'
      : 'Invitation emails go out from the running FormRec app when Settings, Email is set up; this process does not send them. Give each person the link too.',
  }
}

// --- comment or react ---

export interface InteractInput { id: string; type: 'comment' | 'reaction'; text?: string; reaction?: (typeof REACTION_KINDS)[number]; atMs?: number; parentId?: string }

export async function interact(deps: FeatureMcpDeps, input: InteractInput) {
  const store = new EngageStore(deps.library, deps.dataDir)
  const { kind } = await kindOf(deps.library, input.id)
  if (input.type === 'comment') {
    if (!input.text) throw new Error('a comment needs text')
    return { type: 'comment', kind, comment: await addComment(store, AGENT, input.id, { text: input.text, atMs: input.atMs, parentId: input.parentId }) }
  }
  if (!input.reaction) throw new Error(`a reaction needs reaction: one of ${REACTION_KINDS.join(', ')}`)
  return { type: 'reaction', kind, reaction: await addReaction(store, AGENT, input.id, { kind: input.reaction, atMs: input.atMs ?? 0 }) }
}

// --- folders ---

export function folderStore(deps: Pick<FeatureMcpDeps, 'library' | 'dataDir'>): LibraryStore {
  return new LibraryStore(deps.library, deps.dataDir, deps.library.events)
}

export async function folderCreate(deps: FeatureMcpDeps, input: { name: string; parent?: string; space?: string; ids?: string[] }) {
  const store = folderStore(deps)
  // Every recording is checked before the folder exists, so a wrong id leaves nothing behind.
  for (const id of input.ids ?? []) if (!(await deps.library.exists(id))) throw new Error(`no recording ${id}; formrec_objects_list has the ids`)
  const folder = await store.createFolder(input.name, input.parent, input.space)
  const placed = input.ids?.length ? await store.place(input.ids, { folderId: folder.id, spaceId: folder.spaceId, mode: 'move' }) : {}
  return { folder, moved: Object.keys(placed) }
}

export async function folderUpdate(deps: FeatureMcpDeps, input: { id: string; name?: string; parent?: string | null }) {
  if (input.name === undefined && input.parent === undefined) throw new Error('pass a new name, a new parent (null for the top), or both')
  const store = folderStore(deps)
  // The move is the step that can be refused (a cycle, another space), so it goes first; the rename then cannot fail.
  let folder = input.parent !== undefined ? await store.moveFolder(input.id, input.parent ?? undefined) : undefined
  if (input.name !== undefined) folder = await store.renameFolder(input.id, input.name)
  return { folder }
}

export async function folderDelete(deps: FeatureMcpDeps, input: { id: string; confirm: string }) {
  if (input.confirm !== input.id) throw new Error('confirm must repeat the folder id: deleting removes the folder and its subfolders (their recordings go back to the top of the library)')
  return { deleted: await folderStore(deps).deleteFolder(input.id) }
}

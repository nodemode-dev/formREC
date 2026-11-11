/**
 * The engage handlers: pure functions of (store, viewer, request) that return a status and a body (or a file to send).
 * The owner's loopback routes (routes.ts) call them with the owner's identity; the share agent's listener forwards
 * /s-api/<shareId>/engage/... to `handleEngage` with the viewer its share page identified, after checking that the
 * share exists and allows viewing. Nothing here knows about HTTP beyond reading a request body stream for uploads.
 * docs/parity/engage.md lists every path, who may call it and what it returns.
 */
import { readFile } from 'node:fs/promises'
import { readText, sealMediaInPlace } from '../../store/sealed.js'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import { receiveFile, UploadTooLarge } from '../../server/files.js'
import { newId as newRecordingId } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import {
  CTA_STYLES, CtaSchema, HttpUrl, REACTION_KINDS, RecordingSwitchesSchema,
  type Comment, type Cta, type Engage, type Person,
} from './model.js'
import { EngageStore, newId, OWNER_ID, switchesToVideo, type Viewer } from './store.js'
import { setVideoSettings } from '../workspace/video-settings.js'
import { computeInsights, recordingCsv, type RecordingInsights } from './insights.js'

export interface EngageRequest {
  method: string
  /** The path after .../engage/<recordingId>/, split on '/'. */
  path: string[]
  query?: URLSearchParams
  /** The parsed JSON body (for POST, PUT, PATCH). */
  body?: unknown
  /** The raw body, for recorded replies. */
  stream?: Readable
}

export type EngageResult =
  | { status: number; body: unknown }
  | { status: number; file: string; type: string }
  | { status: number; text: string; type: string; filename?: string }

export const REPLY_LIMIT = 200 * 1024 * 1024

const ok = (body: unknown, status = 200): EngageResult => ({ status, body })
const fail = (status: number, error: string): EngageResult => ({ status, body: { error } })

export class EngageError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new EngageError(400, parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return parsed.data
}

const Ms = z.number().int().min(0).max(24 * 3600_000)
const NewComment = z.object({
  text: z.string().trim().min(1).max(4000),
  atMs: Ms.optional(),
  parentId: z.string().max(41).optional(),
  mentions: z.array(z.string().max(41)).max(20).optional(),
})
const EditComment = z.object({ text: z.string().trim().min(1).max(4000).optional(), resolved: z.boolean().optional() })
const NewReaction = z.object({ kind: z.enum(REACTION_KINDS), atMs: Ms })
const NewCta = z.object({
  label: z.string().trim().min(1).max(60), url: HttpUrl, show: z.enum(['whole', 'end', 'window']).optional(),
  startMs: Ms.optional(), endMs: Ms.optional(), style: z.enum(CTA_STYLES).optional(), enabled: z.boolean().optional(),
})
const NewTask = z.object({ text: z.string().trim().min(1).max(400), atMs: Ms.optional() })
const EditTask = z.object({ text: z.string().trim().min(1).max(400).optional(), atMs: Ms.nullable().optional(), done: z.boolean().optional() })

/** What a viewer is shown of a recording's engagement (the owner sees everything). */
export interface EngageState {
  recordingId: string
  title: string
  durationMs: number
  me: { id: string; name: string; owner: boolean; following: boolean }
  switches: Engage['switches']
  comments: Comment[]
  reactions: Engage['reactions']
  ctas: Cta[]
  tasks: Engage['tasks']
  viewCount?: number
}

async function mustRecording(store: EngageStore, id: string): Promise<Recording> {
  const rec = await store.recording(id)
  if (!rec) throw new EngageError(404, `no recording ${id}`)
  return rec
}

export async function getState(store: EngageStore, viewer: Viewer, recordingId: string): Promise<EngageState> {
  const rec = await mustRecording(store, recordingId)
  const value = await store.read(recordingId)
  const state: EngageState = {
    recordingId, title: rec.title, durationMs: rec.durationMs,
    me: { id: viewer.id, name: viewer.name, owner: viewer.owner, following: value.follows.some((f) => f.personId === viewer.id) },
    switches: value.switches,
    comments: value.switches.comments || viewer.owner ? value.comments : [],
    reactions: value.switches.reactions || viewer.owner ? value.reactions : [],
    ctas: viewer.owner ? value.ctas : value.ctas.filter((c) => c.enabled && c.source === 'manual'),
    tasks: value.tasks,
  }
  if (viewer.owner || value.switches.showViewCount) state.viewCount = (await insightsFor(store, recordingId, rec)).views
  return state
}

/** The people a mention can name. Viewers see names only; the owner also sees emails. */
export async function listPeople(store: EngageStore, viewer: Viewer): Promise<Pick<Person, 'id' | 'name' | 'kind' | 'email'>[]> {
  return (await store.people()).map((p) => ({ id: p.id, name: p.name, kind: p.kind, ...(viewer.owner && p.email ? { email: p.email } : {}) }))
}

/** Mentions: the ids the client picked that are people, and any @Name written in the text. */
export function findMentions(text: string, picked: string[], people: Pick<Person, 'id' | 'name'>[]): string[] {
  const lower = text.toLowerCase()
  const out = new Set(picked.filter((id) => people.some((p) => p.id === id)))
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    const at = `@${p.name.toLowerCase()}`
    for (let i = lower.indexOf(at); i >= 0; i = lower.indexOf(at, i + 1)) {
      if (!/[a-z0-9]/.test(lower.charAt(i + at.length))) { out.add(p.id); break }
    }
  }
  return [...out].slice(0, 20)
}

/** The words spoken at ms, from the recording's captions.vtt (empty when there are none). */
export async function snippetAt(store: EngageStore, recordingId: string, ms: number | undefined): Promise<string | undefined> {
  if (ms === undefined) return undefined
  const text = await readText(path.join(store.library.folder(recordingId), 'captions.vtt')).catch(() => '')
  for (const cue of text.split(/\r?\n\r?\n/)) {
    const m = /(\d+):(\d{2}):(\d{2})[.,](\d{3}) --> (\d+):(\d{2}):(\d{2})[.,](\d{3})[^\n]*\n([\s\S]*)/.exec(cue) ??
      /()(\d{1,2}):(\d{2})[.,](\d{3}) --> ()(\d{1,2}):(\d{2})[.,](\d{3})[^\n]*\n([\s\S]*)/.exec(cue)
    if (!m) continue
    const start = (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4])
    const end = (Number(m[5] || 0) * 3600 + Number(m[6]) * 60 + Number(m[7])) * 1000 + Number(m[8])
    if (ms >= start && ms < end) return m[9]!.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300) || undefined
  }
  return undefined
}

/** Notify the people a new comment concerns (mentions, the owner, followers); sync calls it for comments made on a relay. */
export async function afterComment(store: EngageStore, viewer: Viewer, rec: Recording, value: Engage, comment: Comment): Promise<void> {
  const where = comment.atMs !== undefined ? ` at ${clock(comment.atMs)}` : ''
  const snippet = await snippetAt(store, rec.id, comment.atMs)
  const told = new Set<string>([viewer.id])
  const base = { recordingId: rec.id, commentId: comment.id, atMs: comment.atMs, snippet }
  const body = comment.reply ? `${viewer.name} recorded a ${comment.reply.kind} reply${where}.` : comment.text.slice(0, 600)
  for (const id of comment.mentions) {
    if (told.has(id)) continue
    told.add(id)
    await store.notify({ ...base, kind: 'mention', to: id, title: `${viewer.name} mentioned you on "${rec.title}"${where}`, body })
  }
  const kind = comment.reply ? 'reply' as const : 'comment' as const
  if (!told.has(OWNER_ID) && value.switches.notifyComments) {
    told.add(OWNER_ID)
    await store.notify({ ...base, kind, to: OWNER_ID, title: `${viewer.name} ${comment.reply ? 'replied' : comment.parentId ? 'answered a thread' : 'commented'} on "${rec.title}"${where}`, body })
  }
  for (const f of value.follows) {
    if (told.has(f.personId)) continue
    told.add(f.personId)
    await store.notify({ ...base, kind, to: f.personId, title: `New ${comment.reply ? 'reply' : 'comment'} on "${rec.title}", which you follow`, body })
  }
}

function clock(ms: number): string {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export async function addComment(store: EngageStore, viewer: Viewer, recordingId: string, input: unknown, reply?: Comment['reply']): Promise<Comment> {
  const rec = await mustRecording(store, recordingId)
  const data = parse(NewComment, input)
  const people = await store.people()
  await store.remember(viewer)
  let made: Comment | undefined
  const value = await store.update(recordingId, (v) => {
    if (!v.switches.comments && !viewer.owner) throw new EngageError(403, 'comments are turned off for this recording')
    if (reply && !v.switches.replies && !viewer.owner) throw new EngageError(403, 'recorded replies are turned off for this recording')
    const parent = data.parentId ? v.comments.find((c) => c.id === data.parentId) : undefined
    if (data.parentId && !parent) throw new EngageError(404, `no comment ${data.parentId}`)
    // Threads are one level deep: an answer to an answer joins the same thread.
    const root = parent?.parentId ? v.comments.find((c) => c.id === parent.parentId) ?? parent : parent
    made = {
      id: newId('c'), parentId: root?.id, authorId: viewer.id, authorName: viewer.name, text: data.text,
      atMs: data.atMs ?? (root ? undefined : undefined), createdAt: store.iso(),
      mentions: findMentions(data.text, data.mentions ?? [], people), resolved: false, reply,
    }
    if (made.atMs !== undefined && rec.durationMs > 0) made.atMs = Math.min(made.atMs, Math.round(rec.durationMs))
    return { ...v, comments: [...v.comments, made] }
  })
  await store.log(viewer, reply ? 'reply' : 'comment', recordingId, data.text.slice(0, 120))
  await afterComment(store, viewer, rec, value, made!)
  return made!
}

export async function editComment(store: EngageStore, viewer: Viewer, recordingId: string, commentId: string, input: unknown): Promise<Comment> {
  await mustRecording(store, recordingId)
  const data = parse(EditComment, input)
  let changed: Comment | undefined
  const people = await store.people()
  await store.update(recordingId, (v) => {
    const c = v.comments.find((x) => x.id === commentId)
    if (!c) throw new EngageError(404, `no comment ${commentId}`)
    const root = c.parentId ? v.comments.find((x) => x.id === c.parentId) : c
    if (data.text !== undefined && c.authorId !== viewer.id) throw new EngageError(403, 'only the author edits a comment')
    if (data.resolved !== undefined && !viewer.owner && root?.authorId !== viewer.id) throw new EngageError(403, 'only the owner or the thread starter resolves a thread')
    const next: Comment = { ...c }
    if (data.text !== undefined) Object.assign(next, { text: data.text, editedAt: store.iso(), mentions: findMentions(data.text, c.mentions, people) })
    if (data.resolved !== undefined) {
      next.resolved = data.resolved
      next.resolvedAt = data.resolved ? store.iso() : undefined
      next.resolvedBy = data.resolved ? viewer.id : undefined
    }
    changed = next
    return { ...v, comments: v.comments.map((x) => (x.id === commentId ? next : x)) }
  })
  await store.log(viewer, data.resolved === undefined ? 'edit' : data.resolved ? 'resolve' : 'reopen', recordingId, changed!.text.slice(0, 120))
  return changed!
}

export async function deleteComment(store: EngageStore, viewer: Viewer, recordingId: string, commentId: string): Promise<{ deleted: string[] }> {
  await mustRecording(store, recordingId)
  let gone: string[] = []
  await store.update(recordingId, (v) => {
    const c = v.comments.find((x) => x.id === commentId)
    if (!c) throw new EngageError(404, `no comment ${commentId}`)
    if (!viewer.owner && c.authorId !== viewer.id) throw new EngageError(403, 'only the author or the owner deletes a comment')
    gone = [commentId, ...v.comments.filter((x) => x.parentId === commentId).map((x) => x.id)]
    return { ...v, comments: v.comments.filter((x) => !gone.includes(x.id)) }
  })
  await store.log(viewer, 'delete', recordingId, `${gone.length} comment(s)`)
  return { deleted: gone }
}

export async function addReaction(store: EngageStore, viewer: Viewer, recordingId: string, input: unknown) {
  const rec = await mustRecording(store, recordingId)
  const data = parse(NewReaction, input)
  await store.remember(viewer)
  const made = { id: newId('r'), kind: data.kind, atMs: Math.min(data.atMs, Math.round(rec.durationMs || data.atMs)), authorId: viewer.id, authorName: viewer.name, createdAt: store.iso() }
  await store.update(recordingId, (v) => {
    if (!v.switches.reactions && !viewer.owner) throw new EngageError(403, 'reactions are turned off for this recording')
    return { ...v, reactions: [...v.reactions, made] }
  })
  await store.log(viewer, 'reaction', recordingId, `${data.kind} at ${clock(made.atMs)}`)
  if (!viewer.owner) await store.notify({ kind: 'reaction', to: OWNER_ID, recordingId, atMs: made.atMs, snippet: await snippetAt(store, recordingId, made.atMs), title: `${viewer.name} reacted to "${rec.title}" at ${clock(made.atMs)}`, body: data.kind })
  return made
}

export async function removeReaction(store: EngageStore, viewer: Viewer, recordingId: string, reactionId: string) {
  await store.update(recordingId, (v) => {
    const r = v.reactions.find((x) => x.id === reactionId)
    if (!r) throw new EngageError(404, `no reaction ${reactionId}`)
    if (!viewer.owner && r.authorId !== viewer.id) throw new EngageError(403, 'only the reactor or the owner removes a reaction')
    return { ...v, reactions: v.reactions.filter((x) => x.id !== reactionId) }
  })
  return { deleted: reactionId }
}

function owner(viewer: Viewer): void {
  if (!viewer.owner) throw new EngageError(403, 'only the owner changes this')
}

function windowCheck(cta: { show?: string; startMs?: number; endMs?: number }): void {
  if (cta.show === 'window' && (cta.startMs === undefined || cta.endMs === undefined || cta.endMs <= cta.startMs)) throw new EngageError(400, 'a window CTA needs startMs before endMs')
}

export async function addCta(store: EngageStore, viewer: Viewer, recordingId: string, input: unknown): Promise<Cta> {
  owner(viewer)
  await mustRecording(store, recordingId)
  const data = parse(NewCta, input)
  windowCheck(data)
  const cta = CtaSchema.parse({ ...data, id: newId('cta'), source: 'manual' })
  await store.update(recordingId, (v) => {
    if (v.ctas.length >= 20) throw new EngageError(400, 'a recording holds at most 20 CTAs')
    return { ...v, ctas: [...v.ctas, cta] }
  })
  await store.log(viewer, 'cta', recordingId, `added ${cta.label}`)
  return cta
}

export async function editCta(store: EngageStore, viewer: Viewer, recordingId: string, ctaId: string, input: unknown): Promise<Cta> {
  owner(viewer)
  const data = parse(NewCta.partial().extend({ accept: z.boolean().optional() }), input)
  let next: Cta | undefined
  await store.update(recordingId, (v) => {
    const c = v.ctas.find((x) => x.id === ctaId)
    if (!c) throw new EngageError(404, `no CTA ${ctaId}`)
    const { accept, ...rest } = data
    next = CtaSchema.parse({ ...c, ...rest, ...(accept ? { source: 'manual' } : {}) })
    windowCheck(next)
    return { ...v, ctas: v.ctas.map((x) => (x.id === ctaId ? next! : x)) }
  })
  await store.log(viewer, 'cta', recordingId, `changed ${next!.label}`)
  return next!
}

export async function deleteCta(store: EngageStore, viewer: Viewer, recordingId: string, ctaId: string) {
  owner(viewer)
  await store.update(recordingId, (v) => {
    if (!v.ctas.some((x) => x.id === ctaId)) throw new EngageError(404, `no CTA ${ctaId}`)
    return { ...v, ctas: v.ctas.filter((x) => x.id !== ctaId) }
  })
  return { deleted: ctaId }
}

/**
 * Suggested CTAs (R2-43, R3-44): the pages visited while recording. A walkthrough's chapters carry the page each step
 * was on, so each distinct http(s) page becomes a CTA shown during the time it was open; links written in the summary
 * or a chapter's narration are offered too. Local and deterministic; suggestions wait for the owner to accept them.
 */
export function suggestCtas(rec: Recording, existing: Cta[]): Cta[] {
  const known = new Set(existing.map((c) => c.url))
  const out: Cta[] = []
  const push = (url: string, label: string, startMs?: number, endMs?: number) => {
    const valid = HttpUrl.safeParse(url)
    if (!valid.success || known.has(valid.data) || out.length >= 8) return
    known.add(valid.data)
    const window = startMs !== undefined && endMs !== undefined && endMs > startMs
    out.push(CtaSchema.parse({ id: newId('cta'), label: label.slice(0, 60) || 'Open link', url: valid.data, show: window ? 'window' : 'whole', startMs: window ? startMs : undefined, endMs: window ? endMs : undefined, style: 'secondary', source: 'suggested', enabled: false }))
  }
  const pages = new Map<string, { startMs: number; endMs: number; title: string }>()
  for (const c of rec.chapters) {
    if (!c.pageUrl) continue
    let key: string
    try { const u = new URL(c.pageUrl); u.hash = ''; key = u.toString() } catch { continue }
    const seen = pages.get(key)
    if (seen) seen.endMs = Math.max(seen.endMs, c.endMs)
    else pages.set(key, { startMs: c.startMs, endMs: c.endMs, title: c.ui?.label ?? c.title })
  }
  for (const [url, p] of pages) push(url, labelFor(url, p.title), p.startMs, p.endMs)
  const words = [rec.summary, ...rec.chapters.map((c) => c.say)].join(' ')
  for (const m of words.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) push(m[0].replace(/[.,;:]+$/, ''), labelFor(m[0], ''))
  return out
}

function labelFor(url: string, title: string): string {
  if (title) return `Open ${title}`.slice(0, 60)
  try { return `Open ${new URL(url).host}`.slice(0, 60) } catch { return 'Open link' }
}

export async function addSuggestedCtas(store: EngageStore, viewer: Viewer, recordingId: string): Promise<Cta[]> {
  owner(viewer)
  const rec = await mustRecording(store, recordingId)
  let added: Cta[] = []
  await store.update(recordingId, (v) => {
    added = suggestCtas(rec, v.ctas).slice(0, Math.max(0, 20 - v.ctas.length))
    return { ...v, ctas: [...v.ctas, ...added] }
  })
  return added
}

export async function addTask(store: EngageStore, viewer: Viewer, recordingId: string, input: unknown) {
  owner(viewer)
  await mustRecording(store, recordingId)
  const data = parse(NewTask, input)
  const task = { id: newId('t'), text: data.text, atMs: data.atMs, done: false, createdAt: store.iso(), createdBy: viewer.id }
  await store.update(recordingId, (v) => {
    if (v.tasks.length >= 200) throw new EngageError(400, 'a recording holds at most 200 tasks')
    return { ...v, tasks: [...v.tasks, task] }
  })
  await store.log(viewer, 'task', recordingId, data.text.slice(0, 120))
  return task
}

/** Anyone who can see the recording checks a task off; only the owner rewords, moves or deletes it. */
export async function editTask(store: EngageStore, viewer: Viewer, recordingId: string, taskId: string, input: unknown) {
  const rec = await mustRecording(store, recordingId)
  const data = parse(EditTask, input)
  if ((data.text !== undefined || data.atMs !== undefined) && !viewer.owner) throw new EngageError(403, 'only the owner changes a task')
  let next: Engage['tasks'][number] | undefined
  await store.update(recordingId, (v) => {
    const t = v.tasks.find((x) => x.id === taskId)
    if (!t) throw new EngageError(404, `no task ${taskId}`)
    next = { ...t }
    if (data.text !== undefined) next.text = data.text
    if (data.atMs !== undefined) next.atMs = data.atMs ?? undefined
    if (data.done !== undefined) Object.assign(next, data.done ? { done: true, doneAt: store.iso(), doneBy: viewer.id } : { done: false, doneAt: undefined, doneBy: undefined })
    return { ...v, tasks: v.tasks.map((x) => (x.id === taskId ? next! : x)) }
  })
  if (data.done !== undefined) {
    await store.log(viewer, 'task-done', recordingId, `${data.done ? 'done' : 'open'}: ${next!.text.slice(0, 100)}`)
    if (!viewer.owner && data.done) await store.notify({ kind: 'task', to: OWNER_ID, recordingId, atMs: next!.atMs, title: `${viewer.name} checked off a task on "${rec.title}"`, body: next!.text })
  }
  return next!
}

export async function deleteTask(store: EngageStore, viewer: Viewer, recordingId: string, taskId: string) {
  owner(viewer)
  await store.update(recordingId, (v) => {
    if (!v.tasks.some((x) => x.id === taskId)) throw new EngageError(404, `no task ${taskId}`)
    return { ...v, tasks: v.tasks.filter((x) => x.id !== taskId) }
  })
  return { deleted: taskId }
}

export async function setFollow(store: EngageStore, viewer: Viewer, recordingId: string, follow: boolean) {
  await mustRecording(store, recordingId)
  await store.remember(viewer)
  await store.update(recordingId, (v) => ({
    ...v,
    follows: follow
      ? [...v.follows.filter((f) => f.personId !== viewer.id), { personId: viewer.id, since: store.iso() }]
      : v.follows.filter((f) => f.personId !== viewer.id),
  }))
  await store.log(viewer, follow ? 'follow' : 'unfollow', recordingId)
  return { following: follow }
}

export async function setSwitches(store: EngageStore, viewer: Viewer, recordingId: string, input: unknown) {
  owner(viewer)
  await mustRecording(store, recordingId)
  const given = parse(z.record(z.string(), z.unknown()), input)
  const patch = Object.fromEntries(Object.entries(parse(RecordingSwitchesSchema, { ...(await store.read(recordingId)).switches, ...given })).filter(([k]) => k in given))
  await setVideoSettings(store.library, recordingId, switchesToVideo(patch as Partial<Engage['switches']>))
  await store.log(viewer, 'switches', recordingId, JSON.stringify(patch).slice(0, 200))
  return (await store.read(recordingId)).switches
}

/** A CTA click the viewer's page reports (the share page also writes it to share-events.jsonl for insights). */
export async function ctaClick(store: EngageStore, viewer: Viewer, recordingId: string, ctaId: string) {
  const rec = await mustRecording(store, recordingId)
  const cta = (await store.read(recordingId)).ctas.find((c) => c.id === ctaId)
  if (!cta) throw new EngageError(404, `no CTA ${ctaId}`)
  await store.log(viewer, 'cta-click', recordingId, cta.label)
  if (!viewer.owner) await store.notify({ kind: 'cta-click', to: OWNER_ID, recordingId, title: `${viewer.name} clicked "${cta.label}" on "${rec.title}"`, body: cta.url })
  return { url: cta.url }
}

/** WebM files start with the EBML magic number; anything else is refused before it is kept. */
const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])

/** A recorded reply (R3-50): the body is the WebM the browser recorded; it is kept in the recording's folder. */
export async function addRecordedReply(store: EngageStore, viewer: Viewer, recordingId: string, stream: Readable, query: URLSearchParams): Promise<Comment> {
  await mustRecording(store, recordingId)
  const switches = (await store.read(recordingId)).switches
  if (!viewer.owner && (!switches.replies || !switches.comments)) throw new EngageError(403, 'recorded replies are turned off for this recording')
  const meta = parse(z.object({
    kind: z.enum(['camera', 'screen']).default('camera'),
    durationMs: z.coerce.number().int().min(0).max(30 * 60_000).default(0),
    atMs: z.coerce.number().int().min(0).max(24 * 3600_000).optional(),
    parentId: z.string().max(41).optional(),
    text: z.string().max(4000).optional(),
  }), Object.fromEntries(query))
  const file = `engage-reply-${randomBytes(8).toString('hex')}.webm`
  const full = path.join(store.library.folder(recordingId), file)
  let bytes: number
  try {
    bytes = await receiveFile(stream as never, full, REPLY_LIMIT)
  } catch (error) {
    throw new EngageError(error instanceof UploadTooLarge ? 413 : 400, (error as Error).message)
  }
  const head = await readFile(full).then((b) => b.subarray(0, 4)).catch(() => Buffer.alloc(0))
  const { rm } = await import('node:fs/promises')
  if (bytes < 16 || !head.equals(EBML)) {
    await rm(full, { force: true })
    throw new EngageError(400, 'a recorded reply must be a WebM video')
  }
  await sealMediaInPlace(full)
  try {
    return await addComment(store, viewer, recordingId, { text: meta.text?.trim() || (meta.kind === 'screen' ? 'Screen reply' : 'Camera reply'), atMs: meta.atMs, parentId: meta.parentId }, { file, kind: meta.kind, durationMs: meta.durationMs, bytes })
  } catch (error) {
    await rm(full, { force: true })
    throw error
  }
}

/** The file of a recorded reply, found by its comment id (never by a name the request chose). */
export async function replyFile(store: EngageStore, viewer: Viewer, recordingId: string, commentId: string): Promise<string> {
  const value = await store.read(recordingId)
  if (!viewer.owner && !value.switches.comments) throw new EngageError(403, 'comments are turned off for this recording')
  const c = value.comments.find((x) => x.id === commentId)
  if (!c?.reply) throw new EngageError(404, `no recorded reply ${commentId}`)
  return path.join(store.library.folder(recordingId), c.reply.file)
}

export async function insightsFor(store: EngageStore, recordingId: string, rec?: Recording, includeOwn = false): Promise<RecordingInsights> {
  const recording = rec ?? (await mustRecording(store, recordingId))
  const [share, plays, engage] = await Promise.all([store.shareEvents(recordingId), store.plays(), store.read(recordingId)])
  return computeInsights({ recordingId, durationMs: recording.durationMs, share, plays, engage, includeOwn })
}

/** A play in the owner's app: kept for insights and the video history. */
export async function recordPlay(store: EngageStore, viewer: Viewer, recordingId: string, input: unknown) {
  await mustRecording(store, recordingId)
  const data = parse(z.object({ type: z.enum(['start', 'progress', 'complete']), positionMs: Ms, viewId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,40}$/) }), input)
  await store.addPlay({ recordingId, viewerId: viewer.id, viewId: data.viewId, type: data.type, positionMs: data.positionMs, at: store.iso() })
  if (data.type === 'start') await store.log(viewer, 'view', recordingId)
  await store.watched(recordingId, data.positionMs)
  return { ok: true }
}

/** Notifications addressed to this viewer, newest first. */
export async function myNotifications(store: EngageStore, viewer: Viewer, limit = 100) {
  const { items } = await store.notifications()
  return items.filter((n) => n.to === viewer.id).reverse().slice(0, limit)
}

/**
 * The one entry point the share listener needs: /s-api/<shareId>/engage/<rest> becomes
 * handleEngage(store, viewer, recordingId, { method, path: rest, query, body, stream }).
 */
export async function handleEngage(store: EngageStore, viewer: Viewer, recordingId: string, req: EngageRequest): Promise<EngageResult> {
  const [a, b, c] = req.path
  const m = req.method.toUpperCase()
  try {
    if ((a === undefined || a === '' || a === 'state') && m === 'GET') return ok(await getState(store, viewer, recordingId))
    if (a === 'people' && m === 'GET') return ok(await listPeople(store, viewer))
    if (a === 'comments' && !b && m === 'POST') return ok(await addComment(store, viewer, recordingId, req.body), 201)
    if (a === 'comments' && b && !c && m === 'PATCH') return ok(await editComment(store, viewer, recordingId, b, req.body))
    if (a === 'comments' && b && !c && m === 'DELETE') return ok(await deleteComment(store, viewer, recordingId, b))
    if (a === 'reactions' && !b && m === 'POST') return ok(await addReaction(store, viewer, recordingId, req.body), 201)
    if (a === 'reactions' && b && m === 'DELETE') return ok(await removeReaction(store, viewer, recordingId, b))
    if (a === 'replies' && !b && m === 'POST') {
      if (!req.stream) return fail(400, 'a recorded reply needs a body')
      return ok(await addRecordedReply(store, viewer, recordingId, req.stream, req.query ?? new URLSearchParams()), 201)
    }
    if (a === 'replies' && b && !c && m === 'GET') return { status: 200, file: await replyFile(store, viewer, recordingId, b), type: 'video/webm' }
    if (a === 'ctas' && !b && m === 'POST') return ok(await addCta(store, viewer, recordingId, req.body), 201)
    if (a === 'ctas' && b === 'suggest' && m === 'POST') return ok(await addSuggestedCtas(store, viewer, recordingId), 201)
    if (a === 'ctas' && b && c === 'click' && m === 'POST') return ok(await ctaClick(store, viewer, recordingId, b))
    if (a === 'ctas' && b && !c && m === 'PATCH') return ok(await editCta(store, viewer, recordingId, b, req.body))
    if (a === 'ctas' && b && !c && m === 'DELETE') return ok(await deleteCta(store, viewer, recordingId, b))
    if (a === 'tasks' && !b && m === 'POST') return ok(await addTask(store, viewer, recordingId, req.body), 201)
    if (a === 'tasks' && b && m === 'PATCH') return ok(await editTask(store, viewer, recordingId, b, req.body))
    if (a === 'tasks' && b && m === 'DELETE') return ok(await deleteTask(store, viewer, recordingId, b))
    if (a === 'follow' && (m === 'PUT' || m === 'DELETE')) return ok(await setFollow(store, viewer, recordingId, m === 'PUT'))
    if (a === 'switches' && m === 'PATCH') return ok(await setSwitches(store, viewer, recordingId, req.body))
    if (a === 'notifications' && m === 'GET') return ok(await myNotifications(store, viewer))
    if (viewer.owner && a === 'insights' && !b && m === 'GET') return ok(await insightsFor(store, recordingId, undefined, req.query?.get('own') === '1'))
    if (viewer.owner && a === 'insights' && b === 'csv' && m === 'GET') {
      const ins = await insightsFor(store, recordingId, undefined, req.query?.get('own') === '1')
      return { status: 200, text: recordingCsv(ins), type: 'text/csv; charset=utf-8', filename: `${recordingId}-viewers.csv` }
    }
    if (viewer.owner && a === 'plays' && m === 'POST') return ok(await recordPlay(store, viewer, recordingId, req.body), 201)
    return fail(404, 'no such engage route')
  } catch (error) {
    if (error instanceof EngageError) return fail(error.status, error.message)
    if ((error as Error).name === 'BadId') return fail(404, (error as Error).message)
    throw error
  }
}

/** The owner's identity, from the settings. */
export async function ownerViewer(store: EngageStore): Promise<Viewer> {
  const s = await store.settings()
  return { id: OWNER_ID, name: s.ownerName, email: s.ownerEmail, owner: true }
}

// Video requests (R3-63) ------------------------------------------------------------------------------------------

const NewRequest = z.object({ title: z.string().trim().min(1).max(200), message: z.string().max(2000).optional(), toName: z.string().max(80).optional() })

export async function createRequest(store: EngageStore, viewer: Viewer, input: unknown) {
  owner(viewer)
  const data = parse(NewRequest, input)
  const item = { id: newId('q'), secret: randomBytes(24).toString('base64url'), title: data.title, message: data.message ?? '', toName: data.toName ?? '', createdAt: store.iso(), status: 'open' as const }
  await store.updateRequests((items) => [...items, item])
  await store.log(viewer, 'request', undefined, data.title)
  return item
}

export async function closeRequest(store: EngageStore, viewer: Viewer, id: string) {
  owner(viewer)
  let found = false
  await store.updateRequests((items) => items.map((r) => (r.id === id ? (found = true, { ...r, status: 'closed' as const }) : r)))
  if (!found) throw new EngageError(404, `no request ${id}`)
  return { closed: id }
}

/** What the request page shows the person asked (the share listener's /r/<secret> page). Never the secret of others. */
export async function requestInfo(store: EngageStore, secret: string): Promise<EngageResult> {
  const r = (await store.requests()).find((x) => x.secret === secret)
  if (!r || r.status === 'closed') return fail(404, 'no such request')
  return ok({ title: r.title, message: r.message, toName: r.toName, status: r.status })
}

/** The person asked uploads their recording: it becomes a new recording in this library (never overwriting one). */
export async function fulfilRequest(store: EngageStore, secret: string, viewer: Viewer, stream: Readable, query: URLSearchParams): Promise<EngageResult> {
  try {
    const r = (await store.requests()).find((x) => x.secret === secret)
    if (!r || r.status !== 'open') return fail(404, 'no open request')
    const meta = parse(z.object({ durationMs: z.coerce.number().int().min(0).max(4 * 3600_000).default(0), note: z.string().max(2000).optional() }), Object.fromEntries(query))
    const id = newRecordingId(r.title, store.now())
    const dir = await store.library.prepare(id)
    const { rm } = await import('node:fs/promises')
    try {
      const bytes = await receiveFile(stream as never, path.join(dir, 'video.webm'), REPLY_LIMIT * 10)
      const head = (await readFile(path.join(dir, 'video.webm'))).subarray(0, 4)
      if (bytes < 16 || !head.equals(EBML)) throw new EngageError(400, 'the recording must be a WebM video')
      await sealMediaInPlace(path.join(dir, 'video.webm'))
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      if (error instanceof EngageError) throw error
      throw new EngageError(error instanceof UploadTooLarge ? 413 : 400, (error as Error).message)
    }
    const rec = await store.library.save({
      formrec: 1, id, title: r.title, summary: meta.note?.trim() || `Recorded by ${viewer.name} for your request.`, source: 'person',
      createdAt: store.iso(), mode: 'camera', video: 'video.webm', durationMs: meta.durationMs, chapters: [],
    })
    await store.updateRequests((items) => items.map((x) => (x.id === r.id ? { ...x, status: 'fulfilled' as const, recordingId: id, fulfilledBy: viewer.name, fulfilledAt: store.iso() } : x)))
    await store.remember(viewer)
    await store.log(viewer, 'request-fulfilled', id, r.title)
    await store.notify({ kind: 'request', to: OWNER_ID, recordingId: id, title: `${viewer.name} recorded "${r.title}" for you`, body: meta.note?.slice(0, 600) ?? '' })
    return ok({ recordingId: rec.id }, 201)
  } catch (error) {
    if (error instanceof EngageError) return fail(error.status, error.message)
    throw error
  }
}

/**
 * The MCP tool handlers, kept apart from the transport so they can be tested.
 * Each returns plain JSON-able values; errors are thrown with a readable message.
 */
import path from 'node:path'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { parseWalkthrough, type Walkthrough } from '../model/walkthrough.js'
import type { Recording } from '../model/recording.js'
import { looksSecret, resolveAnchors } from '../anchors/resolve.js'
import { allowedRoots, codebaseContext, confineRoot } from '../anchors/codebase.js'
import { BadId, type Library } from '../store/library.js'
import { recordWalkthrough } from '../runner/headless.js'
import { autoRedactFor } from '../features/redact/settings.js'
import { engineRpc, findEngine, openInFormcut } from '../handoff/formcut.js'
import { saveTemplate } from '../variants/run.js'
import { withDefaults } from '../variants/substitute.js'

export interface ToolDeps {
  library: Library
  /** Codebases anchors may be read from (see anchors/codebase.ts). */
  allowedRoots?: readonly string[]
  /**
   * The player's base URL, for links. A function is asked on every call, so a long-running MCP server links to the
   * server running now (the desktop app's when it is open; see store/server-file.ts).
   */
  playerBase?: PlayerBase
  record?: typeof recordWalkthrough
  /** Where the shipped demos are (dist/web/demos or demos/ by default; see demos.ts). */
  demosDir?: string
  /** Open a recording in FormCut (tests); default: find FormCut's engine and call it over JSON-RPC. */
  formcut?: (rec: Recording) => Promise<{ projectId: string; clips: number }>
  /** The open window's commands (window/bridge.ts). Given: formrec_window_* and formrec_job_* are offered, and changes are announced. */
  window?: import('../window/bridge.js').WindowCaller
}

export type PlayerBase = string | (() => Promise<string | undefined>)

/** The player's base URL now, or undefined when there is none. */
export async function resolvePlayerBase(base: PlayerBase | undefined): Promise<string | undefined> {
  return typeof base === 'function' ? base() : base
}

export const WALKTHROUGH_MAX_BYTES = 1024 * 1024

/**
 * The walkthrough from an inline object or a JSON file. A file must be a
 * regular file inside the allowed roots (agents name the path).
 */
export async function loadWalkthrough(
  input: { walkthrough?: unknown; file?: string },
  roots: readonly string[] = allowedRoots([]),
): Promise<Walkthrough> {
  const raw = input.file ? await readJson(await confineFile(input.file, roots)) : input.walkthrough
  if (raw === undefined) throw new Error('pass a walkthrough object or a file path')
  const parsed = parseWalkthrough(raw)
  if (!parsed.ok) throw new Error(`the walkthrough is not valid:\n${parsed.errors.join('\n')}`)
  return parsed.walkthrough
}

async function confineFile(file: string, roots: readonly string[]): Promise<string> {
  const dir = await confineRoot(path.dirname(path.resolve(file)), roots)
  if (looksSecret(path.basename(file))) throw new Error(`${file} is not a walkthrough formrec will read`)
  return path.join(dir, path.basename(file))
}

async function readJson(file: string): Promise<unknown> {
  const text = await readSmallFile(file).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`cannot read ${file}: ${error.code ?? error.message}`)
  })
  try {
    return JSON.parse(text)
  } catch {
    // Never echo the parser's message: it quotes the file's contents.
    throw new Error(`${file} is not JSON`)
  }
}

export async function validateTool(deps: Pick<ToolDeps, 'allowedRoots'>, input: { walkthrough?: unknown; file?: string }) {
  const roots = deps.allowedRoots ?? allowedRoots([])
  const walk = await loadWalkthrough(input, roots)
  const ctx = await codebaseContext(walk.codebase, roots)
  const steps = await Promise.all(
    walk.steps.map(async (s) => ({
      id: s.id,
      action: s.action?.kind ?? 'none',
      code: (await resolveAnchors(s.code, ctx)).map(({ path: p, line, endLine, status }) => ({ path: p, line, endLine, status })),
    })),
  )
  const problems = steps.flatMap((s) => s.code.filter((c) => c.status !== 'ok').map((c) => `${s.id}: ${c.path} ${c.status}`))
  return { valid: true, title: walk.title, steps: steps.length, commit: ctx.commit, problems, detail: steps }
}

/** The longest a recording may run (RUN_DEADLINE_MS); an agent may ask for less with maxMinutes. */
export const RECORD_MAX_MINUTES = 15

export interface RecordHooks {
  /** Called as each step starts. */
  onStep?: (index: number, total: number, title: string) => void
  /** Aborting stops the recording; nothing is saved. */
  signal?: AbortSignal
}

export async function recordTool(
  deps: ToolDeps,
  input: { walkthrough?: unknown; file?: string; headed?: boolean; baseUrl?: string; maxMinutes?: number; autoRedact?: boolean },
  hooks: RecordHooks = {},
) {
  const loaded = await loadWalkthrough(input, deps.allowedRoots ?? allowedRoots([]))
  const walk = input.baseUrl ? await loadWalkthrough({ walkthrough: { ...loaded, baseUrl: input.baseUrl } }) : loaded
  const record = deps.record ?? recordWalkthrough
  const minutes = Math.min(RECORD_MAX_MINUTES, Math.max(0.1, input.maxMinutes ?? RECORD_MAX_MINUTES))
  // A walkthrough with variables is recorded with their defaults; the walkthrough itself is kept for the Variants panel.
  const rec = await record(withDefaults(walk), {
    library: deps.library,
    headed: input.headed,
    autoRedact: await autoRedactFor(deps.library.dataDir, input.autoRedact),
    allowedRoots: deps.allowedRoots,
    deadlineMs: Math.round(minutes * 60_000),
    signal: hooks.signal,
    onStep: hooks.onStep ? (i, n, step) => hooks.onStep?.(i, n, step.title) : undefined,
  })
  await saveTemplate(deps.library, rec.id, walk)
  return summarize(deps, rec, await resolvePlayerBase(deps.playerBase))
}

export async function listTool(deps: ToolDeps) {
  return listItems(await deps.library.list())
}

function listItems(recordings: Recording[]) {
  return recordings.map((f) => ({
    id: f.id,
    title: f.title,
    source: f.source,
    mode: f.mode,
    createdAt: f.createdAt,
    durationMs: f.durationMs,
    chapters: f.chapters.length,
    tracks: f.tracks.length,
  }))
}

/** formrec_list: newest first, optionally filtered by words in the title or summary and by who made it, then cut to limit. */
export async function listPage(deps: ToolDeps, input: { limit?: number; query?: string; source?: 'person' | 'agent' } = {}) {
  const all = await deps.library.list()
  const words = (input.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const found = all.filter((r) => {
    if (input.source && r.source !== input.source) return false
    const hay = `${r.title} ${r.summary} ${r.id}`.toLowerCase()
    return words.every((w) => hay.includes(w))
  })
  const recordings = listItems(found.slice(0, input.limit ?? 100))
  return { recordings, count: recordings.length, total: all.length }
}

export async function getTool(deps: ToolDeps, input: { id: string }) {
  const rec = await deps.library.get(input.id)
  if (!rec) throw new Error(`no recording ${input.id}`)
  return { ...rec, files: files(deps, rec), player: player(await resolvePlayerBase(deps.playerBase), rec) }
}

async function mustGet(deps: ToolDeps, id: string): Promise<Recording> {
  const rec = await deps.library.get(id).catch((error: Error) => {
    throw new Error(error instanceof BadId ? `not a recording id: ${id}` : error.message)
  })
  if (!rec) throw new Error(`no recording ${id}; formrec_list has the ids`)
  return rec
}

/** A rename that was refused; `status` is what a loopback route answers with (400 bad input, 404 no recording). */
export class RenameError extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message)
  }
}

export const TITLE_MAX = 200
export const SUMMARY_MAX = 2000

/**
 * The one rename: formrec_rename, the documents feature's PATCH /api/documents/recordings/:id and the library's
 * PUT /api/library/title/:id all call it. A new title (trimmed, 1 to 200 characters) and/or summary, saved as a new
 * value only when something changed (captions and chapters files are written again by the save); the id stays.
 */
export async function renameRecording(library: Library, id: string, change: { title?: string; summary?: string }): Promise<{ recording: Recording; changed: boolean }> {
  const rec = await library.get(id).catch((error: Error) => {
    throw error instanceof BadId ? new RenameError(400, `not a recording id: ${id}`) : error
  })
  if (!rec) throw new RenameError(404, `no recording ${id}; formrec_list has the ids`)
  if (change.title === undefined && change.summary === undefined) throw new RenameError(400, 'pass a title, a summary or both')
  const title = change.title?.trim() ?? rec.title
  if (!title) throw new RenameError(400, 'the title cannot be empty')
  if (title.length > TITLE_MAX) throw new RenameError(400, `the title is longer than ${TITLE_MAX} characters`)
  const summary = change.summary ?? rec.summary
  if (summary.length > SUMMARY_MAX) throw new RenameError(400, `the summary is longer than ${SUMMARY_MAX} characters`)
  if (title === rec.title && summary === rec.summary) return { recording: rec, changed: false }
  return { recording: await library.save({ ...rec, title, summary }), changed: true }
}

/** formrec_rename: a new title and/or summary, saved as a new value (captions and chapters files are written again). */
export async function renameTool(deps: ToolDeps, input: { id: string; title?: string; summary?: string }) {
  const { recording, changed } = await renameRecording(deps.library, input.id, input)
  return { id: recording.id, title: recording.title, summary: recording.summary, changed }
}

/** formrec_delete: removes the recording's whole folder. The caller must pass confirm: the id again. */
export async function deleteTool(deps: ToolDeps, input: { id: string; confirm: string }) {
  if (input.confirm !== input.id) throw new Error('confirm must repeat the id: deleting removes the folder and cannot be undone')
  await mustGet(deps, input.id)
  await deps.library.remove(input.id)
  return { deleted: input.id }
}

/** formrec_open_in_formcut: a new FormCut project with the recording's tracks (or its video) on the timeline. */
export async function formcutTool(deps: ToolDeps, input: { id: string }) {
  const rec = await mustGet(deps, input.id)
  const open = deps.formcut ?? (async (r: Recording) => openInFormcut(r, deps.library, engineRpc(await findEngine())))
  const done = await open(rec)
  return { id: rec.id, ...done }
}

function summarize(deps: ToolDeps, rec: Recording, base: string | undefined) {
  return {
    id: rec.id,
    title: rec.title,
    durationMs: rec.durationMs,
    files: files(deps, rec),
    player: player(base, rec),
    chapters: rec.chapters.map((c) => ({
      stepId: c.stepId,
      startMs: c.startMs,
      endMs: c.endMs,
      error: c.error,
      code: c.code.map((a) => `${a.path}${a.line ? `:${a.line}` : ''} ${a.status}`),
    })),
    failedSteps: rec.chapters.filter((c) => c.error).map((c) => c.stepId),
  }
}

async function readSmallFile(file: string): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(file, flags)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('not a regular file')
    if (info.size > WALKTHROUGH_MAX_BYTES) throw new Error(`larger than ${WALKTHROUGH_MAX_BYTES} bytes`)
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

function files(deps: ToolDeps, rec: Recording) {
  return {
    folder: deps.library.folder(rec.id),
    video: deps.library.file(rec.id, 'video.webm'),
    captions: deps.library.file(rec.id, 'captions.vtt'),
    chapters: deps.library.file(rec.id, 'chapters.vtt'),
  }
}

function player(base: string | undefined, rec: Recording): string | undefined {
  return base ? `${base}#/f/${rec.id}` : undefined
}

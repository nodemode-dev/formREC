/**
 * The MCP tool handlers, kept apart from the transport so they can be tested.
 * Each returns plain JSON-able values; errors are thrown with a readable message.
 */
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { parseWalkthrough, type Walkthrough } from '../model/walkthrough.js'
import type { Froom } from '../model/froom.js'
import { resolveAnchors } from '../anchors/resolve.js'
import { allowedRoots, codebaseContext } from '../anchors/codebase.js'
import type { Library } from '../store/library.js'
import { recordWalkthrough } from '../runner/headless.js'

export interface ToolDeps {
  library: Library
  /** Codebases anchors may be read from (see anchors/codebase.ts). */
  allowedRoots?: readonly string[]
  /** The player's base URL when the server is running, for links. */
  playerBase?: string
  record?: typeof recordWalkthrough
}

/** The walkthrough from an inline object or a JSON file path. */
export async function loadWalkthrough(input: { walkthrough?: unknown; file?: string }): Promise<Walkthrough> {
  const raw = input.file ? await readJson(input.file) : input.walkthrough
  if (raw === undefined) throw new Error('pass a walkthrough object or a file path')
  const parsed = parseWalkthrough(raw)
  if (!parsed.ok) throw new Error(`the walkthrough is not valid:\n${parsed.errors.join('\n')}`)
  return parsed.walkthrough
}

async function readJson(file: string): Promise<unknown> {
  const text = await readFile(path.resolve(file), 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw new Error(`cannot read ${file}: ${error.code ?? 'error'}`)
  })
  try {
    return JSON.parse(text)
  } catch {
    // Never echo the parser's message: it quotes the file's contents.
    throw new Error(`${file} is not JSON`)
  }
}

export async function validateTool(deps: Pick<ToolDeps, 'allowedRoots'>, input: { walkthrough?: unknown; file?: string }) {
  const walk = await loadWalkthrough(input)
  const ctx = await codebaseContext(walk.codebase, deps.allowedRoots ?? allowedRoots([]))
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

export async function recordTool(
  deps: ToolDeps,
  input: { walkthrough?: unknown; file?: string; headed?: boolean; baseUrl?: string },
) {
  const loaded = await loadWalkthrough(input)
  const walk = input.baseUrl ? await loadWalkthrough({ walkthrough: { ...loaded, baseUrl: input.baseUrl } }) : loaded
  const record = deps.record ?? recordWalkthrough
  const froom = await record(walk, { library: deps.library, headed: input.headed, allowedRoots: deps.allowedRoots })
  return summarize(deps, froom)
}

export async function listTool(deps: ToolDeps) {
  const frooms = await deps.library.list()
  return frooms.map((f) => ({
    id: f.id,
    title: f.title,
    source: f.source,
    createdAt: f.createdAt,
    durationMs: f.durationMs,
    chapters: f.chapters.length,
  }))
}

export async function getTool(deps: ToolDeps, input: { id: string }) {
  const froom = await deps.library.get(input.id)
  if (!froom) throw new Error(`no froom ${input.id}`)
  return { ...froom, files: files(deps, froom), player: player(deps, froom) }
}

function summarize(deps: ToolDeps, froom: Froom) {
  return {
    id: froom.id,
    title: froom.title,
    durationMs: froom.durationMs,
    files: files(deps, froom),
    player: player(deps, froom),
    chapters: froom.chapters.map((c) => ({
      stepId: c.stepId,
      startMs: c.startMs,
      endMs: c.endMs,
      error: c.error,
      code: c.code.map((a) => `${a.path}${a.line ? `:${a.line}` : ''} ${a.status}`),
    })),
    failedSteps: froom.chapters.filter((c) => c.error).map((c) => c.stepId),
  }
}

function files(deps: ToolDeps, froom: Froom) {
  return {
    folder: deps.library.folder(froom.id),
    video: deps.library.file(froom.id, 'video.webm'),
    captions: deps.library.file(froom.id, 'captions.vtt'),
    chapters: deps.library.file(froom.id, 'chapters.vtt'),
  }
}

function player(deps: ToolDeps, froom: Froom): string | undefined {
  return deps.playerBase ? `${deps.playerBase}#/f/${froom.id}` : undefined
}

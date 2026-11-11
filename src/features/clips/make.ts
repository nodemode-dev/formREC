/**
 * Making clips. The highlights are picked (picker.ts), each one is rendered by edit's one exporter for its shape with
 * captions burnt in (captions.ts), and the finished file enters the library through the library's one importer as a
 * recording of its own whose recording.json says `clipOf` (the source's id, the span, the shape). The source is only
 * read: its recording.json, media and edit are never written (the exporter's transient caption file in its folder is
 * removed when each render ends).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { featureDir } from '../store.js'
import { AiEngine, ProviderError } from '../ai/engine.js'
import { SYSTEM } from '../ai/provider.js'
import { EngageStore } from '../engage/store.js'
import { computeInsights } from '../engage/insights.js'
import { serviceFor } from '../edit/index.js'
import { ffmpegInfo } from '../edit/media.js'
import { editedDuration, sourceToEdited } from '../edit/ops.js'
import { spanOf, type ExportInput, type Job } from '../edit/service.js'
import { importVideoFile, type ImportHost } from '../library/index.js'
import { finish, fromCaptions, readTranscript, writeTranscript } from '../transcripts/store.js'
import { CAPTION_STYLE, wordCues } from './captions.js'
import {
  HEURISTIC_RULE, aiPrompt, parseAiPicks, pickHeuristic, sentencesFromChapters, sentencesOf, snapPick,
  type PickInput, type PickOptions, type PickWord,
} from './picker.js'
import { FEATURE_ID, MakeSchema, sizeOf, type ClipRow, type Highlight, type MakeInput, type Picked, type Shape } from './schema.js'

export class ClipsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

export interface ClipsDeps {
  library: Library
  dataDir: string
  now?(): Date
  /** Replaces fetch for the AI provider (tests). */
  fetcher?: typeof fetch
  /** The player link for a recording on the running server, when one runs. */
  playerBase?(): Promise<string | undefined>
  /** What the library's importer is given: the feature context when there is one (it keeps one store per host), else these deps. */
  host?: ImportHost
}

/** Progress of the clips being made, per source id, for the list to show. */
const running = new Map<string, { done: number; total: number }>()
export const progressOf = (id: string): { done: number; total: number } | null => running.get(id) ?? null

async function source(deps: ClipsDeps, id: string): Promise<Recording> {
  const rec = await deps.library.get(id).catch(() => undefined)
  if (!rec) throw new ClipsError(`no recording ${id}`, 404)
  return rec
}

/** The words of the source's transcript, or of its captions when it is a walkthrough; the source is not written. */
async function wordsOf(deps: ClipsDeps, rec: Recording): Promise<PickWord[]> {
  const t = (await readTranscript(deps.library, rec.id)) ?? (rec.source === 'agent' ? fromCaptions(rec) : undefined)
  return (t?.words ?? []).map((w) => ({ text: w.text, startMs: w.startMs, endMs: w.endMs }))
}

async function heatmapOf(deps: ClipsDeps, rec: Recording): Promise<number[]> {
  try {
    const store = new EngageStore(deps.library, deps.dataDir, deps.now)
    // Not store.read(): it writes the recording's per-video settings file, and making clips writes nothing in the source.
    const [share, plays] = await Promise.all([store.shareEvents(rec.id), store.plays()])
    return computeInsights({ recordingId: rec.id, durationMs: rec.durationMs, share, plays }).heatmap
  } catch {
    return []
  }
}

async function pickInput(deps: ClipsDeps, rec: Recording): Promise<{ input: PickInput; words: PickWord[] }> {
  const words = await wordsOf(deps, rec)
  const sentences = words.length > 0 ? sentencesOf(words) : sentencesFromChapters(rec.chapters)
  if (sentences.length === 0) throw new ClipsError('This recording has no transcript and no chapters to cut at. Make a transcript first (Transcript), then make clips.', 409)
  return { input: { sentences, chapters: rec.chapters, heatmap: await heatmapOf(deps, rec), durationMs: rec.durationMs }, words }
}

/** The highlights of a recording: the AI provider's when one is set up in Settings, AI, else the stated heuristic. */
export async function pickHighlights(deps: ClipsDeps, id: string, raw: MakeInput = {}): Promise<Picked> {
  const opts = MakeSchema.parse(raw)
  if (opts.minMs > opts.maxMs) throw new ClipsError('minMs is larger than maxMs', 400)
  const rec = await source(deps, id)
  const { input } = await pickInput(deps, rec)
  const pick: PickOptions = { count: opts.count, minMs: opts.minMs, maxMs: opts.maxMs }
  if (opts.picks) {
    return { highlights: opts.picks.map((p) => snapPickOrFail(input, p, pick)), method: 'heuristic', explain: 'The spans were given; each was moved to sentence ends and into 15 to 60 seconds.', notes: [] }
  }
  const notes: string[] = []
  if (opts.picker === 'auto') {
    const engine = new AiEngine({ library: deps.library, dataDir: deps.dataDir, fetcher: deps.fetcher, now: deps.now })
    const settings = await engine.settings()
    if (settings.provider === 'anthropic' && settings.hasKey) {
      try {
        const provider = await engine.provider('anthropic')
        const answer = await provider.complete([{ role: 'user', content: aiPrompt(input, pick) }], { system: SYSTEM, maxTokens: 1024 })
        const highlights = parseAiPicks(answer, input, pick)
        if (highlights.length > 0) return { highlights, method: 'anthropic', explain: 'The Anthropic provider chose sentences from the transcript (Settings, AI); each pick was moved to sentence ends.', notes }
        notes.push('The AI provider did not give usable picks, so the heuristic chose.')
      } catch (error) {
        notes.push(`The AI provider could not be used (${error instanceof ProviderError ? error.message : (error as Error).message}), so the heuristic chose.`)
      }
    } else if (settings.provider === 'agent') {
      notes.push('Your agent is the AI provider: it can choose spans and pass them as picks. The heuristic chose here.')
    }
  }
  return { highlights: pickHeuristic(input, pick), method: 'heuristic', explain: HEURISTIC_RULE, notes }
}

function snapPickOrFail(input: PickInput, pick: { startMs: number; endMs: number; title?: string }, opts: PickOptions): Highlight {
  try {
    return snapPick(input, pick, opts)
  } catch (error) {
    throw new ClipsError((error as Error).message, 400)
  }
}

/** Screen above camera for 9:16 when the take has both; otherwise the screen, cropped in the middle to fill other shapes. */
export function layoutFor(rec: Recording, shape: Shape): { layout: 'stack' | 'screen' | 'bubble'; cover: boolean } {
  if (shape === '16:9') return { layout: 'bubble', cover: false }
  const tracks = rec.tracks ?? []
  const camera = tracks.some((t) => t.kind === 'camera' && t.host)
  const screen = tracks.some((t) => t.kind === 'screen' && t.host)
  if (shape === '9:16' && camera && screen) return { layout: 'stack', cover: false }
  return { layout: 'screen', cover: true }
}

const clock = (ms: number): string => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

/** Makes the clips and returns them with how they were picked. One clip per highlight and shape. */
export async function makeClips(deps: ClipsDeps, id: string, raw: MakeInput = {}, onJob?: (job: Job) => void): Promise<{ clips: ClipRow[]; picked: Picked; notes: string[] }> {
  // Claimed before anything is awaited, so a second request at the same moment is refused rather than making twice.
  if (running.has(id)) throw new ClipsError('Clips of this recording are already being made.', 409)
  running.set(id, { done: 0, total: 0 })
  try {
    return await makeClaimed(deps, id, raw, onJob)
  } finally {
    running.delete(id)
  }
}

async function makeClaimed(deps: ClipsDeps, id: string, raw: MakeInput, onJob?: (job: Job) => void): Promise<{ clips: ClipRow[]; picked: Picked; notes: string[] }> {
  const opts = MakeSchema.parse(raw)
  const rec = await source(deps, id)
  if (!(await ffmpegInfo()).found) throw new ClipsError('Clips need FFmpeg. Install it (https://ffmpeg.org/download.html) or set FORMREC_FFMPEG to its path.', 503)
  if (!rec.video && !(rec.tracks ?? []).some((t) => t.kind === 'screen' || t.kind === 'camera')) {
    throw new ClipsError('This recording has no picture (only sound), and clips are videos in a shape of their own. Record the screen or the camera, or share the audio as it is.', 409)
  }
  const picked = await pickHighlights(deps, id, raw)
  const { words } = await pickInput(deps, rec)
  const jobs = picked.highlights.flatMap((h) => opts.shapes.map((shape) => ({ h, shape })))
  running.set(id, { done: 0, total: jobs.length })
  const svc = serviceFor(deps.library)
  const work = await mkdtemp(path.join(await featureDir(deps.dataDir, FEATURE_ID), 'tmp-'))
  const clips: ClipRow[] = []
  const notes = [...picked.notes]
  try {
    for (const { h, shape } of jobs) {
      const made = await makeOne(deps, svc, rec, words, h, shape, opts, work, onJob)
      clips.push(made.row)
      notes.push(...made.notes.map((n) => `${clock(h.startMs)} ${shape}: ${n}`))
      running.set(id, { done: clips.length, total: jobs.length })
    }
  } finally {
    running.delete(id)
    await rm(work, { recursive: true, force: true })
  }
  return { clips, picked, notes }
}

async function makeOne(
  deps: ClipsDeps, svc: ReturnType<typeof serviceFor>, rec: Recording, words: PickWord[], h: Highlight, shape: Shape,
  opts: ReturnType<typeof MakeSchema.parse>, work: string, onJob?: (job: Job) => void,
): Promise<{ row: ClipRow; notes: string[] }> {
  const span = { startMs: h.startMs, endMs: Math.min(h.endMs, rec.durationMs) }
  const size = sizeOf(shape, opts.quality)
  const { layout, cover } = layoutFor(rec, shape)
  const name = `clip-${shape.replace(':', 'x')}.mp4`
  const { done } = await svc.startExport(rec.id, {
    format: 'mp4', width: size.width, height: size.height as ExportInput['height'], layout, cover, span, captions: opts.captions,
  }, onJob, undefined, name, { into: work, cues: opts.captions ? wordCues(words, span) : undefined, captionStyle: CAPTION_STYLE })
  const job = await done
  if (job.state !== 'done' || !job.file) throw new ClipsError(job.error ?? 'the clip could not be rendered', 500)
  const file = path.join(work, job.file)
  const imported = await importVideoFile(deps.host ?? deps, file, `${h.title || 'Clip'} ${shape.replace(':', 'x')}.mp4`)
  await rm(file, { force: true })
  const state = await svc.effective(rec, await svc.state(rec.id))
  const kept = spanOf(state.segments, span)
  const clipId = imported.recording.id
  const shifted = words.flatMap((w) => {
    const a = sourceToEdited(kept, (w.startMs + w.endMs) / 2)
    return a === undefined ? [] : [{ text: w.text, startMs: Math.max(0, a - (w.endMs - w.startMs) / 2), endMs: a + (w.endMs - w.startMs) / 2 }]
  })
  const title = (h.title || `Clip of ${rec.title}`).slice(0, 200)
  const saved = await deps.library.save({
    ...imported.recording,
    title,
    summary: `A ${shape} clip of "${rec.title}" from ${clock(span.startMs)} to ${clock(span.endMs)}.${h.why ? ` ${h.why}.` : ''}`.slice(0, 600),
    clipOf: { id: rec.id, startMs: span.startMs, endMs: span.endMs, shape },
  })
  if (shifted.length > 0) {
    await writeTranscript(deps.library, clipId, finish({ language: 'en', engine: `clip of ${rec.id}`, words: shifted, edited: false, durationMs: editedDuration(kept) }))
  }
  return { row: await rowOf(deps, saved), notes: job.notes }
}

async function rowOf(deps: ClipsDeps, rec: Recording): Promise<ClipRow> {
  const of = rec.clipOf!
  const base = await deps.playerBase?.()
  return {
    id: rec.id, title: rec.title, sourceId: of.id, startMs: of.startMs, endMs: of.endMs, durationMs: rec.durationMs, shape: of.shape, createdAt: rec.createdAt,
    ...(base ? { player: `${base}#/f/${rec.id}` } : {}),
  }
}

/** The clips made from a recording, in the order of their spans. */
export async function listClips(deps: ClipsDeps, id: string): Promise<ClipRow[]> {
  await source(deps, id)
  const all = (await deps.library.list()).filter((r) => r.clipOf?.id === id)
  const rows = await Promise.all(all.map((r) => rowOf(deps, r)))
  return rows.sort((a, b) => a.startMs - b.startMs || a.shape.localeCompare(b.shape))
}

/** Deletes one clip (a recording of its own); the source is untouched. */
export async function deleteClip(deps: ClipsDeps, id: string, clipId: string): Promise<void> {
  const clip = await deps.library.get(clipId).catch(() => undefined)
  if (!clip || clip.clipOf?.id !== id) throw new ClipsError(`${clipId} is not a clip of ${id}`, 404)
  await deps.library.remove(clipId)
}

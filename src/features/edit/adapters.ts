/**
 * Small adapters to features built on other branches. Each does nothing when the other feature is absent, so editing
 * works on its own and picks the others up once they are merged.
 *
 * - transcripts: <recording>/transcripts.json ({ language, words: [{ text, startMs, endMs, speaker?, filler? }], segments }).
 * - effects: <recording>/effects.json, its camera bubble (shape, size, position, hidden and fill spans), placed with
 *   effects' bubbleRect and bubbleRadius; studio.json's camera-off ranges hide it too.
 * - annotate: annotate's readTrack and prepareExport (src/features/annotate/track.ts, render.ts): the PNG overlay and
 *   the filter graph (blur, drawings, text, zoom) that media.ts chains on the recording's picture.
 * - keycast: the keys pressed, drawn as keycaps after annotate's graph (keycast/export.ts), left out when `keycast` is false
 *   (the share renditions, over which the share page draws them live).
 * - ai: the AI avatar rendered as a labelled square video (ai/avatar-export.ts), which media.ts places like the bubble.
 */
import { randomBytes } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { prepareAvatarExport } from '../ai/avatar-export.js'
import { cameraOffRanges, readStudioMeta, type Span } from '../../studio/meta.js'
import { prepareExport } from '../annotate/render.js'
import { addItems, readTrack } from '../annotate/track.js'
import { keycapSteps, visibleWindows } from '../keycast/export.js'
import { exportKeys } from '../keycast/store.js'
import {
  bubbleRadius, bubbleRect, DEFAULT_BUBBLE as EFFECTS_DEFAULT_BUBBLE, EffectsSchema, type Bubble as EffectsBubble, type Rect,
} from '../effects/schema.js'
import type { Track as AnnotateTrack } from '../../../shared/annotate-math.js'
import { TranscriptSchema, type Transcript } from './schema.js'
import type { Segment } from './schema.js'

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

export async function readTranscript(library: Library, id: string): Promise<Transcript | undefined> {
  const raw = await readJson(path.join(library.folder(id), 'transcripts.json'))
  if (raw === undefined) return undefined
  const parsed = TranscriptSchema.safeParse(raw)
  return parsed.success && parsed.data.words.length > 0 ? parsed.data : undefined
}

/**
 * The camera bubble an export draws: effects' own layout (effects.json `bubble`, placed with effects' bubbleRect and
 * bubbleRadius, the geometry the player uses), the spans where effects hides it or fills the picture with the camera,
 * and the studio's camera-off ranges and composed camera (studio.json), which the player also honours.
 */
export interface Bubble {
  layout: EffectsBubble
  /** No bubble at all: the camera is part of the recorded picture (presentation, canvas). */
  hidden: boolean
  /** Recording-time spans with no bubble: effects' hidden spans and the studio's camera-off ranges. */
  off: Span[]
  /** Recording-time spans where the camera fills the whole picture. */
  fill: Span[]
}

export const DEFAULT_BUBBLE: Bubble = { layout: EFFECTS_DEFAULT_BUBBLE, hidden: false, off: [], fill: [] }

/** The camera bubble of a recording, from effects.json (validated with effects' schema) and studio.json. */
export async function readBubble(library: Library, id: string): Promise<Bubble> {
  const raw = await readJson(path.join(library.folder(id), 'effects.json'))
  const effects = raw === undefined ? undefined : EffectsSchema.safeParse(raw)
  const meta = await readStudioMeta(library, id)
  const spans = effects?.success ? effects.data.spans : []
  return {
    layout: effects?.success ? effects.data.bubble : EFFECTS_DEFAULT_BUBBLE,
    hidden: meta?.composedCamera === true,
    off: [...spans.filter((s) => s.mode === 'hidden').map((s) => ({ startMs: s.startMs, endMs: s.endMs })), ...cameraOffRanges(meta)]
      .sort((a, b) => a.startMs - b.startMs),
    fill: spans.filter((s) => s.mode === 'fill').map((s) => ({ startMs: s.startMs, endMs: s.endMs })),
  }
}

/** Where the bubble sits in a picture of width x height, and its corner radius: effects' geometry, nothing of edit's own. */
export function bubbleBox(bubble: Bubble, width: number, height: number): Rect & { radius: number } {
  const r = bubbleRect(bubble.layout, width, height)
  return { ...r, radius: bubbleRadius(bubble.layout, r.width) }
}

/**
 * The AI avatar of a recording (ai feature, R2-45) rendered for the export, to be placed where the camera bubble would
 * be, with the voice-over file to mix in when it is not a track. Undefined when the avatar is off or cannot be drawn
 * (no FFmpeg encoder, an unreadable photo): the export is then made without it, never failed for it.
 */
export async function avatarForExport(library: Library, rec: Recording): Promise<{ file: string; voice?: string } | undefined> {
  try {
    return await prepareAvatarExport(library, rec)
  } catch {
    return undefined
  }
}

/**
 * The keycast feature's keycaps for an export: the recording's keys (its choices say on, and there are keys) as windows
 * that touch a kept span of the self source. Undefined when there is nothing to draw.
 */
async function keycapsFor(library: Library, rec: { id: string; keys?: Recording['keys'] }, self: readonly Segment[]) {
  const got = await exportKeys(library, rec).catch(() => undefined)
  if (!got) return undefined
  const windows = visibleWindows(got.keys, got.prefs, self)
  return windows.length > 0 ? { windows, prefs: got.prefs } : undefined
}

/**
 * Chain the keycaps after annotate's graph (its last step is `[x]null[annotated]`): they are drawn on the finished
 * picture, after any zoom, so a keycap stays where the player puts it. Their text files go in the render's folder.
 */
async function withKeycaps(script: string, folder: string, caps: NonNullable<Awaited<ReturnType<typeof keycapsFor>>>, width: number, height: number): Promise<string> {
  const lines = script.split(/;\s*\n?/).map((s) => s.trim()).filter((s) => s !== '')
  const last = lines.pop() ?? ''
  const m = /^\[([a-z0-9_]+)\]null\[annotated\]$/i.exec(last)
  if (!m) throw new Error('annotate\'s graph does not end where keycast expects')
  const made = keycapSteps(m[1]!, 'annotated', caps.windows, caps.prefs, width, height)
  for (const f of made.files) await writeFile(path.join(folder, f.name), f.text, { mode: 0o600 })
  return `${[...lines, ...made.steps].join(';\n')}\n`
}

/** The annotate track prepared for one export: the PNG overlay and the filter graph, ready to chain. */
export interface AnnotateRender {
  /** The ffconcat file of the PNG overlay (absolute). */
  concat: string
  /** annotate's filter graph: reads [0:v] (the picture) and [1:v] (the overlay), writes [annotated]. */
  script: string
  /** The folder holding the overlay and the text files, relative to the recording's folder (FFmpeg's cwd). */
  dir: string
  /** The size of the picture the graph draws on (the main picture as fitted in the export). */
  width: number
  height: number
}

/**
 * Prepare the annotate track (annotate.json, through annotate's own readTrack and prepareExport) for an export whose
 * main picture is width x height. The track's times are the recording's; the export applies the graph to the self
 * source's picture before it cuts the kept segments, so each item lands where the player shows it and an item in a
 * span that was cut is cut with it. Items outside every self segment are left out (nothing to draw). Undefined when
 * there is nothing to draw. The caller removes `dir` when the render is done.
 */
export async function annotateFilter(library: Library, rec: { id: string; durationMs: number; keys?: Recording['keys'] }, width: number, height: number, segments: readonly Segment[], keycast = true): Promise<AnnotateRender | undefined> {
  let track
  try {
    track = await readTrack(library, rec.id)
  } catch {
    return undefined
  }
  const self = segments.filter((s) => s.source === 'self')
  const items = track.items.filter((i) => self.some((s) => i.startMs < s.endMs && i.endMs > s.startMs))
  const caps = keycast ? await keycapsFor(library, rec, self) : undefined
  if (items.length === 0 && !caps) return undefined
  const dir =`.edit-annotate-${randomBytes(5).toString('hex')}`
  const full = path.join(library.folder(rec.id), dir)
  const durationMs = Math.max(1, Math.round(Math.max(rec.durationMs, ...self.map((s) => s.endMs))))
  try {
    const prepared = await prepareExport({ ...track, items } as AnnotateTrack, full, { width, height, durationMs, fps: 30 })
    const base = await readFile(prepared.filter, 'utf8')
    const script = caps ? await withKeycaps(base, full, caps, width, height) : base
    return { concat: prepared.overlay.concat, script, dir, width, height }
  } catch (error) {
    await rm(full, { recursive: true, force: true })
    throw error
  }
}

/** Zoom items added to the annotate track (through annotate's own addItems, which checks them); the exports and the player draw them. */
export async function addZoomItems(library: Library, id: string, items: readonly unknown[], now: Date): Promise<number> {
  const { added } = await addItems(library, id, [...items], now)
  return added.length
}

/**
 * What the studio knows about a take beyond its tracks, kept in the take's folder as studio.json (a feature sidecar,
 * src/features/store.ts) so it travels with the recording: the layout and capture target it was made with, the
 * quality preset, the canvas, the ranges trimmed with Live Rewind (kept, skipped in playback, restorable) and the
 * moments the camera was turned off.
 */
import { z } from 'zod'
import { readSidecar } from '../features/store.js'
import type { Library } from '../store/library.js'

export const LAYOUTS = ['screen-camera', 'screen', 'camera', 'audio', 'meeting', 'presentation', 'canvas'] as const
export const TARGETS = ['monitor', 'window', 'browser', 'current-tab', 'region', 'none'] as const
export const QUALITIES = ['720p', '1080p', '1440p', '2160p'] as const

export const RangeSchema = z.object({ atMs: z.number().min(0).max(24 * 3_600_000), lengthMs: z.number().min(0).max(24 * 3_600_000) })
export type Range = z.infer<typeof RangeSchema>

export const RegionSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().gt(0).max(1),
  height: z.number().gt(0).max(1),
})

export const CanvasSchema = z.object({
  background: z.enum(['plain', 'dusk', 'paper', 'grid']),
  heading: z.string().max(120).default(''),
  text: z.string().max(600).default(''),
  camera: z.enum(['none', 'corner', 'side', 'centre']),
})

export const StudioMetaSchema = z.object({
  formrec: z.literal(1),
  layout: z.enum(LAYOUTS),
  target: z.enum(TARGETS),
  quality: z.enum(QUALITIES),
  systemAudio: z.boolean().default(false),
  region: RegionSchema.optional(),
  canvas: CanvasSchema.optional(),
  /** The camera is part of the recorded picture (presentation, canvas): the player hides its own camera bubble. */
  composedCamera: z.boolean().default(false),
  /** Take-timeline ranges removed with Live Rewind; the footage is kept and the player skips them unless restored. */
  trims: z.array(RangeSchema).max(200).default([]),
  /** Take-timeline ranges the camera was off. */
  cameraOff: z.array(RangeSchema).max(500).default([]),
  /** Set while the camera is off: where on the take's timeline it went off. */
  cameraOffSince: z.number().min(0).optional(),
})
export type StudioMeta = z.infer<typeof StudioMetaSchema>

/** What the client may set at the start of a take; trims and camera ranges are only ever added by the server. */
export const MetaInputSchema = StudioMetaSchema.pick({ layout: true, target: true, quality: true, systemAudio: true, region: true, canvas: true, composedCamera: true })

/** Add a trim of the last lengthMs before nowMs on the take's timeline; overlapping ranges merge. */
export function addTrim(trims: readonly Range[], nowMs: number, lengthMs: number): Range[] {
  const length = Math.max(0, Math.min(lengthMs, nowMs))
  if (length === 0) return [...trims]
  return mergeRanges([...trims, { atMs: nowMs - length, lengthMs: length }])
}

/** A span of the recording's timeline, in ms (start inclusive, end exclusive). */
export interface Span { startMs: number; endMs: number }

/**
 * The spans of a recording that are kept: its whole timeline minus the ranges trimmed with Live Rewind. The take's
 * timeline is the recording's (the player skips trims at the same times), so these are recording times. Every copy
 * of a recording (edit's export, documents' export, share's MP4, the transcript, the AI material, the share page's
 * skip list) starts from this list, so a rewound mistake is in none of them. A recording without studio.json, or
 * without trims, keeps all of it.
 */
export function keptRanges(rec: { durationMs: number }, meta?: Pick<StudioMeta, 'trims'> | null): Span[] {
  const end = Math.max(1, Math.round(rec.durationMs))
  const out: Span[] = []
  let at = 0
  for (const t of mergeRanges(meta?.trims ?? [])) {
    const s = Math.max(0, Math.min(end, t.atMs))
    const e = Math.max(0, Math.min(end, t.atMs + t.lengthMs))
    if (s > at) out.push({ startMs: at, endMs: s })
    at = Math.max(at, e)
  }
  if (at < end) out.push({ startMs: at, endMs: end })
  return out
}

/** The ranges trimmed with Live Rewind as recording-time spans (the complement of keptRanges). */
export function rewoundRanges(rec: { durationMs: number }, meta?: Pick<StudioMeta, 'trims'> | null): Span[] {
  const kept = keptRanges(rec, meta)
  const end = Math.max(1, Math.round(rec.durationMs))
  const out: Span[] = []
  let at = 0
  for (const k of kept) {
    if (k.startMs > at) out.push({ startMs: at, endMs: k.startMs })
    at = k.endMs
  }
  if (at < end) out.push({ startMs: at, endMs: end })
  return out
}

/** The ranges the camera was off, as recording-time spans (the bubble is hidden there in the player and exports). */
export function cameraOffRanges(meta?: Pick<StudioMeta, 'cameraOff'> | null): Span[] {
  return mergeRanges(meta?.cameraOff ?? []).map((r) => ({ startMs: r.atMs, endMs: r.atMs + r.lengthMs }))
}

/** Whether a span [startMs, endMs) lies in a kept span: its middle is kept (words, captions and transcript lines). */
export function isKept(kept: readonly Span[], startMs: number, endMs: number = startMs): boolean {
  const mid = (startMs + Math.max(startMs, endMs)) / 2
  return kept.some((k) => mid >= k.startMs && mid < k.endMs)
}

/** studio.json of a recording, or undefined when it has none or it cannot be read (never throws). */
export async function readStudioMeta(library: Library, id: string): Promise<StudioMeta | undefined> {
  return readSidecar(library, id, 'studio', StudioMetaSchema).catch(() => undefined)
}

/** keptRanges for a recording in the library. */
export async function loadKeptRanges(library: Library, rec: { id: string; durationMs: number }): Promise<Span[]> {
  return keptRanges(rec, await readStudioMeta(library, rec.id))
}

export function mergeRanges(ranges: readonly Range[]): Range[] {
  const sorted = [...ranges].filter((r) => r.lengthMs > 0).sort((a, b) => a.atMs - b.atMs)
  const out: Range[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.atMs <= last.atMs + last.lengthMs) {
      out[out.length - 1] = { atMs: last.atMs, lengthMs: Math.max(last.atMs + last.lengthMs, r.atMs + r.lengthMs) - last.atMs }
    } else out.push({ ...r })
  }
  return out
}

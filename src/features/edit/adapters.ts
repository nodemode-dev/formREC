/**
 * Small adapters to features built on other branches. Each does nothing when the other feature is absent, so editing
 * works on its own and picks the others up once they are merged.
 *
 * - transcripts: <recording>/transcripts.json ({ language, words: [{ text, startMs, endMs, speaker?, filler? }], segments }).
 * - effects: <recording>/effects.json, its camera bubble (corner, size, shape) for the studio composite.
 * - annotate: src/features/annotate/render.ts, an FFmpeg filter chain drawing the annotations on the edited picture.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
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

export interface Bubble {
  /** Corner of the picture. */
  corner: 'tl' | 'tr' | 'bl' | 'br'
  /** Diameter as a share of the picture's height. */
  size: number
  shape: 'circle' | 'square'
  hidden: boolean
}

export const DEFAULT_BUBBLE: Bubble = { corner: 'br', size: 0.3, shape: 'circle', hidden: false }

/** The camera bubble from effects.json when it says, read defensively (its schema lives on the effects branch). */
export async function readBubble(library: Library, id: string): Promise<Bubble> {
  const raw = (await readJson(path.join(library.folder(id), 'effects.json'))) as Record<string, unknown> | undefined
  const b = (raw && typeof raw === 'object' ? (raw['bubble'] ?? raw['camera'] ?? raw['layout']) : undefined) as Record<string, unknown> | undefined
  if (!b || typeof b !== 'object') return DEFAULT_BUBBLE
  const corner = ['tl', 'tr', 'bl', 'br'].includes(String(b['corner'] ?? b['position'])) ? (String(b['corner'] ?? b['position']) as Bubble['corner']) : DEFAULT_BUBBLE.corner
  const sizeRaw = Number(b['size'] ?? b['scale'])
  const size = Number.isFinite(sizeRaw) && sizeRaw > 0.05 && sizeRaw <= 1 ? sizeRaw : DEFAULT_BUBBLE.size
  const shape = b['shape'] === 'square' || b['shape'] === 'rect' || b['shape'] === 'rounded' ? 'square' : 'circle'
  return { corner, size, shape, hidden: b['hidden'] === true || b['visible'] === false }
}

export interface AnnotateRender {
  /** A filter chain (no labels) drawn on the edited picture, for example "drawbox=...,drawtext=...". */
  filter: string
}

type AnnotateModule = { render?: (input: { library: Library; id: string; width: number; height: number; segments: readonly Segment[] }) => Promise<AnnotateRender | undefined> | AnnotateRender | undefined }

/** The annotate feature's renderer when it is merged; undefined otherwise or when it fails. */
export async function annotateFilter(library: Library, id: string, width: number, height: number, segments: readonly Segment[]): Promise<string | undefined> {
  const spec = '../annotate/render.js'
  try {
    const mod = (await import(spec)) as AnnotateModule
    const out = await mod.render?.({ library, id, width, height, segments })
    return out && typeof out.filter === 'string' && out.filter.length > 0 && !/[;[\]]/.test(out.filter) ? out.filter : undefined
  } catch {
    return undefined
  }
}

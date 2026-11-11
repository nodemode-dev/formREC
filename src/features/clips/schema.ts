/**
 * What the clips feature takes and gives: the shapes a clip can have and their sizes, the request to make clips, the
 * highlight a picker proposes, and the row the list shows. A clip is a recording of its own (recording.json `clipOf`
 * names its source and span); nothing is kept in the source's folder.
 */
import { z } from 'zod'

export const FEATURE_ID = 'clips'
export const RECORDING_ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export const SHAPES = ['9:16', '1:1', '16:9'] as const
export const ShapeSchema = z.enum(SHAPES)
export type Shape = z.infer<typeof ShapeSchema>

/** Clip length limits in ms: a clip is 15 to 60 seconds. */
export const MIN_MS = 15_000
export const MAX_MS = 60_000

/** The picture's size per shape: `sd` has a short side of 720 pixels, `hd` of 1080. */
export function sizeOf(shape: Shape, quality: 'sd' | 'hd'): { width: number; height: number } {
  const short = quality === 'hd' ? 1080 : 720
  const long = quality === 'hd' ? 1920 : 1280
  if (shape === '9:16') return { width: short, height: long }
  if (shape === '1:1') return { width: short, height: short }
  return { width: long, height: short }
}

export const HighlightSchema = z.object({
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  title: z.string().max(120).optional(),
})
export type HighlightInput = z.infer<typeof HighlightSchema>

export const MakeSchema = z.object({
  /** How many highlights to pick when `picks` is not given (1 to 8). */
  count: z.number().int().min(1).max(8).default(3),
  /** The shapes to make each highlight in; one clip per highlight and shape. */
  shapes: z.array(ShapeSchema).min(1).max(3).default(['9:16']),
  quality: z.enum(['sd', 'hd']).default('sd'),
  /** Burn captions into the picture (word timings when the transcript has them). */
  captions: z.boolean().default(true),
  /** Make these spans instead of picking; each is moved to sentence ends and kept to 15 to 60 seconds. */
  picks: z.array(HighlightSchema).min(1).max(8).optional(),
  /** auto uses the AI provider when one is configured (Settings, AI), else the heuristic; heuristic never calls a provider. */
  picker: z.enum(['auto', 'heuristic']).default('auto'),
  minMs: z.number().int().min(MIN_MS).max(MAX_MS).default(MIN_MS),
  maxMs: z.number().int().min(MIN_MS).max(MAX_MS).default(MAX_MS),
})
export type MakeInput = z.input<typeof MakeSchema>
export type MakeOptions = z.infer<typeof MakeSchema>

export interface Highlight {
  startMs: number
  endMs: number
  title: string
  /** Why it was picked, in words: the signals that scored it, or the provider's reason. */
  why: string
  score: number
}

export interface Picked {
  highlights: Highlight[]
  /** 'heuristic' or the provider that wrote the picks ('anthropic'). */
  method: 'heuristic' | 'anthropic'
  /** The stated rule of the heuristic, or what the provider was asked; and any reason the AI was not used. */
  explain: string
  notes: string[]
}

export interface ClipRow {
  id: string
  title: string
  sourceId: string
  startMs: number
  endMs: number
  durationMs: number
  shape: Shape
  createdAt: string
  /** The player link for the clip on the running server, when known. */
  player?: string
}

/**
 * The camera bubble's layout and the capture effects of one recording: <data>/recordings/<id>/effects.json.
 * The player applies it to the host camera bubble; the edit feature's export reads the same file to render the same
 * layout (docs/parity/effects.md documents every field). Positions and sizes are fractions of the picture, so the
 * layout is the same at any resolution; `bubbleRect` is the one geometry both sides use.
 *
 * The client keeps a copy of the geometry in web/src/effects-layout.ts (the client cannot import server files);
 * tests/effects-schema.test.ts checks the two agree.
 */
import { z } from 'zod'

export const SHAPES = ['circle', 'rounded', 'square', 'portrait'] as const
export const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
export const FRAMES = ['none', 'ring', 'thick', 'glow', 'double'] as const
export const FILTERS = ['none', 'vivid', 'mono', 'chrome', 'warm', 'vibey', 'rainbow'] as const
export const BACKGROUNDS = ['none', 'blur', 'color', 'preset', 'image'] as const

/** The five sizes: the bubble's width as a fraction of the picture's width (portrait bubbles are 3:4 at this width). */
export const SIZE_STEPS = [0.12, 0.16, 0.2, 0.26, 0.34] as const
/** The gap between a corner bubble and the picture's edges, as a fraction of the picture's width. */
export const MARGIN = 0.025

const HEX = /^#[0-9a-f]{6}$/i

export const PositionSchema = z.union([
  z.object({ corner: z.enum(CORNERS) }).strict(),
  /** A dragged spot: the bubble's centre, as fractions of the picture (clamped so the bubble stays inside). */
  z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
])

export const FrameSchema = z.object({
  style: z.enum(FRAMES),
  color: z.string().regex(HEX),
}).strict()

export const SpanSchema = z.object({
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  /** hidden: no bubble; fill: the camera fills the whole picture (over the screen). */
  mode: z.enum(['hidden', 'fill']),
}).strict().refine((s) => s.endMs > s.startMs, { message: 'a span ends after it starts' })

export const AvatarSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('initials'), text: z.string().regex(/^[\p{L}\p{N}]{1,3}$/u), color: z.string().regex(HEX) }).strict(),
  /** A still picture saved beside the recording as effects-avatar.png. */
  z.object({ kind: z.literal('image'), file: z.literal('effects-avatar.png') }).strict(),
])

export const BubbleSchema = z.object({
  shape: z.enum(SHAPES),
  /** 1 (smallest) to 5 (largest), an index into SIZE_STEPS plus one. */
  size: z.number().int().min(1).max(5),
  position: PositionSchema,
  frame: FrameSchema,
}).strict()

/** What the camera pipeline did while recording. Informational: these are baked into the camera track already. */
export const CaptureSchema = z.object({
  source: z.enum(['camera', 'avatar']),
  mirror: z.boolean(),
  filter: z.enum(FILTERS),
  touchUp: z.number().min(0).max(1),
  autoLight: z.boolean(),
  background: z.enum(BACKGROUNDS),
  /** 'browser': the platform's own backgroundBlur constraint; 'builtin': FormRec's colour and motion segmentation. */
  segmentation: z.enum(['none', 'browser', 'builtin']),
  noiseSuppression: z.boolean(),
  strongNoiseFilter: z.boolean(),
  /** 0.5.0: which cleaner ran on the microphone (strongNoiseFilter is true for 'gate' and 'ml') and how much of it was mixed in. */
  noiseMode: z.enum(['off', 'gate', 'ml']).optional(),
  noiseStrength: z.number().min(0).max(1).optional(),
}).strict()

export const EffectsSchema = z.object({
  effects: z.literal(1),
  bubble: BubbleSchema,
  /** Sorted by start and never overlapping (normalizeSpans), in ms on the recording's timeline. */
  spans: z.array(SpanSchema).max(500),
  /** Shown as the bubble when the recording has no camera track. */
  avatar: AvatarSchema.optional(),
  capture: CaptureSchema.optional(),
  /**
   * The recording's "Noise filter" (Loom's player setting, R2-15): true plays it through the noise suppressor in the
   * player and on share pages, false plays it as recorded. Absent means the workspace default (noise.ts). It never
   * changes the files; the edit export's "Apply noise filter" does that.
   */
  noiseFilter: z.boolean().optional(),
  updatedAt: z.string(),
}).strict()

export type Effects = z.infer<typeof EffectsSchema>
export type Bubble = z.infer<typeof BubbleSchema>
export type Span = z.infer<typeof SpanSchema>
export type Position = z.infer<typeof PositionSchema>

export const DEFAULT_BUBBLE: Bubble = { shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } }

export function defaultEffects(now: Date = new Date()): Effects {
  return { effects: 1, bubble: DEFAULT_BUBBLE, spans: [], updatedAt: now.toISOString() }
}

/** Spans sorted, with overlaps resolved: a later-starting span cuts the one before it short. Empty spans are dropped. */
export function normalizeSpans(spans: readonly Span[]): Span[] {
  const sorted = [...spans].filter((s) => s.endMs > s.startMs).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const out: Span[] = []
  for (const s of sorted) {
    const last = out[out.length - 1]
    if (last && s.startMs < last.endMs) {
      if (last.mode === s.mode) { last.endMs = Math.max(last.endMs, s.endMs); continue }
      last.endMs = s.startMs
      if (last.endMs <= last.startMs) out.pop()
    }
    out.push({ ...s })
  }
  return out
}

/** The span in force at ms, if any. */
export function spanAt(spans: readonly Span[], ms: number): Span | undefined {
  return spans.find((s) => ms >= s.startMs && ms < s.endMs)
}

export interface Rect { x: number; y: number; width: number; height: number }

/** Where the bubble sits in a picture of width x height pixels (top-left origin), for the player and the export. */
export function bubbleRect(bubble: Bubble, width: number, height: number): Rect {
  const w = Math.round(width * SIZE_STEPS[bubble.size - 1]!)
  const h = Math.round(bubble.shape === 'portrait' ? w * 4 / 3 : w)
  const m = Math.round(width * MARGIN)
  const p = bubble.position
  let x: number
  let y: number
  if ('corner' in p) {
    x = p.corner.endsWith('left') ? m : width - m - w
    y = p.corner.startsWith('top') ? m : height - m - h
  } else {
    x = Math.round(p.x * width - w / 2)
    y = Math.round(p.y * height - h / 2)
  }
  x = Math.max(0, Math.min(width - w, x))
  y = Math.max(0, Math.min(height - h, y))
  return { x, y, width: w, height: h }
}

/** The corner radius of a shape at a bubble width, in pixels. */
export function bubbleRadius(bubble: Bubble, width: number): number {
  if (bubble.shape === 'circle') return width / 2
  if (bubble.shape === 'rounded') return width * 0.22
  if (bubble.shape === 'portrait') return width * 0.12
  return 0
}

/** A partial change an agent or the studio sends: the bubble's fields merge, spans and the rest replace. */
export const EffectsPatchSchema = z.object({
  bubble: z.object({
    shape: z.enum(SHAPES).optional(),
    size: z.number().int().min(1).max(5).optional(),
    position: PositionSchema.optional(),
    frame: FrameSchema.optional(),
  }).strict().optional(),
  spans: z.array(SpanSchema).max(500).optional(),
  avatar: AvatarSchema.nullable().optional(),
  capture: CaptureSchema.optional(),
  /** true or false sets the recording's Noise filter; null goes back to the workspace default. */
  noiseFilter: z.boolean().nullable().optional(),
}).strict()

export type EffectsPatch = z.infer<typeof EffectsPatchSchema>

export function applyPatch(current: Effects, patch: EffectsPatch, now: Date): Effects {
  const next: Effects = {
    effects: 1,
    bubble: { ...current.bubble, ...(patch.bubble ?? {}) } as Bubble,
    spans: normalizeSpans(patch.spans ?? current.spans),
    updatedAt: now.toISOString(),
  }
  const avatar = patch.avatar === null ? undefined : patch.avatar ?? current.avatar
  if (avatar) next.avatar = avatar
  const capture = patch.capture ?? current.capture
  if (capture) next.capture = capture
  const noiseFilter = patch.noiseFilter === null ? undefined : patch.noiseFilter ?? current.noiseFilter
  if (noiseFilter !== undefined) next.noiseFilter = noiseFilter
  return EffectsSchema.parse(next)
}

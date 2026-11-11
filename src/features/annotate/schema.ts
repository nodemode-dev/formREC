/**
 * The annotate track: what is drawn over a recording, kept as timed vectors in <recording>/annotate.json and never
 * burnt into the source. Every item has a start and an end in ms on the recording's timeline and coordinates
 * normalised to the screen picture (0..1 from its left and top edge, whatever size it is shown or exported at).
 *
 * Kinds: stroke (pen and highlighter, with each point's time), box, arrow, text, highlight (a tinted area), click (a
 * ripple where a click landed), confetti (a burst), blur (an area made unreadable), zoom (a keyframe the picture
 * zooms to, smoothly in and out).
 *
 * Also here: the click log the desktop agent's system-wide click hook writes (ClickLogSchema), imported as clicks.
 */
import { z } from 'zod'

/** 10 hours: no recording is longer, and nothing past it is ever drawn. */
export const MAX_MS = 10 * 60 * 60 * 1000
export const MAX_ITEMS = 5000
export const MAX_POINTS = 4000

const ms = z.number().int().min(0).max(MAX_MS)
/** A coordinate on the picture, 0..1 from the left (x) or top (y). */
const unit = z.number().min(0).max(1)
/** A length on the picture as a fraction of its width (strokes, text size uses the height). */
const size = z.number().positive().max(0.5)
export const ColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, 'a colour is #rrggbb')
export const ItemIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/)

const base = {
  id: ItemIdSchema,
  startMs: ms,
  endMs: ms,
  /** Fade out over this long before endMs (the studio pen's drawings fade by default). */
  fadeMs: z.number().int().min(0).max(60_000).default(0),
}

/** A point: x, y on the picture and when it was drawn (ms after the stroke's startMs). */
export const PointSchema = z.tuple([unit, unit, z.number().int().min(0).max(MAX_MS)])

export const StrokeSchema = z.object({
  ...base,
  kind: z.literal('stroke'),
  tool: z.enum(['pen', 'highlighter']),
  color: ColorSchema,
  width: size,
  points: z.array(PointSchema).min(1).max(MAX_POINTS),
})
export const BoxSchema = z.object({
  ...base, kind: z.literal('box'), x: unit, y: unit, w: unit, h: unit, color: ColorSchema, width: size.default(0.004),
  /** A translucent fill of the same colour (a "transparent box"). */
  fill: z.boolean().default(false),
})
export const ArrowSchema = z.object({
  ...base, kind: z.literal('arrow'), x1: unit, y1: unit, x2: unit, y2: unit, color: ColorSchema, width: size.default(0.005),
})
export const TextSchema = z.object({
  ...base,
  kind: z.literal('text'),
  x: unit,
  y: unit,
  /** Plain text, never markup; one line or a few. */
  text: z.string().min(1).max(280),
  color: ColorSchema,
  /** The type size as a fraction of the picture's height. */
  size: z.number().min(0.01).max(0.3).default(0.045),
  /** A dark plate behind the text, for reading over any picture. */
  plate: z.boolean().default(true),
})
export const HighlightSchema = z.object({
  ...base, kind: z.literal('highlight'), x: unit, y: unit, w: unit, h: unit, color: ColorSchema.default('#ffd400'),
})
export const ClickSchema = z.object({
  ...base,
  kind: z.literal('click'),
  x: unit,
  y: unit,
  button: z.enum(['left', 'right', 'middle']).default('left'),
  /** Where it came from: the studio page, the desktop agent's click hook, an agent over MCP, or the editor. */
  source: z.enum(['studio', 'desktop', 'agent', 'editor']).default('studio'),
  color: ColorSchema.default('#ffd400'),
})
export const ConfettiSchema = z.object({
  ...base, kind: z.literal('confetti'), x: unit.default(0.5), y: unit.default(0.35), seed: z.number().int().min(0).max(2 ** 31 - 1).default(1),
})
export const BlurSchema = z.object({
  ...base, kind: z.literal('blur'), x: unit, y: unit, w: unit, h: unit,
  /** 0..1: how strongly; 1 is a blur radius of 4% of the picture's height. */
  strength: z.number().min(0.1).max(1).default(0.6),
})
export const ZoomSchema = z.object({
  ...base,
  kind: z.literal('zoom'),
  /** The point zoomed to (the centre of the view once fully zoomed, clamped so the view stays on the picture). */
  x: unit,
  y: unit,
  scale: z.number().min(1).max(6),
  /** How long the zoom takes to ease in after startMs and out before endMs. */
  easeMs: z.number().int().min(0).max(10_000).default(600),
})

export const ItemSchema = z.discriminatedUnion('kind', [
  StrokeSchema, BoxSchema, ArrowSchema, TextSchema, HighlightSchema, ClickSchema, ConfettiSchema, BlurSchema, ZoomSchema,
]).refine((i) => i.endMs > i.startMs, { message: 'endMs must be after startMs' })
  .refine((i) => !('w' in i) || (i.w > 0 && i.h > 0 && i.x + i.w <= 1.0001 && i.y + i.h <= 1.0001), { message: 'the area must lie on the picture' })

export type Item = z.infer<typeof ItemSchema>
export type Kind = Item['kind']
export const KINDS = ['stroke', 'box', 'arrow', 'text', 'highlight', 'click', 'confetti', 'blur', 'zoom'] as const

export const TrackSchema = z.object({
  formrec: z.literal(1),
  kind: z.literal('annotate'),
  items: z.array(ItemSchema).max(MAX_ITEMS),
  updatedAt: z.string().optional(),
}).refine((t) => new Set(t.items.map((i) => i.id)).size === t.items.length, { message: 'item ids must be unique' })

export type Track = z.infer<typeof TrackSchema>

export function emptyTrack(): Track {
  return { formrec: 1, kind: 'annotate', items: [] }
}

/** An item to add: the id is optional (one is made), the rest is checked like a stored item. */
export const NewItemSchema = z.record(z.string(), z.unknown())

/**
 * The click log the desktop agent writes while a take records (its system-wide mouse hook sees every click, in any
 * app): screen pixels and ms since the take started, so it lines up with the screen track. Imported as click items.
 *   { "formrec": 1, "kind": "clicks", "screen": { "width": 2560, "height": 1440 },
 *     "clicks": [ { "t": 1520, "x": 812, "y": 400, "button": "left" } ] }
 * A click outside the screen (another display) is dropped on import.
 */
export const ClickLogSchema = z.object({
  formrec: z.literal(1),
  kind: z.literal('clicks'),
  screen: z.object({ width: z.number().int().positive().max(32_768), height: z.number().int().positive().max(32_768) }),
  /** The captured area's top-left on the virtual desktop, when the screen track is one display of several. */
  origin: z.object({ x: z.number().int(), y: z.number().int() }).default({ x: 0, y: 0 }),
  clicks: z.array(z.object({
    t: ms,
    x: z.number(),
    y: z.number(),
    button: z.enum(['left', 'right', 'middle']).default('left'),
  })).max(MAX_ITEMS),
})
export type ClickLog = z.infer<typeof ClickLogSchema>

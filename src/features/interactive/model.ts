/**
 * The interactive demo's format (zod), stored per recording as interactive.json next to recording.json, so the
 * recording's folder (and its package) carries it. A demo is a list of steps; each has one picture taken from the
 * recording's main picture, a hotspot over the element the step pointed at (in the picture's own pixels), and the
 * step's words as the callout. Edits (step text, hotspot position, hidden steps) live in the same file and survive a
 * rebuild. File names are fixed: interactive.json and interactive-<n>.webp or .png, n from 1.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { LANGUAGE } from '../transcripts/schema.js'

export const FEATURE_ID = 'interactive'
export const DEMO_FILE = 'interactive.json'
export const MAX_STEPS = 99
/** A step's picture file name; n is the step's place in the demo, hidden steps included. */
export const IMAGE_NAME = /^interactive-([1-9][0-9]?)\.(webp|png)$/
export const imageName = (n: number, format: 'webp' | 'png'): string => `interactive-${n}.${format}`

/** A box over the picture, in the picture's pixels. */
export const HotspotSchema = z.object({
  x: z.number().min(0).max(20_000),
  y: z.number().min(0).max(20_000),
  width: z.number().min(1).max(20_000),
  height: z.number().min(1).max(20_000),
})

export const StepSchema = z.object({
  /** The chapter's step id. */
  id: z.string().min(1).max(80),
  title: z.string().max(200),
  text: z.string().max(2000),
  image: z.string().regex(IMAGE_NAME),
  /** The moment on the recording's timeline the picture was taken at. */
  atMs: z.number().min(0),
  action: z.string().max(20).optional(),
  hotspot: HotspotSchema.optional(),
  /** Where a built step came from: a chapter of a walkthrough, or a click a person made (clicks.jsonl). */
  from: z.enum(['chapter', 'click']).optional(),
  hidden: z.boolean().default(false),
  /** The owner changed the title or words / moved the hotspot: a rebuild keeps them. */
  textEdited: z.boolean().default(false),
  hotspotEdited: z.boolean().default(false),
})

export const EndCardSchema = z.object({
  title: z.string().max(200),
  text: z.string().max(2000),
  cta: z.object({ label: z.string().min(1).max(60), url: z.string().max(2000) }).optional(),
  edited: z.boolean().default(false),
})

/** A short fingerprint of the words a translation was made from, so an edited original is not shown beside an old translation. */
export const sourceKey = (...parts: string[]): string => createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 12)

/**
 * The demo's words in one more language (transcripts owns translation: only languages the recording's transcript has
 * a translation for are made). Each entry keeps the key of the words it came from.
 */
export const TranslationSchema = z.object({
  title: z.string().max(300),
  steps: z.record(z.string().max(80), z.object({ title: z.string().max(200), text: z.string().max(2000), src: z.string().max(16) })),
  end: z.object({ title: z.string().max(200), text: z.string().max(2000), cta: z.string().max(60).optional(), src: z.string().max(16) }).optional(),
  at: z.string(),
})

export const DemoSchema = z.object({
  interactive: z.literal(1),
  recordingId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
  title: z.string().max(300),
  builtAt: z.string(),
  /** Every step's picture has this size (the demo's pictures are all one shape). */
  picture: z.object({ width: z.number().int().min(1).max(8192), height: z.number().int().min(1).max(8192), format: z.enum(['webp', 'png']) }),
  steps: z.array(StepSchema).min(1).max(MAX_STEPS),
  end: EndCardSchema.optional(),
  /** The language the words are in, when the transcript says (the original). */
  language: z.string().regex(LANGUAGE).optional(),
  translations: z.record(z.string().regex(LANGUAGE), TranslationSchema).optional(),
})

export type Translation = z.infer<typeof TranslationSchema>
export type Hotspot = z.infer<typeof HotspotSchema>
export type Step = z.infer<typeof StepSchema>
export type EndCard = z.infer<typeof EndCardSchema>
export type Demo = z.infer<typeof DemoSchema>

/** What a person or an agent may change: text, hotspot position, hidden steps, the end card's words, the title. */
export const EditsSchema = z.object({
  title: z.string().max(300).optional(),
  steps: z.array(z.object({
    id: z.string().min(1).max(80),
    title: z.string().max(200).optional(),
    text: z.string().max(2000).optional(),
    hidden: z.boolean().optional(),
    /** null takes the hotspot away. */
    hotspot: HotspotSchema.nullable().optional(),
  }).strict()).max(MAX_STEPS).optional(),
  end: z.object({ title: z.string().max(200).optional(), text: z.string().max(2000).optional() }).strict().optional(),
}).strict()

export type Edits = z.infer<typeof EditsSchema>

export class InteractiveError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** The steps a viewer walks through: hidden ones left out. */
export const visibleSteps = (demo: Demo): Step[] => demo.steps.filter((s) => !s.hidden)

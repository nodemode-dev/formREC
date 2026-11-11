/**
 * What the redact feature keeps per recording, in <recording>/redact.json: the replacements that were made (where, and
 * what kind, never what was there) and the last frame scan's suggestions (a time span, a box and a kind, never the text
 * that was read). Nothing in this file can give back a secret.
 */
import { z } from 'zod'

export const KindSchema = z.enum(['email', 'card', 'phone', 'key'])

const unit = z.number().min(0).max(1)

/** An area of the screen picture, 0 to 1 from its top left. */
export const BoxSchema = z.object({ x: unit, y: unit, w: unit, h: unit })
export type Box = z.infer<typeof BoxSchema>

export const SuggestionSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{10}$/),
  kind: KindSchema,
  startMs: z.number().int().min(0),
  endMs: z.number().int().min(0),
  box: BoxSchema,
})
export type Suggestion = z.infer<typeof SuggestionSchema>

export const ScanSchema = z.object({
  at: z.string(),
  /** False when Tesseract or FFmpeg is missing; `reason` says which and what to do. */
  available: z.boolean(),
  reason: z.string().max(500).optional(),
  frames: z.number().int().min(0),
  intervalMs: z.number().int().min(0),
  suggestions: z.array(SuggestionSchema).max(2000),
})
export type Scan = z.infer<typeof ScanSchema>

/** One replacement, as a position and a kind. `unit` says what `from` and `to` count. */
export const AppliedSchema = z.object({
  at: z.string(),
  kind: KindSchema,
  where: z.enum(['words', 'captions', 'translation', 'ai', 'frames', 'chapters', 'comments', 'documents']),
  /** What was changed: "transcript", "segment 4", "fr segment 2", "ai summary", "chapter 2 title", "comment", "export captions", "blur". */
  unit: z.string().max(60),
  from: z.number().int().min(0),
  to: z.number().int().min(0),
  startMs: z.number().int().min(0).optional(),
  endMs: z.number().int().min(0).optional(),
})
export type Applied = z.infer<typeof AppliedSchema>

export const RedactFileSchema = z.object({
  redact: z.literal(1),
  applied: z.array(AppliedSchema).max(20_000).default([]),
  scan: ScanSchema.optional(),
})
export type RedactFile = z.infer<typeof RedactFileSchema>

export function emptyFile(): RedactFile {
  return { redact: 1, applied: [] }
}

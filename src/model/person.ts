/**
 * A person's recording: the browser records the screen and the person drops
 * marks while they talk. Marks become chapters on the timeline.
 */
import { z } from 'zod'
import { CodeAnchorSchema, UiAnchorSchema } from './walkthrough.js'
import type { ResolvedAnchor } from './recording.js'
import { parseAnchorText } from './anchor-text.js'
import { CaptureInputSchema } from './capture.js'
import { MAX_TAKE_MS } from './session.js'

/** A code anchor as an object or as typed text (see parseAnchorText). */
export const MarkAnchorSchema = z.union([
  CodeAnchorSchema,
  z.string().transform((text, ctx) => {
    const anchor = parseAnchorText(text)
    if (!anchor) {
      ctx.addIssue({ code: 'custom', message: `not a code anchor: ${text}` })
      return z.NEVER
    }
    return anchor
  }),
])

export const MarkSchema = z.object({
  title: z.string().min(1).max(120),
  say: z.string().max(2000).default(''),
  atMs: z.number().min(0),
  ui: UiAnchorSchema.optional(),
  code: z.array(MarkAnchorSchema).max(20).default([]),
})

export const PersonRecordingSchema = z.object({
  title: z.string().min(1).max(200),
  summary: z.string().max(4000).default(''),
  durationMs: z.number().min(0).max(MAX_TAKE_MS),
  marks: z.array(MarkSchema).max(500).default([]),
  /** A studio take's capture (src/model/capture.ts); the master is filled in by the server. */
  capture: CaptureInputSchema.optional(),
})

export type Mark = z.infer<typeof MarkSchema>
export type PersonRecording = z.infer<typeof PersonRecordingSchema>

export interface MarkSpan {
  index: number
  mark: Mark
  startMs: number
  endMs: number
}

/** Each mark runs until the next one (or the end); marks past the end are clamped. */
export function markSpans(rec: PersonRecording): MarkSpan[] {
  const marks = rec.marks.length > 0 ? rec.marks : [{ title: rec.title, say: rec.summary, atMs: 0, code: [] }]
  const sorted = [...marks].sort((a, b) => a.atMs - b.atMs)
  return sorted.map((mark, index) => {
    const startMs = Math.min(mark.atMs, rec.durationMs)
    const next = sorted[index + 1]
    const endMs = next ? Math.min(next.atMs, rec.durationMs) : rec.durationMs
    return { index, mark, startMs, endMs }
  })
}

export function stepIdFor(span: MarkSpan): string {
  return `mark-${span.index + 1}`
}

export type AnchorResolver = (anchors: Mark['code']) => Promise<ResolvedAnchor[]>

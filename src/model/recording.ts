/**
 * A recording: a recorded walkthrough. One video, chapters on its timeline, and
 * for each chapter the UI and the resolved code it is about.
 */
import { z } from 'zod'
import { UiAnchorSchema } from './walkthrough.js'

export const ResolvedAnchorSchema = z.object({
  path: z.string(),
  line: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  symbol: z.string().optional(),
  note: z.string().optional(),
  status: z.enum(['ok', 'missing-file', 'line-out-of-range', 'symbol-not-found', 'outside-root', 'refused', 'no-codebase']),
  snippet: z.string().optional(),
  commit: z.string().optional(),
  url: z.string().optional(),
})

export const ChapterSchema = z.object({
  stepId: z.string(),
  title: z.string(),
  say: z.string(),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  ui: UiAnchorSchema.optional(),
  pageUrl: z.string().optional(),
  code: z.array(ResolvedAnchorSchema),
  error: z.string().optional(),
})

export const RecordingSchema = z.object({
  formrec: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
  title: z.string(),
  summary: z.string(),
  source: z.enum(['person', 'agent']),
  createdAt: z.string(),
  video: z.string(),
  durationMs: z.number().min(0),
  viewport: z.object({ width: z.number(), height: z.number() }).optional(),
  codebase: z
    .object({ root: z.string().optional(), commit: z.string().optional(), repoUrl: z.string().optional() })
    .optional(),
  chapters: z.array(ChapterSchema),
})

export type ResolvedAnchor = z.infer<typeof ResolvedAnchorSchema>
export type Chapter = z.infer<typeof ChapterSchema>
export type Recording = z.infer<typeof RecordingSchema>

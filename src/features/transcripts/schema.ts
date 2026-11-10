/**
 * A recording's transcript: <data>/recordings/<id>/transcripts.json. The edit feature codes against this shape (it cuts
 * the words marked `filler` and the `silences`), the ai feature reads it for summaries, the library's search calls
 * /api/transcripts/search. Times are ms on the recording's timeline, like chapters.
 */
import { z } from 'zod'

/** BCP 47 style codes as whisper and people write them: "en", "pt-br", "zh". */
export const LANGUAGE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/

export const WordSchema = z.object({
  text: z.string().min(1).max(200),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  speaker: z.string().max(80).optional(),
  /** An "um", "uh" or a stutter: the edit feature offers to cut these (R2-06). */
  filler: z.boolean().optional(),
})

export const SegmentSchema = z.object({
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  text: z.string().max(5000),
  speaker: z.string().max(80).optional(),
})

export const SilenceSchema = z.object({ startMs: z.number().min(0), endMs: z.number().min(0) })

export const TranscriptSchema = z.object({
  language: z.string().regex(LANGUAGE),
  /** How it was made: whisper.cpp (with the model), an imported file, pasted text, a walkthrough's captions. */
  engine: z.string().min(1).max(80),
  words: z.array(WordSchema).max(200_000),
  segments: z.array(SegmentSchema).max(50_000),
  /** A person corrected it: a new transcription asks before replacing it. */
  edited: z.boolean(),
  /** Captions in other languages, one list of segments per language code (R2-26). */
  translations: z.record(z.string().regex(LANGUAGE), z.array(SegmentSchema)).optional(),
  /** Long pauses between words, worth skipping while watching or cutting (R2-07, R3-42). Added in 0.4.0, optional. */
  silences: z.array(SilenceSchema).optional(),
})

export type Word = z.infer<typeof WordSchema>
export type Segment = z.infer<typeof SegmentSchema>
export type Silence = z.infer<typeof SilenceSchema>
export type Transcript = z.infer<typeof TranscriptSchema>

/** Settings of the feature, in <data>/transcripts/settings.json. */
export const SettingsSchema = z.object({
  /** Transcribe each new recording once it is saved (needs whisper.cpp and a model). */
  auto: z.boolean().default(false),
  model: z.enum(['tiny', 'base']).default('base'),
  /** "auto" lets whisper detect it from the first 30 seconds. */
  language: z.union([z.literal('auto'), z.string().regex(LANGUAGE)]).default('auto'),
  /** Legacy: recordings hidden before per-video settings; workspace/video-settings.ts reads it once, then transcriptShown is the recording's own. */
  hidden: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/)).max(100_000).default([]),
})
export type Settings = z.infer<typeof SettingsSchema>

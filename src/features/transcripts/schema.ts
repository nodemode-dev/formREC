/**
 * A recording's transcript: <data>/recordings/<id>/transcripts.json. The edit feature codes against this shape (it cuts
 * the words marked `filler` and the `silences`), the ai feature reads it for summaries, the library's search calls
 * /api/transcripts/search. Times are ms on the recording's timeline, like chapters.
 */
import { z } from 'zod'
import { MODEL_NAMES, type ModelName } from './models.js'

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
  /** Made from live captions while recording; the full pass after saving replaces it (0.5.0, optional). */
  draft: z.boolean().optional(),
  /** Names a person gave speakers (track person or "Speaker 1" -> display name); a new transcription applies them again. */
  speakerNames: z.record(z.string().min(1).max(80), z.string().min(1).max(80)).optional(),
})

export type Word = z.infer<typeof WordSchema>
export type Segment = z.infer<typeof SegmentSchema>
export type Silence = z.infer<typeof SilenceSchema>
export type Transcript = z.infer<typeof TranscriptSchema>

/** Settings of the feature, in <data>/transcripts/settings.json. */
export const SettingsSchema = z.object({
  /** Transcribe each new recording once it is saved (needs whisper.cpp and a model). */
  auto: z.boolean().default(false),
  model: z.enum(MODEL_NAMES as [ModelName, ...ModelName[]]).default('base'),
  /** "auto" lets whisper detect it from the first 30 seconds. */
  language: z.union([z.literal('auto'), z.string().regex(LANGUAGE)]).default('auto'),
  /** auto: whisper.cpp uses a GPU backend when the build has one; cpu forces -ng; gpu asks for the GPU. */
  device: z.enum(['auto', 'cpu', 'gpu']).default('auto'),
  /** Threads for whisper.cpp (-t); 0 picks one fewer than the cores. */
  threads: z.number().int().min(0).max(64).default(0),
  /** Write the transcript in English whatever language was spoken (-tr; needs a multilingual model). */
  translate: z.boolean().default(false),
  /** For a recording with one mixed audio track: tinydiarize marks speaker turns (needs the small.en-tdrz model). */
  mixedSpeakers: z.enum(['off', 'tinydiarize']).default('off'),
  /** Live captions while recording (the studio's toggle keeps its own on/off; this is which model they may use). */
  liveModel: z.enum(['auto', ...MODEL_NAMES] as [string, ...string[]]).default('auto'),
  /** Legacy: recordings hidden before per-video settings; workspace/video-settings.ts reads it once, then transcriptShown is the recording's own. */
  hidden: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/)).max(100_000).default([]),
})
export type Settings = z.infer<typeof SettingsSchema>

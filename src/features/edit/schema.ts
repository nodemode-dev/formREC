/**
 * edit.json: a recording's edit decision list, kept beside recording.json. Editing never changes a recorded file: the
 * list says which spans of the recording's timeline are kept and in what order, which clips from other recordings or
 * files are stitched in, and how the export looks and sounds. Every change is a new version; going back is a new
 * version too, so nothing is ever lost.
 */
import { z } from 'zod'

export const FEATURE_ID = 'edit'
export const RECORDING_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
/** Files this feature writes in a recording's folder; the media route serves exactly these names. */
export const EDIT_FILES = /^edit-[a-z0-9-]{1,40}\.(mp4|webm|gif|m4a|wav|png|jpg|mp3|ogg|mov)$/
export const CLIP_FILE = /^edit-clip-[a-z0-9]{6,20}\.(mp4|webm|mov|m4a|wav|mp3|ogg)$/
export const MUSIC_FILE = /^edit-music-[a-z0-9]{6,20}\.(m4a|mp3|wav|ogg|webm)$/
export const TTS_FILE = /^edit-tts-[a-z0-9]{6,20}\.wav$/
const HEX = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const ms = z.number().min(0).max(24 * 3600_000)

export const SegmentSchema = z.discriminatedUnion('source', [
  /** A span of this recording's own timeline. */
  z.object({ source: z.literal('self'), startMs: ms, endMs: ms }),
  /** A span of another recording in the library (its original timeline); that recording is not changed. */
  z.object({ source: z.literal('recording'), recordingId: z.string().regex(RECORDING_ID), title: z.string().max(200).optional(), startMs: ms, endMs: ms }),
  /** A span of a media file added to this recording's folder (an upload). */
  z.object({ source: z.literal('file'), file: z.string().regex(CLIP_FILE), name: z.string().max(200).optional(), startMs: ms, endMs: ms }),
])
export type Segment = z.infer<typeof SegmentSchema>

export const BackgroundSchema = z.object({
  kind: z.enum(['none', 'color', 'gradient']),
  color: HEX,
  color2: HEX,
  /** The frame around the picture, as a share of the output's height (0 to 0.25). */
  padding: z.number().min(0).max(0.25),
})

export const MusicSchema = z.object({ file: z.string().regex(MUSIC_FILE), name: z.string().max(200).optional(), volume: z.number().min(0).max(1), duck: z.boolean() })

/** A span of this recording's own timeline whose sound is replaced by a synthesised voice (R2-10). */
export const TtsSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{6,20}$/),
  startMs: ms,
  endMs: ms,
  text: z.string().min(1).max(500),
  engine: z.string().max(40),
  file: z.string().regex(TTS_FILE),
  /** How long the synthesised speech is; it is sped up (to 2x) or padded to fit the span. */
  durationMs: z.number().min(0).optional(),
})

export const EditStateSchema = z.object({
  segments: z.array(SegmentSchema).min(1).max(2000),
  background: BackgroundSchema.default({ kind: 'none', color: '#1d2433', color2: '#4b3a78', padding: 0.06 }),
  music: MusicSchema.nullable().default(null),
  /** Noise reduction on export: FFmpeg afftdn (light, strong) or arnndn (voice, needs a model file). */
  noise: z.enum(['off', 'light', 'strong', 'voice']).default('off'),
  /** Burn captions into the picture on export. */
  captions: z.boolean().default(false),
  tts: z.array(TtsSchema).max(10).default([]),
})
export type EditState = z.infer<typeof EditStateSchema>
export type EditStateInput = z.input<typeof EditStateSchema>

export const VersionSchema = z.object({
  n: z.number().int().min(0),
  createdAt: z.string(),
  label: z.string().max(160),
  state: EditStateSchema,
})
export type Version = z.infer<typeof VersionSchema>

export const EditFileSchema = z.object({
  formrec: z.literal(1),
  /** The version the player and exports use. */
  current: z.number().int().min(0),
  versions: z.array(VersionSchema).min(1).max(1000),
})
export type EditFile = z.infer<typeof EditFileSchema>

/** The words a transcript gives (the transcripts feature's transcripts.json); read loosely, only what editing needs. */
export const TranscriptSchema = z.object({
  language: z.string().optional(),
  words: z.array(z.object({
    text: z.string(),
    startMs: z.number().min(0),
    endMs: z.number().min(0),
    speaker: z.string().optional(),
    filler: z.boolean().optional(),
  }).passthrough()).default([]),
  segments: z.array(z.object({ text: z.string().optional(), startMs: z.number().optional(), endMs: z.number().optional() }).passthrough()).default([]),
}).passthrough()
export type Transcript = z.infer<typeof TranscriptSchema>
export type Word = Transcript['words'][number]

export function originalState(durationMs: number): EditState {
  return EditStateSchema.parse({ segments: [{ source: 'self', startMs: 0, endMs: Math.max(1, Math.round(durationMs)) }] })
}

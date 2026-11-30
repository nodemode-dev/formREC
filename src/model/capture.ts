/**
 * How a studio take was captured, kept in recording.json as `capture`: the microphone preset, the quality asked for,
 * what the browser reported it applied to each track (MediaStreamTrack.getSettings(), known keys only), whether the
 * microphone went through the Effects chain, the room tone at the start, the lossless master beside the Opus track,
 * and the clips counted while recording with their take times. The client sends it with Save; the server fills the
 * master from the file it holds, never from the client's word (src/studio/finish.ts).
 */
import { z } from 'zod'

export const TrackSettingsSchema = z.object({
  width: z.number().optional(),
  height: z.number().optional(),
  frameRate: z.number().optional(),
  aspectRatio: z.number().optional(),
  sampleRate: z.number().optional(),
  sampleSize: z.number().optional(),
  channelCount: z.number().optional(),
  latency: z.number().optional(),
  echoCancellation: z.boolean().optional(),
  noiseSuppression: z.boolean().optional(),
  autoGainControl: z.boolean().optional(),
  displaySurface: z.string().max(40).optional(),
  facingMode: z.string().max(40).optional(),
  resizeMode: z.string().max(40).optional(),
})

export const CaptureTrackSchema = z.object({
  kind: z.enum(['screen', 'camera', 'mic', 'system']),
  label: z.string().max(200),
  settings: TrackSettingsSchema,
})

export const MasterSchema = z.object({
  file: z.literal('master-host-mic.wav'),
  sampleRate: z.number().int().min(8000).max(192_000),
  bitsPerSample: z.number().int(),
  channels: z.number().int().min(1).max(2),
  bytes: z.number().int().min(0),
  durationMs: z.number().min(0),
  /** False when the take ended before the master's last chunk arrived (a crash, a closed tab). */
  complete: z.boolean(),
})

export const ClipSchema = z.object({ atMs: z.number().min(0), peakDb: z.number() })

export const LevelCheckSchema = z.object({
  peakDb: z.number().nullable(),
  maxDb: z.number().nullable(),
  clips: z.number().int().min(0),
  advice: z.enum(['up', 'down', 'ok', 'silent']),
  byDb: z.number(),
})

export const CaptureSchema = z.object({
  preset: z.enum(['standard', 'voice-master']),
  requested: z.object({ quality: z.string().max(20), width: z.number().int().min(0), height: z.number().int().min(0) }),
  tracks: z.array(CaptureTrackSchema).max(12),
  micEffects: z.boolean().default(false),
  roomToneMs: z.number().min(0).max(60_000).optional(),
  master: MasterSchema.optional(),
  levels: z.object({ clips: z.array(ClipSchema).max(5000), check: LevelCheckSchema.optional() }).optional(),
})

/** What Save may carry: everything but the master, which the server reads from its own file. */
export const CaptureInputSchema = CaptureSchema.omit({ master: true })

export type Capture = z.infer<typeof CaptureSchema>
export type CaptureInput = z.infer<typeof CaptureInputSchema>

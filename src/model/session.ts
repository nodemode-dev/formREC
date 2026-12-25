/**
 * A studio session: a take being recorded by the host and any guests, each
 * source streamed in chunks to its own track file while recording, so a
 * closed tab or a dropped guest loses at most one chunk.
 */
import { z } from 'zod'
import { TRACK_ID, TrackFormatSchema, TrackKindSchema } from './recording.js'

export const StudioModeSchema = z.enum(['screen', 'camera', 'audio'])

export const SessionTrackSchema = z.object({
  id: z.string().regex(TRACK_ID),
  kind: TrackKindSchema,
  person: z.string().min(1).max(80),
  host: z.boolean(),
  /** Who may write it: "host" or a paired device id. */
  owner: z.string(),
  mime: z.string().max(120),
  /** WebM or fragmented MP4, from the mime the recorder announced; the first chunk must be that format. Sessions from before MP4 are WebM. */
  format: TrackFormatSchema.default('webm'),
  /** Server clock (ms) when the first sample was taken. */
  startedAt: z.number(),
  /** Where the track starts on the take's timeline (paused time left out). */
  takeOffsetMs: z.number().optional(),
  /** The recorder's own id: registering again with it (a retry) returns the same track. */
  nonce: z.string().max(40).optional(),
  chunks: z.number().int().min(0),
  bytes: z.number().int().min(0),
  durationMs: z.number().min(0).optional(),
  ended: z.boolean(),
})

export const PauseSchema = z.object({ atMs: z.number().min(0), lengthMs: z.number().min(0) })

export const TakeSchema = z.object({
  startedAt: z.number(),
  stoppedAt: z.number().optional(),
  pausedAt: z.number().optional(),
  pausedMs: z.number().min(0),
  /** Each pause, at its place on the take's timeline: a guest that missed one has that much extra. */
  pauses: z.array(PauseSchema).default([]),
})

export const SessionSchema = z.object({
  formrec: z.literal(1),
  id: z.string(),
  title: z.string().min(1).max(200),
  mode: StudioModeSchema,
  createdAt: z.string(),
  state: z.enum(['ready', 'recording', 'paused', 'stopped', 'saving', 'saved']),
  take: TakeSchema.optional(),
  tracks: z.array(SessionTrackSchema),
})

export const NewSessionSchema = z.object({
  title: z.string().min(1).max(200),
  mode: StudioModeSchema,
})

export const NewTrackSchema = z.object({
  kind: TrackKindSchema,
  mime: z.string().max(120).regex(/^(video|audio)\/(webm|mp4)(;[a-z0-9=.,"\s-]*)?$/i, 'tracks are WebM or MP4'),
  startedAt: z.number(),
  person: z.string().min(1).max(80).optional(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
})

/** The longest take, for every length a client reports. */
export const MAX_TAKE_MS = 24 * 3_600_000

export const EndTrackSchema = z.object({ durationMs: z.number().min(0).max(MAX_TAKE_MS) })

export type StudioMode = z.infer<typeof StudioModeSchema>
export type SessionTrack = z.infer<typeof SessionTrackSchema>
export type Session = z.infer<typeof SessionSchema>

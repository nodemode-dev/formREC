/**
 * A recording: chapters on a timeline, the tracks that make it up (screen,
 * camera and microphone of each person, one file each), and for walkthrough
 * chapters the UI and the resolved code they are about.
 */
import { z } from 'zod'
import { UiAnchorSchema } from './walkthrough.js'
import { CaptureSchema } from './capture.js'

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
  /** The step's action kind (click, fill, press, goto and the rest), when it had one. */
  action: z.string().max(20).optional(),
  /** When the action began on the timeline. */
  actionMs: z.number().min(0).optional(),
  /** The element the step pointed at, in the viewport's CSS pixels just before the action (the recording's viewport). */
  box: z.object({ x: z.number(), y: z.number(), width: z.number().min(0), height: z.number().min(0) }).optional(),
})

export const TRACK_ID = /^[a-z0-9][a-z0-9-]{0,40}$/
export const TrackKindSchema = z.enum(['screen', 'camera', 'mic'])
/** A track is WebM (Chromium, Firefox) or fragmented MP4 (WebKit: Safari, the Linux and macOS desktop webviews). */
export const TrackFormatSchema = z.enum(['webm', 'mp4'])
export type TrackFormat = z.infer<typeof TrackFormatSchema>
/** The file name of a track in its recording's folder; the extension is its format. */
export const TRACK_FILE = /^track-[a-z0-9][a-z0-9-]{0,40}\.(webm|mp4)$/
export const trackFileName = (trackId: string, format: TrackFormat = 'webm'): string => `track-${trackId}.${format}`

/** One source of one person, recorded to its own file, placed on the timeline at offsetMs. */
export const RecordedTrackSchema = z.object({
  id: z.string().regex(TRACK_ID),
  kind: TrackKindSchema,
  person: z.string().min(1).max(80),
  host: z.boolean(),
  file: z.string().regex(TRACK_FILE),
  offsetMs: z.number(),
  durationMs: z.number().min(0),
  bytes: z.number().int().min(0),
  complete: z.boolean(),
})

/** A short clip cut from another recording (the clips feature): the source's id, the span of its timeline, the shape. */
export const ClipOfSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
  shape: z.enum(['9:16', '1:1', '16:9']),
})

/**
 * Present on a variant (src/variants): the recording whose walkthrough it was made from (absent when it came from a
 * file) and the values its variables took, except the ones the walkthrough marks private. The source is never changed.
 */
export const VariantOfSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/).optional(),
  values: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().max(500)),
})

export const RecordingSchema = z.object({
  formrec: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
  title: z.string(),
  summary: z.string(),
  source: z.enum(['person', 'agent']),
  /** Whose it is: a person's email in a workspace with people; absent means the owner of this computer. Links keep working when it changes. */
  owner: z.string().max(254).optional(),
  createdAt: z.string(),
  /** When a re-record last made this a new version (wtdiff); the share page shows "Updated on". Absent until then. */
  updatedAt: z.string().optional(),
  /** Which version this is after re-records (1 is the first recording); earlier versions are kept in versions/. */
  version: z.number().int().min(1).optional(),
  mode: z.enum(['walkthrough', 'screen', 'camera', 'audio']).default('walkthrough'),
  /** The main picture: video.webm for walkthroughs, a track file for studio recordings, none for audio. */
  video: z.string().optional(),
  tracks: z.array(RecordedTrackSchema).default([]),
  /** Pauses on the timeline (studio): a track recorded through one carries that much extra. */
  pauses: z.array(z.object({ atMs: z.number().min(0), lengthMs: z.number().min(0) })).default([]),
  durationMs: z.number().min(0),
  viewport: z.object({ width: z.number(), height: z.number() }).optional(),
  codebase: z
    .object({ root: z.string().optional(), commit: z.string().optional(), repoUrl: z.string().optional() })
    .optional(),
  chapters: z.array(ChapterSchema),
  /**
   * Keys shown on screen (keycast): a walkthrough's presses and counts of typed characters, on the timeline. Labels
   * are shortcuts, named keys or `typed N characters`, never a typed character and nothing for a secret.
   */
  keys: z.array(z.object({ atMs: z.number().min(0), label: z.string().min(1).max(60) })).max(2000).optional(),
  /** Present on a clip: the recording it was cut from and the span. The source is never changed by making a clip. */
  clipOf: ClipOfSchema.optional(),
  /** Present on a variant: where it came from and the values it was recorded with. */
  variantOf: VariantOfSchema.optional(),
  /** A studio take's capture: the preset, what the browser applied to each track, the master WAV, the clips (src/model/capture.ts). */
  capture: CaptureSchema.optional(),
})

export type VariantOf = z.infer<typeof VariantOfSchema>
export type ClipOf = z.infer<typeof ClipOfSchema>
export type ResolvedAnchor = z.infer<typeof ResolvedAnchorSchema>
export type Chapter = z.infer<typeof ChapterSchema>
export type Recording = z.infer<typeof RecordingSchema>
export type RecordingInput = z.input<typeof RecordingSchema>
export type TrackKind = z.infer<typeof TrackKindSchema>
export type RecordedTrack = z.infer<typeof RecordedTrackSchema>

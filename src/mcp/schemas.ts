/**
 * The output schemas of the core tools: what `structuredContent` holds (the text block carries the same JSON for
 * clients that read only text). Objects are not strict, so a field added later never fails an older schema.
 */
import { z } from 'zod'
import { RecordingSchema } from '../model/recording.js'

const AnchorStatus = z.string().describe('ok, missing-file, line-out-of-range, symbol-not-found, outside-root, refused or no-codebase')

export const RecordingFiles = z.object({
  folder: z.string().describe('the recording folder (0700)'),
  video: z.string().describe('video.webm, the main picture of a walkthrough'),
  captions: z.string().describe('captions.vtt'),
  chapters: z.string().describe('chapters.vtt'),
})

export const ValidateOutput = {
  valid: z.literal(true).describe('the walkthrough parsed (an invalid one is an error instead)'),
  title: z.string(),
  steps: z.number().int(),
  commit: z.string().optional().describe('the codebase head commit, when a codebase was named'),
  problems: z.array(z.string()).describe('"<step>: <path> <status>" for every code anchor that is not ok; empty when ready to record'),
  detail: z.array(
    z.object({
      id: z.string(),
      action: z.string(),
      code: z.array(z.object({ path: z.string(), line: z.number().optional(), endLine: z.number().optional(), status: AnchorStatus })),
    }),
  ),
}

export const RecordOutput = {
  id: z.string().describe('the new recording id, for formrec_get, formrec_rename, formrec_delete and the feature tools'),
  title: z.string(),
  durationMs: z.number(),
  files: RecordingFiles,
  player: z.string().optional().describe('the player link on the running FormREC, when one runs'),
  chapters: z.array(
    z.object({
      stepId: z.string(),
      startMs: z.number(),
      endMs: z.number(),
      error: z.string().optional(),
      code: z.array(z.string()).describe('"<path>:<line> <status>"'),
    }),
  ),
  failedSteps: z.array(z.string()).describe('steps whose action failed; check them before reporting success'),
}

export const ListItem = z.object({
  id: z.string(),
  title: z.string(),
  source: z.enum(['person', 'agent']),
  mode: z.string().optional(),
  createdAt: z.string(),
  durationMs: z.number(),
  chapters: z.number().int(),
  tracks: z.number().int().optional(),
})

export const ListOutput = {
  recordings: z.array(ListItem).describe('newest first'),
  count: z.number().int(),
  total: z.number().int().describe('how many there are before limit and query'),
}

export const GetOutput = RecordingSchema.extend({
  files: RecordingFiles,
  player: z.string().optional(),
}).shape

export const DemosOutput = {
  note: z.string(),
  demos: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      kind: z.enum(['walkthrough', 'studio']),
      shows: z.string(),
      pointAt: z.string(),
      route: z.string(),
      player: z.string().optional(),
      durationMs: z.number().optional(),
      tracks: z.number().optional(),
      chapters: z.array(z.object({ id: z.string().optional(), title: z.string().optional(), startMs: z.number().optional() })).optional(),
    }),
  ),
}

export const RenameOutput = { id: z.string(), title: z.string(), summary: z.string(), changed: z.boolean() }
export const DeleteOutput = { deleted: z.string() }
export const FormcutOutput = { id: z.string(), projectId: z.string(), clips: z.number().int() }

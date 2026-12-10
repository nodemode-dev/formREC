/**
 * The edit feature: non-destructive editing of any recording (trim, split, delete, stitch, edit by transcript,
 * fillers and pauses, replaced speech, frame, music, noise, captions), versions, exports, thumbnails and the GIF
 * preview, duplicate, and hand-offs to FormEncoder and FormWav. See schema.ts for edit.json.
 *
 * Routes (behind the token), all under /api/edit/:
 *   GET  -/status                      FFmpeg, text to speech and the voice model found here
 *   GET  -/jobs/:job                   an export's progress
 *   GET  :id                           the edit, its versions, transcript words and outputs
 *   POST :id/ops                       one operation (OpSchema); a new version
 *   POST :id/revert {version?}         back to a version, or to the original
 *   GET  :id/suggestions?kind=fillers|repeats|silences&minMs&db
 *   POST :id/cleanup                   fillers + pauses + noise in one version
 *   POST :id/tts {startMs,endMs,text}  replace a span's speech with a synthesised voice
 *   POST :id/clip?name= (body)         add an uploaded media file as a clip (returns its file; then ops insert)
 *   POST :id/music?name= (body)        set the background music
 *   POST :id/thumbnail {kind,atMs} or an image body
 *   POST :id/gif {startMs?,lengthMs?}
 *   GET  :id/peaks   POST :id/filmstrip
 *   POST :id/export {format,height,captions?,layout?}  returns a job (the one exporter; documents and share call it)
 *   POST :id/duplicate
 *   POST :id/send {to: formencoder|formwav}
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { readJsonBody, receiveFile, UploadTooLarge } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { HandoffError } from '../../handoff/formcut.js'
import { BadId, type Library } from '../../store/library.js'
import { EDIT_FILES, FEATURE_ID } from './schema.js'
import { EditError } from './ops.js'
import { FfmpegMissing, ffmpegInfo, RenderError } from './media.js'
import { EditService, ExportSchema, NotFound, OpSchema, type Job } from './service.js'
import { findTts } from './tts.js'
import { sendTo } from './handoff.js'

export const UPLOAD_LIMIT = 4 * 1024 ** 3
const IMAGE_LIMIT = 20 * 1024 * 1024

const services = new WeakMap<Library, EditService>()
export function serviceFor(library: Library): EditService {
  let s = services.get(library)
  if (!s) { s = new EditService(library); services.set(library, s) }
  return s
}

function status(error: unknown): number {
  if (error instanceof NotFound || error instanceof BadId) return 404
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof EditError) return 400
  if (error instanceof UploadTooLarge) return 413
  if (error instanceof HandoffError) return 502
  if (error instanceof FfmpegMissing) return 503
  if (error instanceof RenderError) return 500
  return 500
}

function message(error: unknown): string {
  if (error instanceof z.ZodError) return error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
  return (error as Error).message
}

async function readBuffer(req: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new UploadTooLarge(`upload is larger than ${limit} bytes`)
    parts.push(chunk as Buffer)
  }
  return Buffer.concat(parts)
}

const RevertSchema = z.object({ version: z.number().int().min(0).optional() })
const ThumbSchema = z.object({ kind: z.enum(['auto', 'frame']), atMs: z.number().min(0).optional() })
const GifSchema = z.object({ startMs: z.number().min(0).optional(), lengthMs: z.number().min(500).max(15_000).optional() })
const SpeakSchema = z.object({ startMs: z.number().min(0), endMs: z.number().min(0), text: z.string().min(1).max(500) })
const CleanupSchema = z.object({
  fillers: z.boolean().optional(), repeats: z.boolean().optional(), silences: z.boolean().optional(),
  noise: z.enum(['off', 'light', 'strong', 'voice']).optional(), minSilenceMs: z.number().min(300).max(60_000).optional(),
})
const SendSchema = z.object({ to: z.enum(['formencoder', 'formwav']) })

export async function editStatus(dataDir?: string) {
  const info = await ffmpegInfo()
  const tts = await findTts(process.env, dataDir)
  return { ffmpeg: info, tts: tts ? { name: tts.name } : null }
}

function routes(ctx: FeatureContext) {
  const svc = serviceFor(ctx.library)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== FEATURE_ID) return false
    const method = req.method ?? 'GET'
    const [, , id, sub, extra] = parts
    try {
      if (id === '-' && sub === 'status' && method === 'GET') { sendJson(res, 200, await editStatus(ctx.library.dataDir)); return true }
      if (id === '-' && sub === 'jobs' && extra && method === 'GET') {
        const job = svc.job(extra)
        sendJson(res, job ? 200 : 404, job ?? { error: `no export ${extra}` })
        return true
      }
      if (!id || id === '-') return false
      if (!sub && method === 'GET') { sendJson(res, 200, { ...(await svc.info(id)), jobs: svc.jobsFor(id) }); return true }
      if (sub === 'ops' && method === 'POST') { await svc.apply(id, OpSchema.parse(await readJsonBody(req))); sendJson(res, 200, await svc.info(id)); return true }
      if (sub === 'revert' && method === 'POST') { await svc.revert(id, RevertSchema.parse(await readJsonBody(req)).version); sendJson(res, 200, await svc.info(id)); return true }
      if (sub === 'suggestions' && method === 'GET') {
        const kind = url.searchParams.get('kind') ?? 'fillers'
        const num = (k: string): number | undefined => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) : undefined)
        const list = kind === 'silences' ? await svc.silences(id, { minMs: num('minMs'), noiseDb: num('db') }) : await svc.fillers(id, kind === 'repeats')
        sendJson(res, 200, { kind, suggestions: list })
        return true
      }
      if (sub === 'cleanup' && method === 'POST') {
        const out = await svc.cleanup(id, CleanupSchema.parse(await readJsonBody(req)))
        sendJson(res, 200, { ...(await svc.info(id)), removed: out.removed, notes: out.notes })
        return true
      }
      if (sub === 'tts' && method === 'POST') { await svc.speak(id, SpeakSchema.parse(await readJsonBody(req))); sendJson(res, 200, await svc.info(id)); return true }
      if ((sub === 'clip' || sub === 'music') && method === 'POST') {
        await svc.recording(id)
        const tmp = path.join(ctx.library.folder(id), `.edit-upload.${randomBytes(5).toString('hex')}`)
        await receiveFile(req, tmp, UPLOAD_LIMIT)
        const name = (url.searchParams.get('name') ?? '').slice(0, 200)
        const media = await svc.importMedia(id, { uploaded: tmp }, sub, name)
        if (sub === 'music') {
          const state = await svc.state(id)
          await svc.apply(id, { op: 'set', music: { file: media.file, name: media.name || undefined, volume: state.music?.volume ?? 0.25, duck: state.music?.duck ?? true } })
        }
        sendJson(res, 201, media)
        return true
      }
      if (sub === 'thumbnail' && method === 'POST') {
        const type = req.headers['content-type'] ?? ''
        if (type.startsWith('image/')) sendJson(res, 200, await svc.customThumbnail(id, await readBuffer(req, IMAGE_LIMIT)))
        else sendJson(res, 200, await svc.thumbnail(id, ThumbSchema.parse(await readJsonBody(req))))
        return true
      }
      if (sub === 'gif' && method === 'POST') { sendJson(res, 200, await svc.gif(id, GifSchema.parse(await readJsonBody(req)))); return true }
      if (sub === 'peaks' && method === 'GET') { sendJson(res, 200, { peaks: await svc.peaks(id) }); return true }
      if (sub === 'filmstrip' && method === 'POST') { sendJson(res, 200, await svc.filmstrip(id)); return true }
      if (sub === 'export' && method === 'POST') {
        const { job } = await svc.startExport(id, ExportSchema.parse(await readJsonBody(req)))
        sendJson(res, 202, job)
        return true
      }
      if (sub === 'duplicate' && method === 'POST') { sendJson(res, 201, await svc.duplicate(id)); return true }
      if (sub === 'send' && method === 'POST') {
        const { to } = SendSchema.parse(await readJsonBody(req))
        const format = to === 'formwav' ? 'wav' : 'mp4'
        let file = await svc.latestExport(id, format)
        if (!file) {
          const { done } = await svc.startExport(id, { format })
          const job = await done
          if (job.state !== 'done' || !job.file) throw new RenderError(job.error ?? 'the export failed')
          file = job.file
        }
        sendJson(res, 200, { file, ...(await sendTo(to, path.join(ctx.library.folder(id), file))) })
        return true
      }
      return false
    } catch (error) {
      sendJson(res, status(error), { error: message(error) })
      return true
    }
  }
}

/** A poster for every recording saved (P-09): the auto thumbnail, made in the background when FFmpeg is here. */
function posters(ctx: FeatureContext): void {
  const svc = serviceFor(ctx.library)
  ctx.events.on('saved', (rec) => {
    if (process.env.FORMREC_EDIT_POSTERS === '0') return
    void (async () => {
      const folder = ctx.library.folder(rec.id)
      const { stat } = await import('node:fs/promises')
      if (await stat(path.join(folder, 'edit-thumb.png')).then(() => true, () => false)) return
      if (!(await ffmpegInfo()).found || rec.durationMs < 200) return
      await svc.thumbnail(rec.id, { kind: 'auto' })
    })().catch(() => undefined)
  })
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

async function reply(work: () => Promise<unknown>) {
  try {
    return text(await work())
  } catch (error) {
    return { ...text(message(error)), isError: true }
  }
}

const idInput = { id: z.string().describe('recording id from formrec_list') }
const summary = (info: Awaited<ReturnType<EditService['info']>>) => ({
  id: info.id, title: info.title, durationMs: info.durationMs, editedMs: info.editedMs, original: info.original, current: info.current,
  segments: info.state.segments, noise: info.state.noise, captions: info.state.captions, background: info.state.background.kind,
  music: info.state.music ? { volume: info.state.music.volume, duck: info.state.music.duck } : null,
  versions: info.versions.slice(-10), outputs: info.outputs, hasTranscript: info.transcript !== null,
})

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  const svc = serviceFor(deps.library)
  const edits = 'Non-destructive: the recorded files are never changed and every edit is a new version that formrec_edit_revert can go back from.'
  server.registerTool('formrec_edit_get', {
    title: 'Get a recording\'s edit',
    description: 'The edit of one recording: kept spans (segments, ms), edited length, versions, exports already made, and whether it has a transcript. Times you pass to trim and cut are on the edited timeline shown here.',
    inputSchema: idInput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => summary(await svc.info(input.id))))
  server.registerTool('formrec_edit_trim', {
    title: 'Trim a recording',
    description: `Keep only startMs to endMs of the edited timeline (cuts the start and the end). ${edits}`,
    inputSchema: { ...idInput, startMs: z.number().min(0), endMs: z.number().min(0) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => { await svc.apply(input.id, { op: 'trim', startMs: input.startMs, endMs: input.endMs }); return summary(await svc.info(input.id)) }))
  server.registerTool('formrec_edit_cut', {
    title: 'Cut a range out of a recording',
    description: `Delete startMs to endMs of the edited timeline; what follows moves up. ${edits}`,
    inputSchema: { ...idInput, startMs: z.number().min(0), endMs: z.number().min(0) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => { await svc.apply(input.id, { op: 'delete', startMs: input.startMs, endMs: input.endMs }); return summary(await svc.info(input.id)) }))
  server.registerTool('formrec_edit_remove_fillers', {
    title: 'Remove filler words',
    description: `Cut filler words (um, uh, er...) found in the recording's transcript, and with repeats a word said twice in a row. Needs a transcript (transcripts.json); says so when there is none. dryRun lists them without cutting. ${edits}`,
    inputSchema: { ...idInput, repeats: z.boolean().optional(), dryRun: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const found = await svc.fillers(input.id, input.repeats ?? false)
    if (input.dryRun || found.length === 0) return { removed: 0, suggestions: found }
    await svc.apply(input.id, { op: 'cut-source', ranges: found, label: `Removed ${found.length} filler words` })
    return { removed: found.length, ...summary(await svc.info(input.id)) }
  }))
  server.registerTool('formrec_edit_remove_silences', {
    title: 'Remove long pauses',
    description: `Find pauses longer than minMs (default 1200) quieter than noiseDb (default -35) with FFmpeg silencedetect, and cut them leaving a quarter second either side. Needs FFmpeg. dryRun lists them without cutting. ${edits}`,
    inputSchema: { ...idInput, minMs: z.number().min(300).max(60_000).optional(), noiseDb: z.number().min(-80).max(-10).optional(), dryRun: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const found = await svc.silences(input.id, { minMs: input.minMs, noiseDb: input.noiseDb })
    if (input.dryRun || found.length === 0) return { removed: 0, suggestions: found }
    await svc.apply(input.id, { op: 'cut-source', ranges: found, label: `Removed ${found.length} pauses` })
    return { removed: found.length, ...summary(await svc.info(input.id)) }
  }))
  server.registerTool('formrec_edit_export', {
    title: 'Export the edited recording',
    description: 'Render the current version with FFmpeg into a new file in the recording\'s folder (edit-v<version>-<height>p[-<layout>].mp4, .webm, .gif, or audio .m4a/.wav): the studio screen and camera bubble composed as effects lays it out (or layout screen, camera, side), cuts and clips, footage trimmed with Live Rewind left out, the annotate track (drawings, text, blur, zoom, confetti) drawn in, frame, music, noise reduction and, with captions, burnt-in captions. Waits until done and reports progress. Returns the file and its player URL. Writes only a new file; the recording is unchanged.',
    inputSchema: { ...idInput, format: z.enum(['mp4', 'webm', 'gif', 'm4a', 'wav']).optional(), height: z.union([z.literal(360), z.literal(480), z.literal(720), z.literal(1080)]).optional(), captions: z.boolean().optional(), layout: z.enum(['bubble', 'screen', 'camera', 'side']).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input, extra) => reply(async () => {
    const token = extra?._meta?.progressToken
    const { done } = await svc.startExport(input.id, { format: input.format, height: input.height, captions: input.captions, layout: input.layout }, (job: Job) => {
      if (token !== undefined) void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: job.percent, total: 100 } }).catch(() => undefined)
    })
    const job = await done
    if (job.state !== 'done') throw new RenderError(job.error ?? 'the export failed')
    const base = await deps.playerBase()
    return { file: job.file, path: path.join(deps.library.folder(input.id), job.file!), notes: job.notes, player: base ? `${base}#/edit/${input.id}` : undefined }
  }))
  server.registerTool('formrec_edit_duplicate', {
    title: 'Duplicate a recording',
    description: 'Make a new recording titled "Copy of" and the original title, with its own id, holding the media, transcript and edit; comments and views are not copied. The original is unchanged.',
    inputSchema: idInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => { const copy = await svc.duplicate(input.id); return { id: copy.id, title: copy.title } }))
  server.registerTool('formrec_edit_revert', {
    title: 'Revert an edit',
    description: 'Go back to an earlier version (version from formrec_edit_get), or with no version to the recording as recorded. This is itself saved as a new version, so the edit you leave stays in the history.',
    inputSchema: { ...idInput, version: z.number().int().min(0).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => { await svc.revert(input.id, input.version); return summary(await svc.info(input.id)) }))
}

export const feature: Feature = {
  id: FEATURE_ID,
  files: EDIT_FILES,
  routes,
  async start(ctx) { posters(ctx) },
  mcp,
}

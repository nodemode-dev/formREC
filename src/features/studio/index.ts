/**
 * The studio feature: what the 0.4.0 studio adds beside the core session routes (src/server/studio-routes.ts).
 *
 *   GET    /api/studio/state                  what the open studio is doing (the client reports it on every change)
 *   PUT    /api/studio/state                  { state, layout, target, quality, sessionId?, elapsedMs, ... }
 *   GET    /api/studio/unsaved                takes that never became recordings (as GET /api/sessions?unsaved=1)
 *   GET    /api/studio/takes/:id              the take's studio.json (layout, target, quality, trims, camera ranges)
 *   PUT    /api/studio/takes/:id              { layout, target, quality, systemAudio, region?, canvas?, composedCamera }
 *   POST   /api/studio/takes/:id/trims        { lengthMs }  Live Rewind: drop the last lengthMs (kept, skipped in playback)
 *   DELETE /api/studio/takes/:id/trims        restore every trimmed range
 *   GET    /api/studio/takes/:id/preview      the take's lead track as written so far (Live Rewind's look back; ?token=)
 *   POST   /api/studio/takes/:id/camera       { on }  the camera turned on or off now, on the take's timeline
 *   POST   /api/studio/takes/:id/master       ?seq=n, body = WAV bytes: the Voice master, in order like a track's chunks (src/studio/master.ts)
 *   POST   /api/studio/takes/:id/master/end   { durationMs }  the master is complete: its sizes are written
 *   GET    /api/studio/screenshots            the screenshots, newest first
 *   POST   /api/studio/screenshots?title=&source=   body = PNG bytes -> the screenshot
 *   GET    /api/studio/screenshots/:id        one screenshot's details
 *   GET    /api/studio/screenshots/:id/image  the PNG (?token= for <img>)
 *   PATCH  /api/studio/screenshots/:id        { title }
 *   DELETE /api/studio/screenshots/:id
 *
 *   GET    /api/studio/devices                the microphone and camera names the studio last found (labels only)
 *   PUT    /api/studio/devices                { mics, cameras, cameraInUse, permission, text, requestId? }  the studio's report
 *   POST   /api/studio/devices/refresh        { askPermission? }  ask the open studio to rebuild its lists
 *   GET    /api/studio/devices/request        the refresh request still waiting (the studio polls it), or {}
 *
 * The master is served with the recording as master-host-mic.wav (`files`).
 *
 * MCP: formrec_studio_state, formrec_studio_refresh_devices, formrec_unsaved_takes, formrec_recover_take, formrec_discard_take.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Feature, FeatureContext } from '../types.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import { sendJson } from '../../server/http.js'
import { readJsonBody, sendFile } from '../../server/files.js'
import { SessionError, Sessions, takeTime } from '../../store/sessions.js'
import { BadId, type Library } from '../../store/library.js'
import { addTrim, MetaInputSchema, mergeRanges, StudioMetaSchema, LAYOUTS, QUALITIES, TARGETS, type StudioMeta } from '../../studio/meta.js'
import { NewShotSchema, Screenshots, SHOT_LIMIT, ShotError } from '../../studio/screenshots.js'
import { recoverSession } from '../../studio/recover.js'
import { Masters } from '../../studio/master.js'
import { EndTrackSchema } from '../../model/session.js'
import { seqOf } from '../../server/studio-routes.js'
import { DevicesReportSchema, pendingRequest, readReport, RefreshInputSchema, requestRefresh, writeReport, writeRequest } from '../../studio/devices.js'

const ID = 'studio'

export const LiveStateSchema = z.object({
  state: z.enum(['idle', 'ready', 'countdown', 'recording', 'paused', 'rewind', 'stopped', 'saved']),
  layout: z.enum(LAYOUTS),
  target: z.enum(TARGETS),
  quality: z.enum(QUALITIES),
  sessionId: z.string().max(100).optional(),
  elapsedMs: z.number().min(0).max(48 * 3_600_000).default(0),
  limitMs: z.number().min(0).max(48 * 3_600_000).optional(),
  camera: z.boolean().default(false),
  mic: z.boolean().default(false),
  systemAudio: z.boolean().default(false),
  updatedAt: z.string().optional(),
})
export type LiveState = z.infer<typeof LiveStateSchema>

const TrimSchema = z.object({ lengthMs: z.number().gt(0).max(24 * 3_600_000) })
const CameraSchema = z.object({ on: z.boolean() })
const RenameSchema = z.object({ title: z.string().min(1).max(200) })

class Lock {
  private tail = new Map<string, Promise<unknown>>()
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.tail.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.tail.set(key, run.catch(() => undefined))
    return run
  }
}
const lock = new Lock()

export async function readMeta(library: Library, id: string): Promise<StudioMeta | undefined> {
  return readSidecar(library, id, ID, StudioMetaSchema)
}

/** Change a take's studio.json, one change at a time per take. */
export function changeMeta(library: Library, id: string, change: (m: StudioMeta | undefined) => StudioMeta): Promise<StudioMeta> {
  return lock.run(id, async () => writeSidecar(library, id, ID, StudioMetaSchema, change(await readMeta(library, id))))
}

const DEFAULT_META: StudioMeta = { formrec: 1, layout: 'screen-camera', target: 'monitor', quality: '1080p', systemAudio: false, composedCamera: false, trims: [], cameraOff: [] }

/** Where "now" falls on a take's timeline; the take must be recording or paused. */
async function nowOnTake(sessions: Sessions, id: string): Promise<number> {
  const s = await sessions.get(id)
  if (!s.take || (s.state !== 'recording' && s.state !== 'paused')) throw new SessionError(409, `the take is ${s.state}, not recording`)
  return takeTime(s.take, sessions.now())
}

export async function recordTrim(sessions: Sessions, id: string, lengthMs: number): Promise<StudioMeta> {
  const at = await nowOnTake(sessions, id)
  return changeMeta(sessions.library, id, (m) => ({ ...(m ?? DEFAULT_META), trims: addTrim(m?.trims ?? [], at, lengthMs) }))
}

export async function recordCamera(sessions: Sessions, id: string, on: boolean): Promise<StudioMeta> {
  const at = await nowOnTake(sessions, id)
  return changeMeta(sessions.library, id, (m) => {
    const meta = m ?? DEFAULT_META
    if (!on) return meta.cameraOffSince !== undefined ? meta : { ...meta, cameraOffSince: at }
    if (meta.cameraOffSince === undefined) return meta
    const { cameraOffSince, ...rest } = meta
    return { ...rest, cameraOff: mergeRanges([...meta.cameraOff, { atMs: cameraOffSince, lengthMs: Math.max(0, at - cameraOffSince) }]) }
  })
}

function statusOf(error: unknown): number {
  if (error instanceof SessionError || error instanceof ShotError) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  if (error instanceof BadId) return 404
  return 500
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new ShotError(413, `a screenshot may be at most ${limit} bytes`)
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

function routes(ctx: FeatureContext) {
  const sessions = new Sessions(ctx.library)
  const shots = new Screenshots(ctx.dataDir)
  const masters = new Masters(sessions)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== ID) return false
    const [, , what, id, sub] = parts
    const method = req.method ?? 'GET'
    try {
      if (what === 'state' && !id) {
        if (method === 'GET') {
          sendJson(res, 200, (await readFeatureJson(ctx.dataDir, ID, 'state', LiveStateSchema)) ?? { state: 'idle' })
          return true
        }
        if (method === 'PUT') {
          const input = LiveStateSchema.parse(await readJsonBody(req, 16 * 1024))
          sendJson(res, 200, await writeFeatureJson(ctx.dataDir, ID, 'state', LiveStateSchema, { ...input, updatedAt: ctx.now().toISOString() }))
          return true
        }
      }
      if (what === 'devices') {
        if (!id && method === 'GET') {
          sendJson(res, 200, (await readReport(ctx.dataDir)) ?? {})
          return true
        }
        if (!id && method === 'PUT') {
          const input = DevicesReportSchema.parse(await readJsonBody(req, 32 * 1024))
          sendJson(res, 200, await writeReport(ctx.dataDir, input, ctx.now()))
          return true
        }
        if (id === 'request' && !sub && method === 'GET') {
          sendJson(res, 200, (await pendingRequest(ctx.dataDir, ctx.now())) ?? {})
          return true
        }
        if (id === 'refresh' && !sub && method === 'POST') {
          const { askPermission } = RefreshInputSchema.parse(await readJsonBody(req, 4096))
          sendJson(res, 200, await writeRequest(ctx.dataDir, askPermission, ctx.now()))
          return true
        }
      }
      if (what === 'unsaved' && !id && method === 'GET') {
        sendJson(res, 200, { takes: await sessions.list() })
        return true
      }
      if (what === 'takes' && id) {
        if (!sub && method === 'GET') {
          ctx.library.folder(id)
          sendJson(res, 200, (await readMeta(ctx.library, id)) ?? null)
          return true
        }
        if (!sub && method === 'PUT') {
          await sessions.get(id)
          const input = MetaInputSchema.parse(await readJsonBody(req, 16 * 1024))
          sendJson(res, 200, await changeMeta(ctx.library, id, (m) => ({ ...(m ?? DEFAULT_META), ...input })))
          return true
        }
        if (sub === 'trims' && method === 'POST') {
          const { lengthMs } = TrimSchema.parse(await readJsonBody(req, 4096))
          sendJson(res, 200, await recordTrim(sessions, id, lengthMs))
          return true
        }
        if (sub === 'trims' && method === 'DELETE') {
          sendJson(res, 200, await changeMeta(ctx.library, id, (m) => ({ ...(m ?? DEFAULT_META), trims: [] })))
          return true
        }
        if (sub === 'preview' && method === 'GET') {
          // Live Rewind's look back: the take's lead track as written so far. The file is chosen here, never by the request.
          const s = await sessions.get(id)
          const lead = s.tracks.find((t) => t.host && t.kind === 'screen' && t.bytes > 0) ?? s.tracks.find((t) => t.host && t.kind === 'camera' && t.bytes > 0)
          if (!lead) throw new SessionError(404, 'nothing recorded to preview yet')
          await sendFile(req, res, ctx.library.trackFile(id, lead.id, lead.format), lead.format === 'mp4' ? 'video/mp4' : 'video/webm')
          return true
        }
        if (sub === 'master' && method === 'POST' && !parts[5]) {
          sendJson(res, 200, await masters.append(id, seqOf(url), req))
          return true
        }
        if (sub === 'master' && parts[5] === 'end' && method === 'POST') {
          const { durationMs } = EndTrackSchema.parse(await readJsonBody(req, 4096))
          sendJson(res, 200, await masters.end(id, durationMs))
          return true
        }
        if (sub === 'camera' && method === 'POST') {
          const { on } = CameraSchema.parse(await readJsonBody(req, 4096))
          sendJson(res, 200, await recordCamera(sessions, id, on))
          return true
        }
      }
      if (what === 'screenshots') {
        if (!id && method === 'GET') {
          sendJson(res, 200, { screenshots: await shots.list() })
          return true
        }
        if (!id && method === 'POST') {
          const details = NewShotSchema.parse({ title: url.searchParams.get('title') || undefined, source: url.searchParams.get('source') || undefined })
          sendJson(res, 201, await shots.add(details, await readBody(req, SHOT_LIMIT)))
          return true
        }
        if (id && !sub && method === 'GET') {
          sendJson(res, 200, await shots.get(id))
          return true
        }
        if (id && sub === 'image' && method === 'GET') {
          const data = await shots.image(id)
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
          res.end(data)
          return true
        }
        if (id && !sub && method === 'PATCH') {
          const { title } = RenameSchema.parse(await readJsonBody(req, 4096))
          sendJson(res, 200, await shots.rename(id, title))
          return true
        }
        if (id && !sub && method === 'DELETE') {
          sendJson(res, 200, { removed: await shots.remove(id) })
          return true
        }
      }
      return false
    } catch (error) {
      // A chunk route's refusal carries what the uploader needs (the chunk expected, or that it is final).
      sendJson(res, statusOf(error), { error: (error as Error).message, ...(error instanceof SessionError ? error.extra : {}) })
      return true
    }
  }
}

type Reply = { content: { type: 'text'; text: string }[]; isError?: boolean }
async function reply(work: () => Promise<unknown>): Promise<Reply> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await work(), null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

export const feature: Feature = {
  id: ID,
  routes,
  files: /^master-host-mic\.wav$/,
  mcp(server, deps) {
    const sessions = new Sessions(deps.library)
    server.registerTool(
      'formrec_studio_state',
      {
        title: 'Studio state',
        description: 'What the FormREC studio is doing now: idle, ready, countdown, recording, paused, rewind, stopped or saved; the layout (screen-camera, screen, camera, audio, meeting, presentation, canvas), capture target, quality, the open take id and its elapsed time. Read it before telling a person to record, or to check a take is running.',
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      () => reply(async () => {
        const live = (await readFeatureJson(deps.dataDir, ID, 'state', LiveStateSchema)) ?? { state: 'idle' }
        const devices = await readReport(deps.dataDir).catch(() => undefined)
        return { ...live, unsaved: (await sessions.list()).length, ...(devices ? { devices } : {}) }
      }),
    )
    server.registerTool(
      'formrec_studio_refresh_devices',
      {
        title: 'Refresh the studio devices',
        description: 'Rebuild the open studio\'s microphone and camera lists (after a device is plugged in, or when they show generic names such as "Microphone 1") and return what it found: the names, which one is chosen, and whether the browser still needs permission. The studio must be open on this computer. askPermission: true lets the studio briefly ask the person for microphone (and camera, when the layout uses it) permission so real names appear; nothing is recorded and the devices are released at once. Without it, a list that needs permission is reported as permission: needed.',
        inputSchema: { askPermission: z.boolean().optional().describe('briefly ask the person for permission when the names are hidden (default false)') },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (input, extra) => reply(() => requestRefresh(deps.dataDir, { askPermission: input.askPermission }, { signal: extra?.signal })),
    )
    server.registerTool(
      'formrec_unsaved_takes',
      {
        title: 'Unsaved takes',
        description: 'Studio takes that never became recordings (the app or tab closed before Save, a crash, a lost upload). Each has an id, title, tracks with their bytes, an estimated length, and live: true when it may still be recording. Nothing is deleted on its own; recover one with formrec_recover_take or discard it with formrec_discard_take.',
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      () => reply(async () => ({ takes: await sessions.list() })),
    )
    server.registerTool(
      'formrec_recover_take',
      {
        title: 'Recover an unsaved take',
        description: 'Save an unsaved take as a recording: it is closed at its last write, every track that holds bytes is kept (unfinished ones marked incomplete), and the recording appears in the library. Refused while the take is still live in the studio.',
        inputSchema: {
          id: z.string().describe('the take id from formrec_unsaved_takes'),
          title: z.string().min(1).max(200).optional().describe('a title for the recording (default: the take title)'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      (input) => reply(async () => {
        const rec = await recoverSession(sessions, input.id, { title: input.title })
        const base = await deps.playerBase()
        return { id: rec.id, title: rec.title, durationMs: rec.durationMs, tracks: rec.tracks?.length ?? 0, ...(base ? { link: `${base}#/f/${rec.id}` } : {}) }
      }),
    )
    server.registerTool(
      'formrec_discard_take',
      {
        title: 'Discard an unsaved take',
        description: 'Permanently delete an unsaved take and all its tracks. This cannot be undone: confirm with the person first. Saved recordings are never touched by this tool.',
        inputSchema: { id: z.string().describe('the take id from formrec_unsaved_takes') },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      (input) => reply(async () => {
        const take = (await sessions.list()).find((t) => t.id === input.id)
        if (!take) throw new Error(`no unsaved take ${input.id}`)
        if (take.live) throw new Error('this take may still be recording in the studio; stop it there first')
        await sessions.discard(input.id)
        return { discarded: input.id }
      }),
    )
  },
}

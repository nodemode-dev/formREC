/**
 * The documents feature: a recording as a document. One-file packages (.frec) to export and import, File > Open for a
 * package or a video, Open Recent, Reveal in the file manager, rename, playable exports (MP4, WebM, M4A, WAV;
 * rendered by edit's exporter with the dialog's layout and captions), the poster (edit's auto thumbnail), and the
 * formrec:// deep links.
 *
 * Routes (behind the run's token, like every /api route):
 *   GET    /api/documents/info                 { ffmpeg, extension, mime, schemes }
 *   GET    /api/documents/package/:id          the recording as a .frec download
 *   POST   /api/documents/import?name=<file>   body = a .frec or a video (videos through the library importer) { recording, kind }
 *   POST   /api/documents/open                 { path } a .frec or video on this computer (File > Open, the file association)
 *   GET    /api/documents/recent               the recent list, newest first
 *   POST   /api/documents/recent               { id } mark a recording opened
 *   DELETE /api/documents/recent[?id=]         clear the list, or drop one
 *   POST   /api/documents/reveal/:id           show the recording's folder in Finder, Explorer or Files (loopback peers only)
 *   PATCH  /api/documents/recordings/:id       { title } rename through the one rename (src/mcp/tools.ts); the id stays
 *   GET    /api/documents/deeplink?url=        a formrec:// link parsed (deeplink.ts)
 *   POST   /api/documents/export/:id           { format, layout, captions } start an export job
 *   GET    /api/documents/jobs/:job            the job: state, progress, file
 *   GET    /api/documents/exports/:id          the exports a recording has
 *   GET    /api/documents/guide/:id            what a picture guide would hold { steps, hidden, built, canBuild, pdf, ffmpeg, formmd, confluence }
 *   GET    /api/documents/guide/:id?format=    the guide as a download (html, markdown = a zip with images/, pdf)
 *   POST   /api/documents/guide/:id            { format: html|markdown|pdf|formmd|confluence, rebuild } make it, or publish it (guide.ts)
 *   POST   /api/documents/poster/:id           the poster (edit-thumb.png), made by edit now when there is none
 */
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Feature, FeatureContext, FeatureRoutes } from '../types.js'
import { readJsonBody, receiveFile, sendFile, UploadTooLarge } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { slugify, type Library } from '../../store/library.js'
import { RenameError, renameRecording } from '../../mcp/tools.js'
import { LibraryError } from '../library/store.js'
import { parseDeepLink } from './deeplink.js'
import { FILES, hasFfmpeg, makePoster, POSTER } from './media.js'
import { noteOpened, openAny } from './open.js'
import { exportPackage, PackageError, stagingDir } from './package.js'
import {
  checkOpenPath, clearRecent, ExportSchema, exportsOf, job, OPEN_LIMIT,
  recentList, RenameSchema, reveal, startExport, stopJobs, touchRecent,
} from './service.js'
import { registerTools } from './tools.js'
import { DOWNLOAD_EXT, DOWNLOAD_TYPE, GuideError, guideState, guideTools, type GuideFormat } from './guide.js'
import { GuideRequestSchema, runGuide } from './guide-run.js'
import { readConnections, service } from '../integrations/connections.js'
import { OutgoingError } from '../integrations/outgoing.js'
import { logActivity } from '../workspace/activity.js'

const ID = /^[a-z0-9][a-z0-9-]{0,80}$/
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof LibraryError || error instanceof RenameError) {
    sendJson(res, error.status, { error: error.message })
    return
  }
  if (error instanceof GuideError) {
    sendJson(res, error.status, { error: error.message })
    return
  }
  if (error instanceof OutgoingError) {
    sendJson(res, 502, { error: error.message })
    return
  }
  const status = error instanceof UploadTooLarge ? 413 : error instanceof PackageError || error instanceof z.ZodError ? 400 : 500
  sendJson(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message })
}

async function known(library: Library, id: string | undefined): Promise<boolean> {
  if (!id || !ID.test(id)) return false
  return (await library.get(id).catch(() => undefined)) !== undefined
}

function routes(ctx: FeatureContext): FeatureRoutes {
  const { library } = ctx
  // Documents' events go in the workspace's one activity log (never failing the route).
  const log = (action: string, target: string, detail?: string): Promise<unknown> => logActivity(ctx.dataDir, { actor: 'owner', action, target, detail }, ctx.now())
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL) => {
    if (parts[1] !== 'documents') return false
    const [, , what, arg] = parts
    const method = req.method ?? 'GET'
    const answer = async (work: () => Promise<void>): Promise<true> => {
      try { await work() } catch (error) { if (!res.headersSent) fail(res, error); else res.destroy() }
      return true
    }
    if (parts.length > 4) return answer(async () => sendJson(res, 404, { error: 'no such route' }))
    if (what === 'info' && !arg && method === 'GET') {
      return answer(async () => sendJson(res, 200, { ffmpeg: await hasFfmpeg(), extension: '.frec', mime: 'application/x-formrec', scheme: 'formrec' }))
    }
    if (what === 'package' && arg && method === 'GET') {
      return answer(async () => {
        if (!(await known(library, arg))) return sendJson(res, 404, { error: `no recording ${arg}` })
        const dir = await stagingDir(library.dataDir, 'export')
        try {
          const rec = await library.get(arg)
          const out = path.join(dir, 'package.frec')
          await exportPackage(library, arg, out, ctx.now())
          await log('exported', arg, '.frec package')
          res.setHeader('Content-Disposition', `attachment; filename="${slugify(rec?.title ?? arg)}.frec"`)
          await sendFile(req, res, out, 'application/x-formrec')
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    }
    if (what === 'import' && !arg && method === 'POST') {
      return answer(async () => {
        const dir = await stagingDir(library.dataDir, 'upload')
        try {
          const file = path.join(dir, 'upload.bin')
          await receiveFile(req, file, OPEN_LIMIT)
          const name = (url.searchParams.get('name') ?? 'Imported video').slice(0, 300)
          const done = await openAny(ctx, file, name, true)
          await noteOpened(ctx, done.recording.id, name)
          sendJson(res, 201, done)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    }
    if (what === 'open' && !arg && method === 'POST') {
      return answer(async () => {
        const body = z.object({ path: z.string().min(1).max(4096) }).parse(await readJsonBody(req).catch(() => ({})))
        const real = await checkOpenPath(body.path, library.dataDir)
        const done = await openAny(ctx, real, path.basename(real), false)
        await noteOpened(ctx, done.recording.id, path.basename(real), real)
        sendJson(res, 201, done)
      })
    }
    if (what === 'recent' && !arg) {
      if (method === 'GET') return answer(async () => sendJson(res, 200, { items: await recentList(library) }))
      if (method === 'POST') {
        return answer(async () => {
          const body = z.object({ id: z.string().regex(ID) }).parse(await readJsonBody(req).catch(() => ({})))
          if (!(await known(library, body.id))) return sendJson(res, 404, { error: `no recording ${body.id}` })
          await touchRecent(library.dataDir, body.id, ctx.now())
          sendJson(res, 200, { items: await recentList(library) })
        })
      }
      if (method === 'DELETE') {
        return answer(async () => {
          const id = url.searchParams.get('id') ?? undefined
          if (id !== undefined && !ID.test(id)) return sendJson(res, 400, { error: 'not a recording id' })
          await clearRecent(library.dataDir, id)
          sendJson(res, 200, { items: await recentList(library) })
        })
      }
    }
    if (what === 'reveal' && arg && method === 'POST') {
      return answer(async () => {
        // The main server only listens on loopback; this says so again, since this route starts a program.
        if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return sendJson(res, 403, { error: 'reveal answers this computer only' })
        if (!(await known(library, arg))) return sendJson(res, 404, { error: `no recording ${arg}` })
        sendJson(res, 200, { folder: library.folder(arg), ...reveal(library.folder(arg)) })
      })
    }
    if (what === 'recordings' && arg && method === 'PATCH') {
      return answer(async () => {
        if (!(await known(library, arg))) return sendJson(res, 404, { error: `no recording ${arg}` })
        const body = RenameSchema.parse(await readJsonBody(req).catch(() => ({})))
        const renamed = (await renameRecording(library, arg, { title: body.title })).recording
        await log('renamed', arg, renamed.title)
        sendJson(res, 200, renamed)
      })
    }
    if (what === 'deeplink' && !arg && method === 'GET') {
      return answer(async () => sendJson(res, 200, parseDeepLink(url.searchParams.get('url') ?? '')))
    }
    if (what === 'export' && arg && method === 'POST') {
      return answer(async () => {
        if (!(await known(library, arg))) return sendJson(res, 404, { error: `no recording ${arg}` })
        const options = ExportSchema.parse(await readJsonBody(req).catch(() => ({})))
        const started = await startExport(library, arg, options)
        void started.done.then((j) => (j.state === 'done' ? log('exported', arg, options.format) : undefined), () => undefined)
        sendJson(res, 202, started.job)
      })
    }
    if (what === 'jobs' && arg && method === 'GET') {
      return answer(async () => {
        const found = /^[a-z0-9]{8}$/.test(arg) ? job(arg) : undefined
        sendJson(res, found ? 200 : 404, found ?? { error: `no export job ${arg}` })
      })
    }
    if (what === 'exports' && arg && method === 'GET') {
      return answer(async () => {
        if (!(await known(library, arg))) return sendJson(res, 404, { error: `no recording ${arg}` })
        sendJson(res, 200, { files: await exportsOf(library, arg) })
      })
    }
    if (what === 'guide' && arg) {
      if (method !== 'GET' && method !== 'POST') return answer(async () => sendJson(res, 405, { error: 'GET or POST' }))
      return answer(async () => {
        const rec = ID.test(arg) ? await library.get(arg).catch(() => undefined) : undefined
        if (!rec) return sendJson(res, 404, { error: `no recording ${arg}` })
        const asked = url.searchParams.get('format')
        if (method === 'GET' && !asked) {
          const connections = await readConnections(ctx.dataDir)
          return sendJson(res, 200, { ...(await guideState(library, rec)), ...(await guideTools()), formmd: Boolean(service(connections, 'formmd')), confluence: Boolean(service(connections, 'confluence')) })
        }
        if (method === 'GET') {
          const format = z.enum(['html', 'markdown', 'pdf']).parse(asked) satisfies GuideFormat
          const made = await runGuide(library, arg, { format, rebuild: false }, ctx.now())
          if (made.kind !== 'file') return sendJson(res, 500, { error: 'not a file' })
          await log('exported', arg, `guide ${format}`)
          res.setHeader('Content-Disposition', `attachment; filename="${slugify(rec.title)}-guide.${DOWNLOAD_EXT[format]}"`)
          return sendFile(req, res, made.file, DOWNLOAD_TYPE[format])
        }
        const request = GuideRequestSchema.parse(await readJsonBody(req).catch(() => ({})))
        const made = await runGuide(library, arg, request, ctx.now())
        await log('exported', arg, `guide ${request.format}`)
        sendJson(res, 200, made)
      })
    }
    if (what === 'poster' && arg && method === 'POST') {
      return answer(async () => {
        const rec = ID.test(arg) ? await library.get(arg).catch(() => undefined) : undefined
        if (!rec) return sendJson(res, 404, { error: `no recording ${arg}` })
        sendJson(res, 200, { made: await makePoster(library, rec), file: POSTER })
      })
    }
    return answer(async () => sendJson(res, 404, { error: 'no such route' }))
  }
}

export const feature: Feature = {
  id: 'documents',
  files: FILES,
  routes,
  // No poster run on save: edit's auto thumbnail (edit-thumb.png) is the one poster, made by edit when a recording is
  // saved; the package carries it and POST /api/documents/poster/:id asks edit for it.
  async stop() {
    stopJobs()
  },
  mcp(server, deps) {
    registerTools(server, deps)
  },
}

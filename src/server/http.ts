/**
 * The loopback server: the web client (recorder, library, player) and its API.
 * Routes (every /api route needs the run's token as a bearer header, or as
 * ?token= for media the <video> element fetches itself):
 *   GET  /                          the client
 *   GET  /api/frooms                list
 *   GET  /api/frooms/:id            one froom
 *   GET  /api/frooms/:id/:file      video.webm, captions.vtt, chapters.vtt
 *   POST /api/recordings            body = webm from the recorder; returns { id }
 *   PUT  /api/recordings/:id        body = PersonRecording JSON; saves the froom
 *   DELETE /api/frooms/:id
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { access } from 'node:fs/promises'
import { headCommit } from '../anchors/git.js'
import { resolveAnchors, type CodebaseContext } from '../anchors/resolve.js'
import { PersonRecordingSchema, markSpans, stepIdFor } from '../model/person.js'
import { newId, type Library } from '../store/library.js'
import { readJsonBody, receiveFile, sendFile, TYPES } from './files.js'
import { tokenMatches } from './token.js'

export const UPLOAD_LIMIT = 4 * 1024 * 1024 * 1024
const MEDIA = new Set(['video.webm', 'captions.vtt', 'chapters.vtt'])
const CLIENT_FILE = /^[a-z0-9-]+\.(html|js|css)$/

export interface ServerOptions {
  library: Library
  token: string
  codebase?: { root: string; repoUrl?: string }
  webDir?: string
  now?: () => Date
}

export function defaultWebDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web')
}

export function createServer(opts: ServerOptions): http.Server {
  const webDir = opts.webDir ?? defaultWebDir()
  return http.createServer((req, res) => {
    handle(req, res, opts, webDir).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: (error as Error).message })
      else res.destroy()
    })
  })
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: ServerOptions, webDir: string): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (!hostAllowed(req.headers.host)) return sendJson(res, 421, { error: 'froom answers on loopback names only' })
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts[0] !== 'api') return serveClient(req, res, webDir, parts)
  if (!authorized(req, url, opts.token)) return sendJson(res, 401, { error: 'missing or wrong token' })
  const [, kind, id, file] = parts
  const method = req.method ?? 'GET'
  if (kind === 'frooms' && !id && method === 'GET') return sendJson(res, 200, await opts.library.list())
  if (kind === 'frooms' && id && !file && method === 'GET') return getFroom(res, opts, id)
  if (kind === 'frooms' && id && !file && method === 'DELETE') return deleteFroom(res, opts, id)
  if (kind === 'frooms' && id && file && method === 'GET' && MEDIA.has(file)) return media(req, res, opts, id, file)
  if (kind === 'recordings' && !id && method === 'POST') return startRecording(req, res, opts, url)
  if (kind === 'recordings' && id && method === 'PUT') return finishRecording(req, res, opts, id)
  return sendJson(res, 404, { error: 'no such route' })
}

/** DNS rebinding guard: only loopback host names reach the server. */
export function hostAllowed(host: string | undefined): boolean {
  if (!host) return false
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

function authorized(req: IncomingMessage, url: URL, token: string): boolean {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
  return tokenMatches(token, bearer ?? url.searchParams.get('token'))
}

async function serveClient(req: IncomingMessage, res: ServerResponse, webDir: string, parts: string[]): Promise<void> {
  const name = parts.length === 0 ? 'index.html' : parts.join('/')
  if (!CLIENT_FILE.test(name) || req.method !== 'GET') return sendJson(res, 404, { error: 'not found' })
  res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; img-src 'self' data:; style-src 'self'; script-src 'self'")
  res.setHeader('Referrer-Policy', 'no-referrer')
  return sendFile(req, res, path.join(webDir, name), TYPES[path.extname(name)] ?? 'application/octet-stream')
}

async function getFroom(res: ServerResponse, opts: ServerOptions, id: string): Promise<void> {
  const froom = await safeGet(opts, id)
  return froom ? sendJson(res, 200, froom) : sendJson(res, 404, { error: `no froom ${id}` })
}

async function deleteFroom(res: ServerResponse, opts: ServerOptions, id: string): Promise<void> {
  if (!(await safeGet(opts, id))) return sendJson(res, 404, { error: `no froom ${id}` })
  await opts.library.remove(id)
  return sendJson(res, 200, { deleted: id })
}

async function safeGet(opts: ServerOptions, id: string) {
  try {
    return await opts.library.get(id)
  } catch {
    return undefined
  }
}

async function media(req: IncomingMessage, res: ServerResponse, opts: ServerOptions, id: string, file: string): Promise<void> {
  if (!(await safeGet(opts, id))) return sendJson(res, 404, { error: `no froom ${id}` })
  const full = opts.library.file(id, file as 'video.webm')
  return sendFile(req, res, full, TYPES[path.extname(file)] ?? 'application/octet-stream')
}

async function startRecording(req: IncomingMessage, res: ServerResponse, opts: ServerOptions, url: URL): Promise<void> {
  const title = (url.searchParams.get('title') ?? 'Recording').slice(0, 200)
  const id = newId(title, opts.now?.() ?? new Date())
  const dir = await opts.library.prepare(id)
  try {
    const bytes = await receiveFile(req, path.join(dir, 'video.webm'), UPLOAD_LIMIT)
    return sendJson(res, 201, { id, bytes })
  } catch (error) {
    await opts.library.remove(id)
    return sendJson(res, 413, { error: (error as Error).message })
  }
}

async function finishRecording(req: IncomingMessage, res: ServerResponse, opts: ServerOptions, id: string): Promise<void> {
  let dir: string
  try {
    dir = opts.library.folder(id)
    await access(path.join(dir, 'video.webm'))
  } catch {
    return sendJson(res, 404, { error: `no recording ${id}` })
  }
  const parsed = PersonRecordingSchema.safeParse(await readJsonBody(req).catch(() => undefined))
  if (!parsed.success) {
    return sendJson(res, 400, { error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) })
  }
  const rec = parsed.data
  const ctx = await codebaseContext(opts)
  const chapters = await Promise.all(
    markSpans(rec).map(async (span) => ({
      stepId: stepIdFor(span),
      title: span.mark.title,
      say: span.mark.say,
      startMs: span.startMs,
      endMs: span.endMs,
      ui: span.mark.ui,
      code: await resolveAnchors(span.mark.code, ctx),
    })),
  )
  const froom = await opts.library.save({
    froom: 1,
    id,
    title: rec.title,
    summary: rec.summary,
    source: 'person',
    createdAt: (opts.now?.() ?? new Date()).toISOString(),
    video: 'video.webm',
    durationMs: rec.durationMs,
    codebase: ctx.root ? { root: ctx.root, commit: ctx.commit, repoUrl: ctx.repoUrl } : undefined,
    chapters,
  })
  return sendJson(res, 200, froom)
}

async function codebaseContext(opts: ServerOptions): Promise<CodebaseContext> {
  if (!opts.codebase) return {}
  const root = path.resolve(opts.codebase.root)
  return { root, commit: await headCommit(root), repoUrl: opts.codebase.repoUrl }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(text)
}

/**
 * The loopback server: the web client (recorder, library, player) and its API.
 * Routes (every /api route needs the run's token as a bearer header, or as
 * ?token= for media the <video> element fetches itself):
 *   GET  /                          the client
 *   GET  /demos/:demo/:file         a demo shipped with the client (fixed ids and file names, no token)
 *   GET  /brand/:file               the app mark and favicon (a fixed list of names, no token)
 *   GET  /api/info                      { version, dataDir, cli } (Settings shows the data folder and how to connect MCP)
 *   GET  /api/notices                   THIRD-PARTY-NOTICES.txt as plain text (Settings, About), 404 when not in the build
 *   GET  /api/recordings                list
 *   GET  /api/recordings/:id            one recording
 *   GET  /api/recordings/:id/:file      video.webm, captions.vtt, chapters.vtt
 *   GET  /api/player/:id[/:file]?key=   one recording's player with its player key, not the run's token (player-link.ts)
 *   POST /api/uploads            body = webm from the recorder; returns { id }
 *   PUT  /api/uploads/:id        body = PersonRecording JSON; saves the recording
 *   DELETE /api/recordings/:id
 *   POST|GET|DELETE /mcp            MCP over Streamable HTTP (own bearer: the MCP token or an agent tab's token, never the run's)
 * Outside agents (`formrec mcp` in another process) send the MCP token instead of the run's token, and it opens only the
 * routes in AGENT_ROUTES; the app asks the person before the changes among them (ASKED_ROUTES). Deny by default: a
 * change made with the run's token also needs the page key, and on PERSON_ROUTES (settings, credentials, who may act,
 * what reaches outside this computer) the window key (window-key.ts); only OPEN_CHANGES need neither.
 * The studio and the guests' admin add theirs through `routes` (studio-routes.ts).
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { access } from 'node:fs/promises'
import { codebaseContext } from '../anchors/codebase.js'
import { resolveAnchors } from '../anchors/resolve.js'
import { PersonRecordingSchema, markSpans, stepIdFor } from '../model/person.js'
import { newId, type Library } from '../store/library.js'
import { readJsonBody, receiveFile, sendFile, TYPES, UploadTooLarge } from './files.js'
import { tokenMatches } from './token.js'
import { PAGE_ONLY, WINDOW_ONLY, type WindowKey } from './window-key.js'
import { refusal, type ConsentGate } from '../mcp/consent.js'
import { version } from '../version.js'
import { readNotices } from '../notices.js'
import { serveVendor } from '../dock/vendor.js'

export const UPLOAD_LIMIT = 4 * 1024 * 1024 * 1024
/** Uploads whose details never arrive are swept after this long. */
export const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000
export const MEDIA = /^(video\.webm|captions\.vtt|chapters\.vtt|track-[a-z0-9][a-z0-9-]{0,40}\.(webm|mp4))$/
/** The client's files: top level, or the features' modules and styles one folder down (fixed folder names). */
const CLIENT_FILE = /^(?:(?:features|styles|dock)\/)?[a-z0-9-]+\.(html|js|css)$/
const VENDOR_WASM = 'rnnoise.wasm'
/** The demos that ship in web/demos (the client's demos.ts lists the same ids). */
export const DEMO_IDS = new Set(['self-tour', 'studio-guest', 'podcast-episode', 'formvis-walkthrough', 'formportal-walkthrough'])
const DEMO_FILE = /^(recording\.json|poster\.png|video\.webm|captions\.vtt|chapters\.vtt|comments\.json|track-[a-z0-9][a-z0-9-]{0,40}\.webm)$/
/** The official in-app mark at the sizes the shell shows, and the favicon (web/brand). Nothing else is served from there. */
export const BRAND_FILES = new Set([
  ...['dark', 'light'].flatMap((tone) => [40, 64, 128, 192].map((size) => `mark-${tone}-${size}.png`)),
  'icon-dark-32.png',
  'icon-light-32.png',
])
/** The command line this server runs from, shown in Settings so an agent can be connected over MCP. */
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cli.js')

/** More routes behind the token; returns false when it does not own the path. */
export type ApiRoutes = (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL) => Promise<boolean>

export interface ServerOptions {
  library: Library
  routes?: ApiRoutes[]
  token: string
  codebase?: { root: string; repoUrl?: string }
  webDir?: string
  now?: () => Date
  /** Per-recording files features add (src/features/index.ts featureFile); checked after the core MEDIA names. */
  mediaFile?: (name: string) => boolean
  /** Tried before the token check; each must answer only its own prefix and check its own credential. */
  gates?: ApiRoutes[]
  /** MCP over Streamable HTTP at /mcp (src/mcp/http.ts); it checks its own bearer token and Origin. */
  mcp?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** THIRD-PARTY-NOTICES.txt for /api/notices; by default the one beside package.json (src/notices.ts). */
  noticesFile?: string
  /** The MCP token (src/mcp/token.ts): accepted in place of the run's token on AGENT_ROUTES only. */
  agentToken?: () => Promise<string>
  /** The window's keys (window-key.ts): with the run's token, every change needs the page key, PERSON_ROUTES the window key. */
  window?: WindowKey
  /** Asks the person before an agent's change on ASKED_ROUTES (the dock's consent); without it those are refused. */
  askAgent?: ConsentGate
}

/**
 * Changes (any method but GET and HEAD) that are the person's own decision: with the run's token they need the window
 * key, which the page sends only from a real gesture (web/src/api.ts), never the page key. Matched against the path as
 * routing reads it (empty segments and a trailing slash dropped, ROUTE_PATH).
 */
export const PERSON_ROUTES: readonly RegExp[] = [
  /^\/api\/[a-z-]+\/settings$/,
  /^\/api\/window\/run$/,
  /^\/api\/(tunnel|guests|relay|agents|sso|terminal|claude-code)(\/.*)?$/,
  /^\/api\/mcp\/(consent|bridge)(\/.*)?$/,
  /^\/api\/workspace\/(profiles|policy|people|invitations|requests|seats|groups|delete|account|transfer)(\/.*)?$/,
  /^\/api\/integrations\/(services|apps|options|webhooks|sdk|formmd)(\/.*)?$/,
  /^\/api\/(mail|zoom|meetings)\/(oauth|accounts|connect)(\/.*)?$/,
  /^\/api\/share\/(auth|viewers|logo)(\/.*)?$/,
  /^\/api\/extension\/(code|browsers)(\/.*)?$/,
  /^\/api\/library\/(import-folder|transfer|export)$/,
]

/** The only changes the run's token makes with no key at all: trading a claim code, and asking the person. */
export const OPEN_CHANGES: ReadonlySet<string> = new Set(['POST /api/window/claim', 'POST /api/mcp/consent/ask'])

/** The AGENT_ROUTES changes the app asks the person about, as the tool that makes them (the window's run asks itself). */
export const ASKED_ROUTES: Readonly<Record<string, { tool: string; title: string }>> = {
  'POST /api/tunnel/start': { tool: 'formrec_tunnel', title: 'Start the public link tunnel' },
  'POST /api/tunnel/stop': { tool: 'formrec_tunnel', title: 'Stop the public link tunnel' },
  'PUT /api/guests': { tool: 'formrec_phone', title: 'Turn the network listener for phones and guests on or off' },
  'POST /api/guests/code': { tool: 'formrec_phone', title: 'Make a new pairing code for a phone' },
}

const changes = (method: string): boolean => method !== 'GET' && method !== 'HEAD'
/** The path as routing reads it: `/api/x//y/` and `/api/x/y` are the same route, so they are one gate. */
const routePath = (parts: string[]): string => `/${parts.join('/')}`

/** Deny by default: what a change made with the run's token still needs, by its route. */
function runTokenRefusal(method: string, route: string, req: IncomingMessage, key: WindowKey | undefined): { error: string; code: string } | undefined {
  if (!changes(method) || OPEN_CHANGES.has(`${method} ${route}`)) return undefined
  if (PERSON_ROUTES.some((r) => r.test(route))) return key?.held(req) ? undefined : { error: WINDOW_ONLY, code: 'window-only' }
  return key?.page(req) ? undefined : { error: PAGE_ONLY, code: 'page-only' }
}

/**
 * What an outside agent's own process (`formrec mcp`) may reach with the MCP token: asking the person, the window's
 * commands, and the tunnel and phone routes its tools call. That process asks the person before each change
 * (mcp/consent.ts `remoteGate`); these routes do not ask again.
 */
export const AGENT_ROUTES: readonly string[] = [
  'GET /api/info',
  'POST /api/mcp/consent/ask',
  'GET /api/window/commands',
  'POST /api/window/run',
  'POST /api/window/changed',
  // formrec_tunnel and formrec_phone ask the running app (src/features/tunnel/mcp.ts, src/features/phone/index.ts).
  'GET /api/tunnel',
  'POST /api/tunnel/start',
  'POST /api/tunnel/stop',
  'GET /api/phone',
  'PUT /api/guests',
  'POST /api/guests/code',
]

export function defaultWebDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web')
}

export function createServer(opts: ServerOptions): http.Server {
  const webDir = opts.webDir ?? defaultWebDir()
  void opts.library.sweepOrphans(ORPHAN_AGE_MS).catch(() => undefined)
  return http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    handle(req, res, opts, webDir).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: (error as Error).message })
      else res.destroy()
    })
  })
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: ServerOptions, webDir: string): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (!hostAllowed(req.headers.host)) return sendJson(res, 421, { error: 'formrec answers on loopback names only' })
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts[0] === 'mcp' && parts.length === 1 && opts.mcp) return opts.mcp(req, res)
  if (parts[0] !== 'api') return serveClient(req, res, webDir, parts)
  // Doors with their own proof (the browser extension's scoped token), each answering only its own fixed prefix.
  for (const gate of opts.gates ?? []) {
    if (await gate(req, res, parts, url)) return
  }
  const route = `${req.method ?? 'GET'} ${routePath(parts)}`
  const run = authorized(req, url, opts.token)
  if (!run && !(await agentAuthorized(req, route, opts.agentToken))) {
    return sendJson(res, 401, { error: 'missing or wrong token' })
  }
  const refused = run ? runTokenRefusal(req.method ?? 'GET', routePath(parts), req, opts.window) : undefined
  if (refused) return sendJson(res, 403, refused)
  if (!run) {
    const asked = ASKED_ROUTES[route]
    const why = asked ? (opts.askAgent ? await opts.askAgent({ agent: '', tool: asked.tool, title: asked.title }) : refusal('no-window', asked.tool)) : undefined
    if (why) return sendJson(res, 403, { error: why, code: 'declined' })
  }
  const [, kind, id, file] = parts
  const method = req.method ?? 'GET'
  if (kind === 'info' && !id && method === 'GET') return sendJson(res, 200, { version: version(), dataDir: opts.library.dataDir, cli: CLI })
  if (kind === 'notices' && !id && method === 'GET') return sendNotices(res, opts.noticesFile)
  if (kind === 'recordings' && !id && method === 'GET') return sendJson(res, 200, await opts.library.list())
  if (kind === 'recordings' && id && !file && method === 'GET') return getRecording(res, opts, id)
  if (kind === 'recordings' && id && !file && method === 'DELETE') return deleteRecording(res, opts, id)
  if (kind === 'recordings' && id && file && parts.length === 4 && method === 'GET' && (MEDIA.test(file) || opts.mediaFile?.(file) === true)) return media(req, res, opts, id, file)
  if (kind === 'uploads' && !id && method === 'POST') return startRecording(req, res, opts, url)
  if (kind === 'uploads' && id && method === 'PUT') return finishRecording(req, res, opts, id)
  for (const routes of opts.routes ?? []) {
    if (await routes(req, res, parts, url)) return
  }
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

/** The MCP token as a bearer header (never the query string), on one of AGENT_ROUTES only. */
async function agentAuthorized(req: IncomingMessage, route: string, agentToken: (() => Promise<string>) | undefined): Promise<boolean> {
  if (!agentToken || !AGENT_ROUTES.includes(route)) return false
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
  return tokenMatches(await agentToken().catch(() => ''), bearer)
}

async function serveClient(req: IncomingMessage, res: ServerResponse, webDir: string, parts: string[]): Promise<void> {
  const name = parts.length === 0 ? 'index.html' : parts.join('/')
  if (parts[0] === 'demos' && req.method === 'GET') return serveDemo(req, res, webDir, parts)
  if (parts[0] === 'brand' && req.method === 'GET') return serveBrand(req, res, webDir, parts)
  // The vendored RNNoise module (web/vendor/rnnoise): one fixed name, read only (the noise suppressor, effects-noise.ts).
  if (name === VENDOR_WASM && req.method === 'GET') return sendFile(req, res, path.join(webDir, 'vendor', 'rnnoise', 'rnnoise.wasm'), TYPES['.wasm']!)
  if (parts[0] === 'vendor' && req.method === 'GET') return serveVendor(req, res, parts)
  if (!CLIENT_FILE.test(name) || req.method !== 'GET') return sendJson(res, 404, { error: 'not found' })
  // 'wasm-unsafe-eval' lets the page compile the vendored RNNoise WebAssembly module; it does not allow eval of text.
  // img-src blob: lets the studio draw the slide images a person picks (URL.createObjectURL in studio.ts).
  res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; frame-src 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('Referrer-Policy', 'no-referrer')
  return sendFile(req, res, path.join(webDir, name), TYPES[path.extname(name)] ?? 'application/octet-stream')
}

/** The demos shipped with the client: a fixed list of demos and of the files each may have, read only. */
async function serveDemo(req: IncomingMessage, res: ServerResponse, webDir: string, parts: string[]): Promise<void> {
  const [, demo, file] = parts
  if (parts.length !== 3 || !demo || !file || !DEMO_IDS.has(demo) || !DEMO_FILE.test(file)) return sendJson(res, 404, { error: 'not found' })
  res.setHeader('Cache-Control', 'no-cache')
  const type = file.endsWith('.png') ? 'image/png' : TYPES[path.extname(file)] ?? 'application/octet-stream'
  return sendFile(req, res, path.join(webDir, 'demos', demo, file), type)
}

/** The mark and favicon: only names on BRAND_FILES, never a name the request made up. */
export async function serveBrand(req: IncomingMessage, res: ServerResponse, webDir: string, parts: string[]): Promise<void> {
  const [, file] = parts
  if (parts.length !== 2 || !file || !BRAND_FILES.has(file)) return sendJson(res, 404, { error: 'not found' })
  res.setHeader('Cache-Control', 'no-cache')
  return sendFile(req, res, path.join(webDir, 'brand', file), 'image/png')
}

async function getRecording(res: ServerResponse, opts: ServerOptions, id: string): Promise<void> {
  const rec = await safeGet(opts, id)
  return rec ? sendJson(res, 200, rec) : sendJson(res, 404, { error: `no recording ${id}` })
}

async function deleteRecording(res: ServerResponse, opts: ServerOptions, id: string): Promise<void> {
  if (!(await safeGet(opts, id))) return sendJson(res, 404, { error: `no recording ${id}` })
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
  if (!(await safeGet(opts, id))) return sendJson(res, 404, { error: `no recording ${id}` })
  const full = path.join(opts.library.folder(id), file)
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
    const status = error instanceof UploadTooLarge ? 413 : 400
    return sendJson(res, status, { error: (error as Error).message })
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
  // A recording is written once: an existing one (agent-made or not) is never replaced.
  if (await opts.library.exists(id)) return sendJson(res, 409, { error: `recording ${id} is already saved` })
  const parsed = PersonRecordingSchema.safeParse(await readJsonBody(req).catch(() => undefined))
  if (!parsed.success) {
    // The client keeps its copy of the video and can upload again.
    await opts.library.remove(id)
    return sendJson(res, 400, { error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) })
  }
  const input = parsed.data
  const ctx = opts.codebase ? await codebaseContext(opts.codebase, [opts.codebase.root]) : {}
  // One mark at a time: a request naming one large file thousands of times
  // must not read it thousands of times at once.
  const chapters = []
  for (const span of markSpans(input)) {
    chapters.push({
      stepId: stepIdFor(span),
      title: span.mark.title,
      say: span.mark.say,
      startMs: span.startMs,
      endMs: span.endMs,
      ui: span.mark.ui,
      code: await resolveAnchors(span.mark.code, ctx),
    })
  }
  const saved = await opts.library.save({
    formrec: 1,
    id,
    title: input.title,
    summary: input.summary,
    source: 'person',
    createdAt: (opts.now?.() ?? new Date()).toISOString(),
    video: 'video.webm',
    durationMs: input.durationMs,
    codebase: ctx.root ? { root: ctx.root, commit: ctx.commit, repoUrl: ctx.repoUrl } : undefined,
    chapters,
  })
  return sendJson(res, 200, saved)
}

/** THIRD-PARTY-NOTICES.txt as plain text, for Settings, About. */
async function sendNotices(res: ServerResponse, file?: string): Promise<void> {
  const text = await readNotices(file)
  if (text === undefined) return sendJson(res, 404, { error: 'the third-party notices are not in this build' })
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(text)
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(text)
}

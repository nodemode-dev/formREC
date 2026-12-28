/**
 * The extension's own door into the loopback server. The main server sends every /api request to its token check;
 * this gate runs before that check for two prefixes only, and answers them itself:
 *
 *   POST /api/extension/pair        { code, name, browser } -> { token, browser }   (no token: the code is the proof)
 *   ANY  /api/extension/x/<rest>    with `Authorization: Bearer fre_...` (or ?token= for media the <video> fetches)
 *
 * An x request is checked against scope.ts and, when allowed, forwarded to the main API on 127.0.0.1 with the run's
 * token and page key, which never leave this process. Everything else (including /api/extension/code and /browsers, which Settings
 * calls with the main token) is left to the main server, so an extension token cannot reach it.
 *
 * Requests from web pages are refused: a page's fetch carries an http(s) Origin, an extension's carries its own scheme.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { FeatureContext } from '../types.js'
import { PAGE_HEADER } from '../../server/window-key.js'
import { readPrefs, type Prefs } from '../effects/index.js'
import { Browsers, ExtensionError, PairSchema, type PairedBrowser } from './browsers.js'
import { scopeOf, type Scope } from './scope.js'
import { BugReportSchema, bugSummary, writeBugReport } from './bugreport.js'
import { ClicksBodySchema, writeClicks } from '../autozoom/clicks.js'
import { ExtensionKeysSchema, writeExtensionKeys } from '../keycast/store.js'

const JSON_LIMIT = 1024 * 1024
const instances = new Map<string, Browsers>()

/** One store per data folder, shared by the gate and the Settings routes. */
export function browsersFor(dataDir: string): Browsers {
  let found = instances.get(dataDir)
  if (!found) {
    found = new Browsers(dataDir)
    instances.set(dataDir, found)
  }
  return found
}

/** Where the share feature makes a link for a recording (its route list); a missing route falls back to the local player. */
export const SHARE_PATH = (id: string): string => `/api/share/recordings/${encodeURIComponent(id)}`

/** The camera bubble's layout: the effects feature's prefs when saved (<data>/effects/prefs.json), else these. */
export const BubbleSchema = z.object({
  shape: z.enum(['circle', 'rounded', 'square', 'landscape']).catch('circle'),
  size: z.number().min(96).max(480).catch(200),
  corner: z.enum(['bottom-left', 'bottom-right', 'top-left', 'top-right']).catch('bottom-left'),
  mirror: z.boolean().catch(true),
  border: z.boolean().catch(true),
})
export type Bubble = z.infer<typeof BubbleSchema>
export const DEFAULT_BUBBLE: Bubble = { shape: 'circle', size: 200, corner: 'bottom-left', mirror: true, border: true }

/** Effects' size steps 1 to 5 as the extension bubble's pixels. */
const SIZE_PX = [120, 160, 200, 260, 340] as const
/** The same steps for a landscape bubble, which is wider (its width; its height is 9/16 of it). */
const LANDSCAPE_PX = [160, 210, 270, 340, 420] as const

/** The effects feature's bubble choices in the extension's bubble shape (a portrait bubble shows as rounded). */
export function bubbleFromPrefs(prefs: Prefs): Bubble {
  const b = prefs.bubble
  return BubbleSchema.parse({
    shape: b.shape === 'portrait' ? 'rounded' : b.shape,
    size: (b.shape === 'landscape' ? LANDSCAPE_PX : SIZE_PX)[b.size - 1] ?? DEFAULT_BUBBLE.size,
    corner: 'corner' in b.position ? b.position.corner : `${b.position.y < 0.5 ? 'top' : 'bottom'}-${b.position.x < 0.5 ? 'left' : 'right'}`,
    mirror: prefs.mirror,
    border: b.frame.style !== 'none',
  })
}

export function extensionOrigin(origin: string | undefined): boolean {
  if (!origin) return true
  return /^(chrome-extension|moz-extension|extension|safari-web-extension):\/\/[a-z0-9.-]{1,80}$/i.test(origin)
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > JSON_LIMIT) throw new ExtensionError(413, 'body too large')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

function bearer(req: IncomingMessage, url: URL): string | undefined {
  return /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? url.searchParams.get('token') ?? undefined
}

interface Upstream {
  status: number
  headers: http.IncomingHttpHeaders
  res: IncomingMessage
}

function upstream(ctx: FeatureContext, method: string, path: string, req: IncomingMessage | undefined, body?: string): Promise<Upstream> {
  const port = ctx.port()
  if (!port) return Promise.reject(new ExtensionError(503, 'FormREC is not listening yet'))
  const headers: http.OutgoingHttpHeaders = { host: `127.0.0.1:${port}`, authorization: `Bearer ${ctx.token}`, [PAGE_HEADER]: ctx.pageKey }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(body)
  } else if (req && method === 'POST') {
    headers['content-type'] = req.headers['content-type'] ?? 'application/octet-stream'
    if (req.headers['content-length']) headers['content-length'] = req.headers['content-length']
  }
  if (req?.headers.range) headers.range = req.headers.range
  return new Promise((resolve, reject) => {
    const out = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => resolve({ status: res.statusCode ?? 502, headers: res.headers, res }))
    out.on('error', reject)
    if (body !== undefined) out.end(body)
    else if (req && method === 'POST') pipeline(req, out).catch(reject)
    else out.end()
  })
}

async function upstreamJson(up: Upstream): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const c of up.res) chunks.push(c as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    return { error: text.slice(0, 200) }
  }
}

/** The first http(s) link in what the share feature answered. */
export function linkIn(body: unknown): string | undefined {
  // The share feature answers { links: string[] } (src/features/share/routes.ts describe); older shapes are kept.
  const o = body as { url?: unknown; link?: { url?: unknown }; links?: unknown[] } | undefined
  const first = o?.links?.[0]
  for (const candidate of [o?.url, o?.link?.url, typeof first === 'string' ? first : (first as { url?: unknown } | undefined)?.url]) {
    if (typeof candidate === 'string' && /^https?:\/\//.test(candidate)) return candidate
  }
  return undefined
}

export function extensionGate(ctx: FeatureContext) {
  const browsers = browsersFor(ctx.dataDir)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[0] !== 'api' || parts[1] !== 'extension') return false
    const door = parts[2]
    if (door !== 'pair' && door !== 'x') return false
    const method = req.method ?? 'GET'
    try {
      if (!extensionOrigin(req.headers.origin)) throw new ExtensionError(403, 'only the FormREC extension may call this')
      if (door === 'pair') {
        if (parts.length !== 3 || method !== 'POST') throw new ExtensionError(404, 'no such route')
        const input = PairSchema.parse(await readJson(req))
        const paired = await browsers.pair(input)
        send(res, 201, { ...paired, port: ctx.port() })
        return true
      }
      const browser = await browsers.verify(bearer(req, url))
      if (!browser) throw new ExtensionError(401, 'this browser is not paired, or its pairing was revoked')
      await answer(ctx, browsers, browser, scopeOf(method, parts.slice(3)), req, res, url)
    } catch (error) {
      const status = error instanceof ExtensionError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 502
      if (!res.headersSent) send(res, status, { error: error instanceof z.ZodError ? 'bad request' : (error as Error).message })
      else res.destroy()
    }
    return true
  }
}

/** A chunk's place in its track: the studio route reads `?seq=n`, and it is the only query the gate passes on (a whole number). */
export function chunkPath(path: string, url: URL): string {
  if (!path.endsWith('/chunks')) return path
  const seq = Number(url.searchParams.get('seq'))
  if (!Number.isInteger(seq) || seq < 0) throw new ExtensionError(400, 'seq must be a whole number')
  return `${path}?seq=${seq}`
}

async function answer(ctx: FeatureContext, browsers: Browsers, browser: PairedBrowser, scope: Scope, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (scope.kind === 'refused') throw new ExtensionError(scope.status, scope.reason)
  if (scope.kind === 'hello') return send(res, 200, { browser: { id: browser.id, name: browser.name }, port: ctx.port() })
  if (scope.kind === 'bubble') {
    // The viewer's current choices from the effects panel (GET /api/effects/-/prefs, src/features/effects/index.ts).
    const { stored, prefs } = await readPrefs(ctx.dataDir).catch(() => ({ stored: false, prefs: undefined }))
    return send(res, 200, stored && prefs ? { ...bubbleFromPrefs(prefs), from: 'effects' } : { ...DEFAULT_BUBBLE, from: 'default' })
  }
  if (scope.kind === 'share') {
    const rec = await upstream(ctx, 'GET', `/api/recordings/${encodeURIComponent(scope.recording)}`, undefined)
    const recBody = await upstreamJson(rec)
    if (rec.status !== 200) return send(res, rec.status, recBody)
    // PUT makes the share with the library's defaults when there is none, and keeps an existing one as it is.
    const made = await upstream(ctx, 'PUT', SHARE_PATH(scope.recording), undefined, '{}')
    const body = await upstreamJson(made)
    const link = made.status < 300 ? linkIn(body) : undefined
    if (link) return send(res, 201, { url: link, via: 'share' })
    // No share feature (or it made no link): the player on this computer, which only this computer can open.
    return send(res, 201, { url: `http://127.0.0.1:${ctx.port()}/#/f/${encodeURIComponent(scope.recording)}`, via: 'local' })
  }
  if (scope.kind === 'bugreport') {
    // A saved take keeps its session's id, so "this browser started that session" is "this browser recorded it".
    if (!(await browsers.owns(browser.id, scope.recording))) throw new ExtensionError(403, 'that recording was not made from this browser')
    if (!(await ctx.library.get(scope.recording))) throw new ExtensionError(404, 'no such recording')
    const input = BugReportSchema.parse(await readJson(req))
    const saved = await writeBugReport(ctx.library, scope.recording, { ...input, browser: { id: browser.id, name: browser.name }, savedAt: ctx.now().toISOString() })
    return send(res, 201, { saved: true, ...bugSummary(saved) })
  }
  if (scope.kind === 'clicks') {
    if (!(await browsers.owns(browser.id, scope.recording))) throw new ExtensionError(403, 'that recording was not made from this browser')
    if (!(await ctx.library.get(scope.recording))) throw new ExtensionError(404, 'no such recording')
    const input = ClicksBodySchema.parse(await readJson(req))
    return send(res, 201, await writeClicks(ctx.library, scope.recording, input.clicks.map((c) => ({ ...(c as object), source: 'extension' }))))
  }
  if (scope.kind === 'keys') {
    if (!(await browsers.owns(browser.id, scope.recording))) throw new ExtensionError(403, 'that recording was not made from this browser')
    if (!(await ctx.library.exists(scope.recording))) throw new ExtensionError(404, 'no such recording')
    const input = ExtensionKeysSchema.parse(await readJson(req))
    const saved = await writeExtensionKeys(ctx.library, scope.recording, input.keys, { id: browser.id, name: browser.name }, ctx.now())
    return send(res, 201, { saved: true, keys: saved })
  }
  if (scope.session && !(await browsers.owns(browser.id, scope.session))) throw new ExtensionError(403, 'that session was not started from this browser')
  const up = await upstream(ctx, scope.method, chunkPath(scope.path, url), scope.method === 'POST' && !scope.creates ? req : undefined,
    scope.creates ? JSON.stringify(await readJson(req)) : undefined)
  if (scope.stream && scope.method === 'GET') {
    const headers: http.OutgoingHttpHeaders = { 'Cache-Control': 'no-store' }
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges'] as const) if (up.headers[name]) headers[name] = up.headers[name]
    res.writeHead(up.status, headers)
    await pipeline(up.res, res)
    return
  }
  const body = await upstreamJson(up)
  if (scope.creates === 'session' && up.status === 201) {
    const id = (body as { id?: unknown }).id
    if (typeof id === 'string') await browsers.own(browser.id, id)
  }
  return send(res, up.status, body)
}

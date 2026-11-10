/**
 * The recorder SDK's listener (R1-55, R4-81): a web page includes formrec-sdk.js and records itself into this
 * computer's FormRec. It is its own listener, on 127.0.0.1 only, on while the person turns it on in Settings, with
 * fixed routes and no access to the run's token:
 *
 *   GET  /formrec-sdk.js, /formrec-embed.js   the two scripts (fixed names, from the client folder)
 *   GET  /status                              { formrec, paired } (paired: the Bearer key is valid for this Origin)
 *   POST /pair       { name }                 a pairing request from the page's Origin: { pairing, code }
 *   GET  /pair/:pairing                       { status }, and once approved { key } (given out once)
 *   POST /recordings?title=&durationMs=       body = the page's webm, Bearer key, same Origin; { id, player }
 *
 * Pairing: the page shows a six-digit code, FormRec's Settings shows the same code with the page's origin, and the
 * person approves it there; the page gets a key bound to that origin. Keys are stored hashed in
 * <data>/integrations/sdk.json. CORS answers only the origin that asked (pairing) or that is paired (uploads).
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { newId, type Library } from '../../store/library.js'
import { readJsonBody, receiveFile, sendFile, UploadTooLarge } from '../../server/files.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { FEATURE_ID } from './connections.js'

export const SDK_UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024
const PAIR_TTL_MS = 5 * 60_000
const MAX_PENDING = 10
const SCRIPTS = new Set(['formrec-sdk.js', 'formrec-embed.js'])

const PairedSchema = z.object({ paired: z.array(z.object({ origin: z.string(), name: z.string(), keyHash: z.string(), created: z.string() })) })
type Paired = z.infer<typeof PairedSchema>['paired'][number]

interface Pending {
  id: string
  origin: string
  name: string
  code: string
  created: number
  status: 'pending' | 'approved' | 'denied'
  key?: string
}

export function originOk(origin: string | undefined): origin is string {
  if (!origin) return false
  try {
    const u = new URL(origin)
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === origin
  } catch {
    return false
  }
}

const hash = (key: string) => createHash('sha256').update(key).digest('hex')

export class SdkPairing {
  private pending = new Map<string, Pending>()
  constructor(private dataDir: string, private now: () => number = Date.now) {}

  async paired(): Promise<Paired[]> {
    return (await readFeatureJson(this.dataDir, FEATURE_ID, 'sdk', PairedSchema))?.paired ?? []
  }

  private sweep(): void {
    for (const [id, p] of this.pending) if (this.now() - p.created > PAIR_TTL_MS) this.pending.delete(id)
  }

  request(origin: string, name: string): Pending {
    this.sweep()
    if ([...this.pending.values()].filter((p) => p.status === 'pending').length >= MAX_PENDING) throw new Error('too many pairing requests; try again in a few minutes')
    const p: Pending = { id: randomBytes(12).toString('hex'), origin, name: name.slice(0, 80) || origin, code: String(randomInt(0, 1_000_000)).padStart(6, '0'), created: this.now(), status: 'pending' }
    this.pending.set(p.id, p)
    return p
  }

  /** What Settings shows: requests waiting for the person, with their code and origin. */
  waiting(): { id: string; origin: string; name: string; code: string }[] {
    this.sweep()
    return [...this.pending.values()].filter((p) => p.status === 'pending').map(({ id, origin, name, code }) => ({ id, origin, name, code }))
  }

  async decide(id: string, approve: boolean): Promise<boolean> {
    this.sweep()
    const p = this.pending.get(id)
    if (!p || p.status !== 'pending') return false
    if (!approve) { p.status = 'denied'; return true }
    const key = `frk_${randomBytes(24).toString('base64url')}`
    const others = (await this.paired()).filter((x) => x.origin !== p.origin)
    await writeFeatureJson(this.dataDir, FEATURE_ID, 'sdk', PairedSchema, { paired: [...others, { origin: p.origin, name: p.name, keyHash: hash(key), created: new Date(this.now()).toISOString() }] })
    p.status = 'approved'
    p.key = key
    return true
  }

  /** The page polls this; the key is handed out once, then the request is forgotten. */
  poll(id: string): { status: string; key?: string } {
    this.sweep()
    const p = this.pending.get(id)
    if (!p) return { status: 'expired' }
    if (p.status === 'approved') { this.pending.delete(id); return { status: 'approved', key: p.key } }
    return { status: p.status }
  }

  async unpair(origin: string): Promise<boolean> {
    const all = await this.paired()
    const rest = all.filter((x) => x.origin !== origin)
    await writeFeatureJson(this.dataDir, FEATURE_ID, 'sdk', PairedSchema, { paired: rest })
    return rest.length !== all.length
  }

  async check(origin: string | undefined, key: string | undefined): Promise<boolean> {
    if (!origin || !key) return false
    const want = (await this.paired()).find((x) => x.origin === origin)
    if (!want) return false
    const a = Buffer.from(want.keyHash)
    const b = Buffer.from(hash(key))
    return a.length === b.length && timingSafeEqual(a, b)
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

function loopbackHost(host: string | undefined): boolean {
  const name = (host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

export interface SdkListenerOptions {
  library: Library
  pairing: SdkPairing
  webDir: string
  /** The player page on the main server, for the link the page gets back. */
  playerBase(): string | undefined
  now?: () => Date
}

export function createSdkServer(opts: SdkListenerOptions): http.Server {
  return http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    handle(req, res, opts).catch((error: unknown) => {
      if (!res.headersSent) json(res, 500, { error: (error as Error).message })
      else res.destroy()
    })
  })
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: SdkListenerOptions): Promise<void> {
  if (!loopbackHost(req.headers.host)) return json(res, 421, { error: 'loopback names only' })
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const parts = url.pathname.split('/').filter(Boolean)
  const method = req.method ?? 'GET'
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
  const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
  const allow = (o: string) => {
    res.setHeader('Access-Control-Allow-Origin', o)
    res.setHeader('Vary', 'Origin')
  }
  if (method === 'OPTIONS') {
    if (!originOk(origin)) return json(res, 403, { error: 'no origin' })
    allow(origin)
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
    res.setHeader('Access-Control-Max-Age', '600')
    res.writeHead(204).end()
    return
  }
  if (method === 'GET' && parts.length === 1 && SCRIPTS.has(parts[0]!)) {
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
    return sendFile(req, res, path.join(opts.webDir, parts[0]!), 'text/javascript; charset=utf-8')
  }
  if (originOk(origin)) allow(origin)
  if (method === 'GET' && parts[0] === 'status' && parts.length === 1) return json(res, 200, { formrec: true, paired: await opts.pairing.check(origin, key) })
  if (method === 'POST' && parts[0] === 'pair' && parts.length === 1) {
    if (!originOk(origin)) return json(res, 400, { error: 'pairing needs a web page origin' })
    const body = z.object({ name: z.string().max(80).optional() }).safeParse(await readJsonBody(req, 4096).catch(() => ({})))
    try {
      const p = opts.pairing.request(origin, body.success ? body.data.name ?? '' : '')
      return json(res, 201, { pairing: p.id, code: p.code })
    } catch (error) {
      return json(res, 429, { error: (error as Error).message })
    }
  }
  if (method === 'GET' && parts[0] === 'pair' && parts.length === 2 && /^[a-f0-9]{24}$/.test(parts[1]!)) return json(res, 200, opts.pairing.poll(parts[1]!))
  if (method === 'POST' && parts[0] === 'recordings' && parts.length === 1) {
    if (!(await opts.pairing.check(origin, key))) return json(res, 401, { error: 'this page is not paired with FormRec' })
    return upload(req, res, opts, url, origin!)
  }
  return json(res, 404, { error: 'no such route' })
}

async function upload(req: IncomingMessage, res: ServerResponse, opts: SdkListenerOptions, url: URL, origin: string): Promise<void> {
  const title = (url.searchParams.get('title') ?? 'Page recording').replace(/[\u0000-\u001f]/g, ' ').slice(0, 200) || 'Page recording'
  const durationMs = Math.min(Math.max(0, Number(url.searchParams.get('durationMs')) || 0), 24 * 3600_000)
  const now = opts.now?.() ?? new Date()
  const id = newId(title, now)
  if (await opts.library.exists(id)) return json(res, 409, { error: 'try again' })
  const dir = await opts.library.prepare(id)
  try {
    await receiveFile(req, path.join(dir, 'video.webm'), SDK_UPLOAD_LIMIT)
  } catch (error) {
    await opts.library.remove(id)
    return json(res, error instanceof UploadTooLarge ? 413 : 400, { error: (error as Error).message })
  }
  await opts.library.save({
    formrec: 1, id, title, summary: `Recorded from ${origin} with the FormRec recorder SDK.`, source: 'person', createdAt: now.toISOString(),
    mode: 'screen', video: 'video.webm', durationMs, chapters: [],
  })
  const base = opts.playerBase()
  return json(res, 201, { id, player: base ? `${base}#/f/${id}` : undefined })
}

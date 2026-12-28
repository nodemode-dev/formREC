/**
 * The recorder SDK on the relay (R1-55, R4-81): a public script and a hosted recorder page that let any site, with the
 * owner's registered app id, record the screen and camera in the visitor's browser and upload it in chunks to the
 * relay. A finished recording is shared at once (a /v/ link and an /e/ embed on the relay) and reaches the owner's
 * library on the next relay sync (the changes journal carries it; the computer adopts it and stays the source of truth).
 * Public routes (no relay key; app id, origin and optional JWT are the gate):
 *   GET    /sdk/formrec-record-sdk.js                the drop-in script
 *   GET    /sdk/formrec-record-sdk.d.ts              its TypeScript types
 *   GET    /sdk/record?app=<appId>                   the hosted recorder page (an iframe or popup; frame-ancestors = the app's origins)
 *   GET    /sdk/record.js, /sdk/record.css           the page's script and style
 *   POST   /sdk/v1/session                           { appId, jwt?, guest?, hostOrigin? } -> a session token bound to the origin
 *   POST   /sdk/v1/recordings                        { title?, kind, mimeType? } -> { id, maxBytes, maxMs }
 *   PUT    /sdk/v1/recordings/:id/chunks/:n          one chunk, in order (X-FormRec-Sha256 optional)
 *   POST   /sdk/v1/recordings/:id/complete           { durationMs, title? } -> { shareUrl, embedUrl, html }
 *   DELETE /sdk/v1/recordings/:id                    discard an unfinished recording (restart, cancel)
 * Owner routes (signed, src/relay/api.ts): PUT /relay-api/sdk/apps replaces the app list; GET /relay-api/sdk/apps reads it.
 * Origins are checked on every call: the Origin header must be one of the app's origins (a hosted page's calls come from
 * the relay's own origin and name the embedding page, which must be one of them too).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, truncate } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform, Writable } from 'node:stream'
import { z } from 'zod'
import { atomicWrite, newId, type Library } from '../../store/library.js'
import { appendText, plainLength, plainStream, readBytes, readHead, readText } from '../../store/sealed.js'
import { readJsonBody, sendFile } from '../../server/files.js'
import { ShareSchema, IndexSchema, type Share } from '../../features/share/model.js'
import { readFeatureJson, writeFeatureJson, writeSidecar } from '../../features/store.js'
import type { Access } from '../../features/share/access.js'
import type { Journal } from '../changes.js'
import { sealFile } from '../seal.js'
import { JwtError, verifyJwt } from './jwt.js'
import { AppsFileSchema, normalizeOrigin, SDK_KINDS, type SdkApp } from './model.js'

export const SDK_MAX_BYTES = 2 * 1024 * 1024 * 1024
const CHUNK_MAX = 64 * 1024 * 1024
const SESSION_TTL_MS = 12 * 3600_000
const STAGING_TTL_MS = 24 * 3600_000
const FILES: Record<string, { file: string; type: string }> = {
  'formrec-record-sdk.js': { file: 'formrec-record-sdk.js', type: 'text/javascript; charset=utf-8' },
  'formrec-record-sdk.d.ts': { file: 'formrec-record-sdk.d.ts', type: 'text/plain; charset=utf-8' },
  'record.js': { file: 'sdk-record.js', type: 'text/javascript; charset=utf-8' },
  'record.css': { file: 'sdk-record.css', type: 'text/css; charset=utf-8' },
}

export class SdkError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'error') {
    super(message)
  }
}

export interface RecSdkOptions {
  dataDir: string
  library: Library
  webDir: string
  origin(): string
  access: Access
  journal: Journal
  clientIp(req: IncomingMessage): string
  sealKey?: Buffer
  now(): Date
  announceShared(recordingId: string): void
}

interface Session {
  v: 1
  app: string
  /** The page the person is on (the embedding site), always one of the app's origins. */
  host: string
  /** True when the hosted recorder page made it (its calls come from the relay's own origin). */
  embedded: boolean
  guest: string
  authed: boolean
  sub?: string
  exp: number
}

const MetaSchema = z.object({
  id: z.string(), app: z.string(), guest: z.string(), authed: z.boolean(), host: z.string(), title: z.string(), kind: z.enum(SDK_KINDS),
  mime: z.enum(['video/webm', 'video/mp4']), startedAt: z.string(), next: z.number().int().min(0), bytes: z.number().int().min(0),
})
type Meta = z.infer<typeof MetaSchema>

const SessionBody = z.object({ appId: z.string().max(60), jwt: z.string().max(4096).optional(), guest: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), hostOrigin: z.string().max(200).optional() })
const CreateBody = z.object({ title: z.string().max(200).optional(), kind: z.enum(SDK_KINDS).default('screen-camera'), mimeType: z.string().max(100).optional() })
const CompleteBody = z.object({ durationMs: z.number().min(0).max(24 * 3600_000), title: z.string().max(200).optional() })

const b64 = (data: Buffer | string): string => Buffer.from(data).toString('base64url')
const cleanTitle = (t: string | undefined, fallback: string): string => (t ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) || fallback

function json(res: ServerResponse, status: number, body: unknown): void {
  if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

export class RecSdk {
  private secret: Buffer | undefined
  private locks = new Map<string, Promise<unknown>>()
  private ledger: Promise<unknown> = Promise.resolve()

  constructor(private readonly o: RecSdkOptions) {}

  private get base(): string {
    return path.join(this.o.dataDir, 'relay')
  }

  // ---- the app registry ----

  async apps(): Promise<SdkApp[]> {
    try {
      return AppsFileSchema.parse(JSON.parse(await readText(path.join(this.base, 'sdk-apps.json')))).apps
    } catch {
      return []
    }
  }

  async setApps(apps: SdkApp[]): Promise<void> {
    await mkdir(this.base, { recursive: true, mode: 0o700 })
    await atomicWrite(path.join(this.base, 'sdk-apps.json'), JSON.stringify(AppsFileSchema.parse({ apps }), null, 2))
  }

  // ---- sessions ----

  private async key(): Promise<Buffer> {
    if (this.secret) return this.secret
    const file = path.join(this.base, 'sdk-secret')
    try {
      this.secret = Buffer.from((await readText(file)).trim(), 'base64url')
    } catch {
      this.secret = randomBytes(32)
      await mkdir(this.base, { recursive: true, mode: 0o700 })
      await atomicWrite(file, b64(this.secret))
    }
    return this.secret
  }

  private async mint(s: Session): Promise<string> {
    const body = b64(JSON.stringify(s))
    return `${body}.${b64(createHmac('sha256', await this.key()).update(body).digest())}`
  }

  private async open(req: IncomingMessage): Promise<{ session: Session; app: SdkApp }> {
    const token = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
    if (!token) throw new SdkError(401, 'a session token is required', 'no-session')
    const [body, mac] = token.split('.')
    const want = createHmac('sha256', await this.key()).update(body ?? '').digest()
    const got = Buffer.from(mac ?? '', 'base64url')
    if (!body || got.length !== want.length || !timingSafeEqual(got, want)) throw new SdkError(401, 'the session token is not valid', 'bad-session')
    const session = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Session
    if (session.exp < this.o.now().getTime()) throw new SdkError(401, 'the session has expired; call setup again', 'session-expired')
    const app = (await this.apps()).find((a) => a.id === session.app)
    if (!app) throw new SdkError(404, 'this app no longer exists', 'unknown-app')
    // Every call: the caller's Origin is the page that was approved (or the hosted page, whose embedder was approved).
    const origin = this.callerOrigin(req)
    if (origin !== (session.embedded ? this.o.origin() : session.host)) throw new SdkError(403, 'this session belongs to another origin', 'bad-origin')
    if (!app.origins.includes(session.host)) throw new SdkError(403, 'this origin is not allowed for this app any more', 'bad-origin')
    if (session.embedded !== (app.mode === 'standard')) throw new SdkError(403, app.mode === 'standard' ? 'a Standard app records through the hosted recorder (configureButton)' : 'a Custom UI app records from its own page', 'wrong-mode')
    return { session, app }
  }

  private callerOrigin(req: IncomingMessage): string | undefined {
    const raw = req.headers.origin
    return typeof raw === 'string' ? normalizeOrigin(raw) : undefined
  }

  private async createSession(req: IncomingMessage): Promise<unknown> {
    if (!this.o.access.allow(`sdk-session:${this.o.clientIp(req)}`, 120)) throw new SdkError(429, 'too many requests; wait a minute', 'rate')
    const parsed = SessionBody.safeParse(await readJsonBody(req, 8192).catch(() => ({})))
    if (!parsed.success) throw new SdkError(400, 'appId is required', 'bad-request')
    const body = parsed.data
    const origin = this.callerOrigin(req)
    if (!origin) throw new SdkError(403, 'the Origin header is required', 'bad-origin')
    const app = (await this.apps()).find((a) => a.id === body.appId)
    if (!app) throw new SdkError(404, 'there is no such SDK app', 'unknown-app')
    const embedded = origin === this.o.origin()
    const host = embedded ? normalizeOrigin(body.hostOrigin ?? '') : origin
    if (!host || !app.origins.includes(host)) throw new SdkError(403, `${host ?? 'this origin'} is not an allowed origin for this app`, 'bad-origin')
    let authed = false
    let sub: string | undefined
    if (body.jwt !== undefined) {
      if (app.keys.length === 0) throw new SdkError(400, 'this app has no keys; remove the token', 'bad-request')
      try {
        const claims = verifyJwt(body.jwt, { appId: app.id, keys: app.keys, audience: this.o.origin(), now: this.o.now() })
        authed = true
        sub = claims.sub
      } catch (error) {
        if (error instanceof JwtError) throw new SdkError(401, error.message, 'bad-token')
        throw error
      }
    } else if (app.auth === 'keypair') {
      throw new SdkError(401, 'this app needs a signed token (jwt) from your server', 'token-required')
    }
    const guest = authed ? `user:${sub ?? 'anonymous'}` : body.guest ?? `g-${randomBytes(9).toString('base64url')}`
    const exp = this.o.now().getTime() + SESSION_TTL_MS
    const session: Session = { v: 1, app: app.id, host, embedded, guest, authed, sub, exp }
    const limited = !authed && (app.limits.guestCount > 0 || app.limits.guestSeconds > 0)
    const used = limited && app.limits.guestCount > 0 ? await this.used(app.id, guest) : 0
    return {
      session: await this.mint(session), expiresAt: new Date(exp).toISOString(), guest, authed,
      app: { id: app.id, name: app.name, mode: app.mode },
      limits: limited ? { guestCount: app.limits.guestCount, guestSeconds: app.limits.guestSeconds, remaining: app.limits.guestCount > 0 ? Math.max(0, app.limits.guestCount - used) : null } : null,
      publicBase: this.o.origin(),
    }
  }

  // ---- the guest ledger ----

  private async used(appId: string, guest: string): Promise<number> {
    const all = (await readFeatureJson(this.o.dataDir, 'relay', 'sdk-guests', z.record(z.string(), z.number()).default({})).catch(() => undefined)) ?? {}
    return all[`${appId}|${guest}`] ?? 0
  }

  private bump(appId: string, guest: string): Promise<void> {
    const run = this.ledger.then(async () => {
      const all = (await readFeatureJson(this.o.dataDir, 'relay', 'sdk-guests', z.record(z.string(), z.number()).default({})).catch(() => undefined)) ?? {}
      const key = `${appId}|${guest}`
      await writeFeatureJson(this.o.dataDir, 'relay', 'sdk-guests', z.record(z.string(), z.number()), { ...all, [key]: (all[key] ?? 0) + 1 })
    })
    this.ledger = run.catch(() => undefined)
    return run
  }

  // ---- recordings ----

  private staging(id: string): string {
    return path.join(this.base, 'sdk', 'staging', id)
  }

  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(id) ?? Promise.resolve()).then(fn)
    this.locks.set(id, run.catch(() => undefined))
    return run
  }

  private async meta(id: string, s: Session): Promise<Meta> {
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(id)) throw new SdkError(404, 'no such recording', 'not-found')
    let meta: Meta
    try {
      meta = MetaSchema.parse(JSON.parse(await readText(path.join(this.staging(id), 'meta.json'))))
    } catch {
      throw new SdkError(404, 'no such unfinished recording', 'not-found')
    }
    if (meta.app !== s.app || meta.guest !== s.guest) throw new SdkError(403, 'this recording belongs to another recorder', 'forbidden')
    return meta
  }

  private async sweep(): Promise<void> {
    const dir = path.join(this.base, 'sdk', 'staging')
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const info = await stat(path.join(dir, name)).catch(() => undefined)
      if (info && this.o.now().getTime() - info.mtimeMs > STAGING_TTL_MS) await rm(path.join(dir, name), { recursive: true, force: true })
    }
  }

  private async create(req: IncomingMessage, s: Session, app: SdkApp): Promise<unknown> {
    if (!this.o.access.allow(`sdk-create:${this.o.clientIp(req)}`, 30)) throw new SdkError(429, 'too many recordings started; wait a minute', 'rate')
    const parsed = CreateBody.safeParse(await readJsonBody(req, 4096).catch(() => ({})))
    if (!parsed.success) throw new SdkError(400, 'kind must be screen-camera, screen or camera', 'bad-request')
    const limited = !s.authed
    if (limited && app.limits.guestCount > 0 && (await this.used(app.id, s.guest)) >= app.limits.guestCount) {
      throw new SdkError(429, `this recorder has reached the limit of ${app.limits.guestCount} recordings`, 'guest-limit')
    }
    await this.sweep()
    const now = this.o.now()
    const title = cleanTitle(parsed.data.title, `${app.name} recording`)
    const id = newId(title, now)
    const mime = /mp4/i.test(parsed.data.mimeType ?? '') ? 'video/mp4' : 'video/webm'
    const meta: Meta = { id, app: app.id, guest: s.guest, authed: s.authed, host: s.host, title, kind: parsed.data.kind, mime, startedAt: now.toISOString(), next: 0, bytes: 0 }
    await mkdir(this.staging(id), { recursive: true, mode: 0o700 })
    await atomicWrite(path.join(this.staging(id), 'meta.json'), JSON.stringify(meta))
    if (limited) await this.bump(app.id, s.guest)
    const maxMs = limited && app.limits.guestSeconds > 0 ? app.limits.guestSeconds * 1000 : null
    return { id, maxBytes: SDK_MAX_BYTES, maxMs, chunkBytes: CHUNK_MAX }
  }

  private async chunk(req: IncomingMessage, s: Session, id: string, n: number): Promise<unknown> {
    return this.locked(id, async () => {
      const meta = await this.meta(id, s)
      if (!Number.isSafeInteger(n) || n < 0) throw new SdkError(400, 'the chunk number must be a whole number', 'bad-request')
      if (n === meta.next - 1) {
        req.resume()
        return { bytes: meta.bytes, next: meta.next, duplicate: true }
      }
      if (n !== meta.next) throw new SdkError(409, `the next chunk is ${meta.next}, not ${n}`, 'out-of-order')
      const file = path.join(this.staging(id), meta.mime === 'video/mp4' ? 'video.mp4' : 'video.webm')
      const claimed = String(req.headers['x-formrec-sha256'] ?? '')
      const hash = createHash('sha256')
      let size = 0
      const part = `${file}.chunk`
      // On a sealed relay the chunk (at most CHUNK_MAX) is held for the moment it takes to seal it as one record of the staged file.
      const sealed = Boolean(this.o.sealKey)
      const held: Buffer[] = []
      const meter = new Transform({
        transform: (piece: Buffer, _e, done) => {
          size += piece.length
          hash.update(piece)
          if (sealed) held.push(piece)
          done(size > CHUNK_MAX || meta.bytes + size > SDK_MAX_BYTES ? new SdkError(413, 'the recording is too large', 'too-large') : null, piece)
        },
      })
      const before = (await stat(file).catch(() => undefined))?.size ?? 0
      try {
        await pipeline(req, meter, sealed ? new Writable({ write: (_piece, _e, done) => done() }) : createWriteStream(part, { mode: 0o600 }))
        if (claimed && hash.digest('hex') !== claimed) throw new SdkError(400, 'the chunk does not match X-FormRec-Sha256', 'bad-chunk')
        if (sealed) await appendText(file, Buffer.concat(held))
        else await pipeline(createReadStream(part), createWriteStream(file, { flags: 'a', mode: 0o600 }))
        const next: Meta = { ...meta, next: n + 1, bytes: meta.bytes + size }
        await atomicWrite(path.join(this.staging(id), 'meta.json'), JSON.stringify(next))
        return { bytes: next.bytes, next: next.next }
      } catch (error) {
        // The chunk is sent again: nothing of this try stays in the staged file. An empty one would be taken for a plain file by a sealed relay.
        await (before > 0 ? truncate(file, before) : rm(file, { force: true })).catch(() => undefined)
        throw error
      } finally {
        await rm(part, { force: true })
      }
    })
  }

  private async complete(req: IncomingMessage, s: Session, app: SdkApp, id: string): Promise<unknown> {
    const parsed = CompleteBody.safeParse(await readJsonBody(req, 4096).catch(() => ({})))
    if (!parsed.success) throw new SdkError(400, 'durationMs is required', 'bad-request')
    return this.locked(id, () => this.finish(s, app, id, parsed.data))
  }

  private async finish(s: Session, app: SdkApp, id: string, body: z.infer<typeof CompleteBody>): Promise<unknown> {
    const meta = await this.meta(id, s)
    const name = meta.mime === 'video/mp4' ? 'video.mp4' : 'video.webm'
    const staged = path.join(this.staging(id), name)
    if (meta.bytes === 0) throw new SdkError(400, 'no data was uploaded', 'empty')
    if (!s.authed && app.limits.guestSeconds > 0 && body.durationMs > app.limits.guestSeconds * 1000 + 5000) {
      await rm(this.staging(id), { recursive: true, force: true })
      throw new SdkError(422, `recordings are limited to ${app.limits.guestSeconds} seconds`, 'too-long')
    }
    const head = await readHead(staged, 12)
    const looksWebm = head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    const looksMp4 = head.subarray(4, 8).toString('latin1') === 'ftyp'
    if (meta.mime === 'video/webm' ? !looksWebm : !looksMp4) throw new SdkError(422, 'the uploaded data is not a video of the type announced', 'bad-media')
    const sha256 = await hashFile(staged)
    const now = this.o.now()
    const title = cleanTitle(body.title, meta.title)
    const shareId = randomBytes(16).toString('base64url').slice(0, 22)
    const share: Share = ShareSchema.parse({ shareId, createdAt: now.toISOString(), updatedAt: now.toISOString(), by: 'person', privacy: 'link', showViews: true })
    const dir = await this.o.library.prepare(id)
    if (this.o.sealKey) {
      const tmp = path.join(dir, `${name}.seal`)
      await sealFile(staged, tmp, this.o.sealKey, { size: await plainLength(staged), read: () => plainStream(staged) })
      await rename(tmp, path.join(dir, name))
    } else {
      await rename(staged, path.join(dir, name))
    }
    const rec = await this.o.library.save({
      formrec: 1, id, title, summary: `Recorded from ${meta.host} with the FormREC recorder SDK (${app.name}).`, source: 'person',
      createdAt: meta.startedAt, mode: meta.kind === 'camera' ? 'camera' : 'screen', video: name, durationMs: Math.round(body.durationMs), chapters: [],
    })
    await writeSidecar(this.o.library, id, 'share', ShareSchema, share)
    const files = {
      [name]: { sha256, bytes: meta.bytes },
      'recording.json': await entryOf(path.join(dir, 'recording.json')),
      'share.json': await entryOf(path.join(dir, 'share.json')),
    }
    await atomicWrite(path.join(dir, 'relay-manifest.json'), `${JSON.stringify({ id, shareId, publishedBy: `sdk:${app.id}`, publishedAt: now.toISOString(), files }, null, 2)}\n`)
    const index = (await readFeatureJson(this.o.dataDir, 'share', 'index', IndexSchema))?.shares ?? {}
    await writeFeatureJson(this.o.dataDir, 'share', 'index', IndexSchema, { shares: { ...index, [shareId]: id } })
    await rm(this.staging(id), { recursive: true, force: true })
    await this.o.journal.append(id, [{ type: 'sdk-recording', appId: app.id, appName: app.name, origin: meta.host, guest: s.guest, recording: { title, summary: rec.summary, createdAt: rec.createdAt, mode: rec.mode, video: name, durationMs: rec.durationMs }, share }])
    this.o.library.events.emit('saved', rec)
    this.o.announceShared(id)
    const base = this.o.origin()
    const embedUrl = `${base}/e/${shareId}`
    return {
      id, shareId, title, durationMs: rec.durationMs, shareUrl: `${base}/v/${shareId}`, embedUrl,
      html: `<iframe src="${embedUrl}" width="640" height="360" frameborder="0" allowfullscreen></iframe>`,
    }
  }

  // ---- routes ----

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'sdk') return false
    const method = req.method ?? 'GET'
    try {
      if (parts[1] === 'v1') {
        await this.v1(req, res, parts.slice(2), method)
        return true
      }
      if (method !== 'GET' && method !== 'HEAD') throw new SdkError(405, 'method not allowed')
      if (parts.length === 2 && parts[1] === 'record') return await this.page(req, res, url)
      const file = parts.length === 2 && Object.hasOwn(FILES, parts[1]!) ? FILES[parts[1]!] : undefined
      if (!file) throw new SdkError(404, 'not found')
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      await sendFile(req, res, path.join(this.o.webDir, file.file), file.type)
      return true
    } catch (error) {
      this.fail(res, error)
      return true
    }
  }

  /** The hosted recorder: only for a Standard app, and only embeddable by the app's own origins. */
  private async page(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const app = (await this.apps()).find((a) => a.id === url.searchParams.get('app'))
    if (!app || app.mode !== 'standard') throw new SdkError(404, 'there is no hosted recorder for this app')
    const ancestors = app.origins.length ? app.origins.join(' ') : "'none'"
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors ${ancestors}`)
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    await sendFile(req, res, path.join(this.o.webDir, 'sdk-record.html'), 'text/html; charset=utf-8')
    return true
  }

  private cors(req: IncomingMessage, res: ServerResponse): void {
    const origin = this.callerOrigin(req)
    if (!origin) return
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }

  private async v1(req: IncomingMessage, res: ServerResponse, rest: string[], method: string): Promise<void> {
    if (method === 'OPTIONS') {
      // A preflight only asks whether the browser may send the request; every real call checks the origin against the
      // app (open, createSession), so a page that is not registered gets a readable "not allowed" instead of a blocked fetch.
      if (!this.callerOrigin(req)) throw new SdkError(403, 'the Origin header is required', 'bad-origin')
      this.cors(req, res)
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE')
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-FormRec-Sha256')
      res.setHeader('Access-Control-Max-Age', '600')
      res.writeHead(204).end()
      return
    }
    this.cors(req, res)
    const [a, id, sub, n] = rest
    if (a === 'session' && !id && method === 'POST') return json(res, 200, await this.createSession(req))
    if (a !== 'recordings') throw new SdkError(404, 'not found')
    const { session, app } = await this.open(req)
    if (!id && method === 'POST') return json(res, 201, await this.create(req, session, app))
    if (id && sub === 'chunks' && n !== undefined && method === 'PUT') return json(res, 200, await this.chunk(req, session, id, Number(n)))
    if (id && sub === 'complete' && method === 'POST') return json(res, 200, await this.complete(req, session, app, id))
    if (id && !sub && method === 'DELETE') {
      await this.locked(id, async () => {
        await this.meta(id, session)
        await rm(this.staging(id), { recursive: true, force: true })
      })
      return json(res, 200, { discarded: id })
    }
    throw new SdkError(404, 'not found')
  }

  private fail(res: ServerResponse, error: unknown): void {
    if (res.headersSent) return void res.destroy()
    if (error instanceof SdkError) return json(res, error.status, { error: error.message, code: error.code })
    json(res, 500, { error: 'something went wrong on the relay', code: 'error' })
  }
}

async function hashFile(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const part of plainStream(file)) h.update(part as Buffer)
  return h.digest('hex')
}

/** The hash and size of a small record as its plain bytes (a sealed file's own bytes differ). */
async function entryOf(file: string): Promise<{ sha256: string; bytes: number }> {
  const plain = await readBytes(file)
  return { sha256: createHash('sha256').update(plain).digest('hex'), bytes: plain.length }
}

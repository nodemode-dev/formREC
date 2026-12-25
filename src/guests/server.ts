/**
 * The guest listener: HTTPS on every interface (default port 8771), for
 * phones and computers on the same network. It serves the guest page and the
 * guest API and nothing else: no library, no recordings, no host controls.
 * Every API call but pairing needs a paired device's cookie, and a guest can
 * write only its own tracks in the room's current session.
 *   GET  /                              the guest page (and its scripts)
 *   POST /api/pair                      { code, name } -> device cookie
 *   GET  /api/room?status=              check in; { now, me, session }
 *   GET  /api/rtc?after=n | POST /api/rtc   signalling with the host
 *   POST /api/tracks?session=           { kind, mime, startedAt } -> own track
 *   POST /api/tracks/:t/chunks?session=&seq=n
 *   POST /api/tracks/:t/end?session=    { durationMs }
 *   /phone/...                          "Record from your phone": handed to src/features/phone/handler.ts
 *                                       (its own fixed files and routes, the same cookie and same-origin rules)
 */
import https from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { z } from 'zod'
import { sendJson } from '../server/http.js'
import { readJsonBody, sendFile, TYPES } from '../server/files.js'
import { seqOf, statusOf } from '../server/studio-routes.js'
import { EndTrackSchema, NewTrackSchema } from '../model/session.js'
import { SessionError, type Sessions } from '../store/sessions.js'
import { deviceCookie, tokenFromCookie, type Devices, type PublicDevice } from './devices.js'
import { loadTls } from './tls.js'
import type { Room } from './room.js'
import { handlePhone } from '../features/phone/handler.js'
import { attachPhoneHost } from '../features/phone/host.js'

export const DEFAULT_GUEST_PORT = 8771
const GUEST_FILES = new Set(['guest.js', 'dom.js', 'uploader.js', 'rtc.js', 'capture.js', 'app.css', 'views.css', 'styles/phone.css'])
const PairSchema = z.object({ code: z.string().min(6).max(12), name: z.string().max(60).default('Guest') })
const SignalSchema = z.object({ data: z.unknown() })

export interface GuestDeps {
  sessions: Sessions
  room: Room
  devices: Devices
  webDir: string
}

export interface GuestStatus {
  enabled: boolean
  port?: number
  addresses: string[]
  links: string[]
  fingerprint?: string
}

export class GuestListener {
  private server: https.Server | undefined
  private info: GuestStatus = { enabled: false, addresses: [], links: [] }

  constructor(
    private readonly deps: GuestDeps,
    private readonly options: { dataDir: string; port?: number; host?: string; addresses?: () => string[] },
  ) {
    attachPhoneHost(options.dataDir, { status: () => this.status(), devices: deps.devices })
  }

  status(): GuestStatus {
    return this.info
  }

  async start(): Promise<GuestStatus> {
    if (this.server) return this.info
    const tls = await loadTls(this.options.dataDir, this.options.addresses?.())
    const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Strict-Transport-Security', 'max-age=300')
      handleGuest(this.deps, req, res).catch((error: unknown) => {
        const status = statusOf(error)
        // Network callers never see internal messages (they can carry paths).
        if (!res.headersSent) sendJson(res, status, { error: status >= 500 ? 'something went wrong on the host' : (error as Error).message, ...(error instanceof SessionError ? error.extra : {}) })
        else res.destroy()
      })
    })
    server.requestTimeout = 120_000
    server.headersTimeout = 20_000
    server.keepAliveTimeout = 10_000
    server.maxConnections = 64
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port ?? DEFAULT_GUEST_PORT, this.options.host ?? '0.0.0.0', resolve)
    })
    const port = (server.address() as AddressInfo).port
    this.server = server
    this.info = { enabled: true, port, addresses: tls.addresses, links: tls.addresses.map((a) => `https://${a}:${port}/`), fingerprint: tls.fingerprint }
    return this.info
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.info = { enabled: false, addresses: [], links: [] }
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

async function handleGuest(deps: GuestDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'https://guest.invalid')
  const parts = url.pathname.split('/').filter(Boolean)
  const method = req.method ?? 'GET'
  if (parts[0] === 'phone') return handlePhone(deps, req, res, parts.slice(1), url)
  if (parts[0] !== 'api') return serveGuestPage(req, res, deps.webDir, parts)
  if (method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' })
  if (parts[1] === 'pair' && method === 'POST') return pair(deps, req, res)
  const device = await deps.devices.deviceFor(tokenFromCookie(req.headers.cookie))
  if (!device) return sendJson(res, 401, { error: 'pair this device first' })
  if (parts[1] === 'room' && method === 'GET') return roomState(deps, res, device, url)
  if (parts[1] === 'rtc') return rtc(deps, req, res, device, url, method)
  if (parts[1] === 'tracks' && method === 'POST') return tracks(deps, req, res, device, url, parts)
  return sendJson(res, 404, { error: 'no such route' })
}

/** Browsers send Origin on POST; it must be present and this listener's own. */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return false
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

async function serveGuestPage(req: IncomingMessage, res: ServerResponse, webDir: string, parts: string[]): Promise<void> {
  const name = parts.length === 0 ? 'guest.html' : parts.join('/')
  if (req.method !== 'GET' || (name !== 'guest.html' && !GUEST_FILES.has(name))) return sendJson(res, 404, { error: 'not found' })
  res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=()')
  res.setHeader('Referrer-Policy', 'no-referrer')
  return sendFile(req, res, path.join(webDir, name), TYPES[path.extname(name)] ?? 'application/octet-stream')
}

async function pair(deps: GuestDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { code, name } = PairSchema.parse(await readJsonBody(req, 4096))
  const { device, token } = await deps.devices.pair(code, name, req.socket.remoteAddress ?? 'unknown')
  res.setHeader('Set-Cookie', deviceCookie(token))
  return sendJson(res, 201, { device })
}

async function roomState(deps: GuestDeps, res: ServerResponse, device: PublicDevice, url: URL): Promise<void> {
  deps.room.checkIn(device.id, device.name, url.searchParams.get('status') ?? undefined)
  const id = deps.room.session
  const session = id ? await deps.sessions.get(id).catch(() => undefined) : undefined
  return sendJson(res, 200, {
    now: deps.sessions.now(),
    me: { id: device.id, name: device.name },
    session: session ? { id: session.id, title: session.title, mode: session.mode, state: session.state, take: session.take } : null,
  })
}

async function rtc(deps: GuestDeps, req: IncomingMessage, res: ServerResponse, device: PublicDevice, url: URL, method: string): Promise<void> {
  if (method === 'GET') return sendJson(res, 200, { signals: deps.room.receive(device.id, Number(url.searchParams.get('after') ?? 0) || 0) })
  const { data } = SignalSchema.parse(await readJsonBody(req, 64 * 1024))
  return sendJson(res, 200, deps.room.send(device.id, 'host', data))
}

/** Guests write only into the room's current session, and only their own tracks. */
async function tracks(deps: GuestDeps, req: IncomingMessage, res: ServerResponse, device: PublicDevice, url: URL, parts: string[]): Promise<void> {
  const sessionId = url.searchParams.get('session') ?? ''
  if (!sessionId || sessionId !== deps.room.session) throw new SessionError(409, 'that is not the session the host is recording', { final: true })
  const [, , trackId, action] = parts
  const owner = device.id
  deps.room.checkIn(device.id, device.name)
  if (!trackId) {
    const input = NewTrackSchema.parse(await readJsonBody(req, 4096))
    const track = await deps.sessions.addTrack(sessionId, { ...input, id: `g${device.id}-${input.kind}`, person: device.name, host: false, owner })
    return sendJson(res, 201, track)
  }
  if (action === 'chunks') return sendJson(res, 200, await deps.sessions.appendChunk(sessionId, trackId, owner, seqOf(url), req))
  if (action === 'end') {
    const { durationMs } = EndTrackSchema.parse(await readJsonBody(req, 4096))
    return sendJson(res, 200, await deps.sessions.endTrack(sessionId, trackId, owner, durationMs))
  }
  return sendJson(res, 404, { error: 'no such route' })
}

/**
 * "Record from your phone": the routes the guest listener hands over for the fixed prefix /phone/ (see the hook in
 * src/guests/server.ts). Same rules as the guest page: HTTPS on this network only, a fixed list of files, the paired
 * device's cookie (pairing itself is the guest listener's POST /api/pair), same-origin POSTs, and a phone writes only
 * the takes it started. A phone records on its own: its take is a studio session of its own, not the host's room.
 *   GET  /phone/                               the phone page
 *   GET  /phone/<file>                         its scripts and icons (PAGE_FILES), the manifest
 *   GET  /phone/api/me                         { device, now, takes } or 401
 *   POST /phone/api/takes                      { mode, title? } -> a started take
 *   GET  /phone/api/takes/:id                  { now, state, tracks: [{ id, chunks, bytes, ended }] } (to resume)
 *   POST /phone/api/takes/:id/control          { action: pause | resume | stop }
 *   POST /phone/api/takes/:id/tracks           { kind, mime, startedAt, nonce } -> own track
 *   POST /phone/api/takes/:id/tracks/:t/chunks ?seq=n, body = WebM bytes
 *   POST /phone/api/takes/:id/tracks/:t/end    { durationMs }
 *   POST /phone/api/takes/:id/save             { title, summary? } -> { id, title, durationMs }
 *   POST /phone/api/takes/:id/discard          remove the unsaved take
 *   /phone/api/native/uploads...               the native iOS and Android apps' MP4 upload (native.ts, apps/mobile-api.md)
 *   GET  /phone/sw.js                          the service worker (shell cache, queued uploads replayed), scope /phone/
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody, sendFile, TYPES } from '../../server/files.js'
import { EndTrackSchema, MAX_TAKE_MS, NewTrackSchema, StudioModeSchema } from '../../model/session.js'
import { PersonRecordingSchema } from '../../model/person.js'
import { CHUNK_LIMIT, SessionError, type Sessions } from '../../store/sessions.js'
import { finishSession, takeDurationMs } from '../../studio/finish.js'
import { writeSidecar } from '../store.js'
import { tokenFromCookie, type Devices } from '../../guests/devices.js'
import { OPEN_TAKES, PhoneTakes } from './takes.js'
import { CompleteNativeSchema, NativeUploads, NewNativeSchema } from './native.js'

export interface PhoneDeps {
  sessions: Sessions
  devices: Devices
  webDir: string
}

/** The only files the phone page loads from /phone/: built client modules and the home screen icons. */
export const PAGE_FILES: Readonly<Record<string, string>> = {
  '': 'phone.html',
  'phone.js': 'phone.js',
  'phone-upload.js': 'phone-upload.js',
  'phone-queue.js': 'phone-queue.js',
  'phone-install.js': 'phone-install.js',
  'phone-send.js': 'phone-send.js',
  'sw.js': 'phone-sw.js',
  'dom.js': 'dom.js',
  'icon-192.png': 'brand/phone-icon-192.png',
  'icon-512.png': 'brand/phone-icon-512.png',
  'icon-maskable-512.png': 'brand/phone-icon-maskable-512.png',
  'apple-touch-icon.png': 'brand/phone-apple-touch-180.png',
}

/** The web app manifest, so a phone can add FormRec to its home screen. */
export const MANIFEST = {
  name: 'FormREC phone',
  short_name: 'FormREC',
  description: 'Record from this phone into FormREC on your computer, over your own network.',
  id: '/phone/',
  start_url: '/phone/',
  scope: '/phone/',
  display: 'standalone',
  orientation: 'any',
  categories: ['productivity', 'utilities'],
  background_color: '#111113',
  theme_color: '#111113',
  icons: [
    { src: '/phone/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/phone/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/phone/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}

/** Which sources each mode records. */
const KINDS: Record<z.infer<typeof StudioModeSchema>, readonly string[]> = {
  camera: ['camera', 'mic'],
  audio: ['mic'],
  screen: ['screen', 'mic'],
}

const NewTakeSchema = z.object({ mode: StudioModeSchema, title: z.string().trim().min(1).max(200).optional() })
const ControlSchema = z.object({ action: z.enum(['pause', 'resume', 'stop']) })
const SaveSchema = z.object({ title: z.string().trim().min(1).max(200), summary: z.string().max(4000).default('') })
const TAKE_ID = /^[a-z0-9][a-z0-9-]{0,120}$/

const stores = new Map<string, PhoneTakes>()
function takesFor(dataDir: string): PhoneTakes {
  const key = path.resolve(dataDir)
  let store = stores.get(key)
  if (!store) {
    store = new PhoneTakes(key)
    stores.set(key, store)
  }
  return store
}

/** Browsers send Origin on POST; it must be present and this listener's own. */
function sameOrigin(req: IncomingMessage): boolean {
  try {
    return Boolean(req.headers.origin) && new URL(req.headers.origin!).host === req.headers.host
  } catch {
    return false
  }
}

/** Answer a request under /phone/. `parts` is the path after "phone", split on "/". */
export async function handlePhone(deps: PhoneDeps, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
  const method = req.method ?? 'GET'
  if (parts[0] !== 'api') return servePage(deps, req, res, parts)
  if (method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' })
  const device = await deps.devices.deviceFor(tokenFromCookie(req.headers.cookie))
  if (!device) return sendJson(res, 401, { error: 'pair this phone first' })
  const takes = takesFor(deps.sessions.library.dataDir)
  const [, what, id, sub, trackId, action] = parts
  if (what === 'me' && method === 'GET' && !id) {
    const own = await takes.ofDevice(device.id)
    const states = await Promise.all(own.map(async (t) => {
      const s = await deps.sessions.get(t.id).catch(() => undefined)
      return s ? { id: s.id, title: s.title, mode: s.mode, state: s.state, createdAt: s.createdAt } : undefined
    }))
    return sendJson(res, 200, { device: { id: device.id, name: device.name }, now: deps.sessions.now(), takes: states.filter(Boolean) })
  }
  if (what === 'native') return handleNative(deps, req, res, device, parts.slice(2), url)
  if (what !== 'takes') return sendJson(res, 404, { error: 'no such route' })
  if (!id) {
    if (method !== 'POST') return sendJson(res, 404, { error: 'no such route' })
    const input = NewTakeSchema.parse(await readJsonBody(req, 4096))
    if ((await takes.ofDevice(device.id)).length >= OPEN_TAKES) throw new SessionError(429, `save or discard your earlier takes first (a phone may keep ${OPEN_TAKES} unsaved)`)
    const created = await deps.sessions.create(input.title ?? `Phone recording by ${device.name}`, input.mode)
    await takes.add({ id: created.id, device: device.id, created: created.createdAt })
    const started = await deps.sessions.control(created.id, 'start')
    return sendJson(res, 201, { id: started.id, mode: started.mode, state: started.state, now: deps.sessions.now() })
  }
  // A take this phone did not start does not exist, as far as this phone can tell.
  if (!TAKE_ID.test(id) || !(await takes.owns(device.id, id))) return sendJson(res, 404, { error: 'no such take' })
  if (!sub && method === 'GET') {
    const s = await deps.sessions.get(id)
    return sendJson(res, 200, {
      id: s.id, mode: s.mode, state: s.state, now: deps.sessions.now(),
      tracks: s.tracks.map((t) => ({ id: t.id, kind: t.kind, chunks: t.chunks, bytes: t.bytes, ended: t.ended, nonce: t.nonce })),
    })
  }
  if (method !== 'POST') return sendJson(res, 404, { error: 'no such route' })
  if (sub === 'control' && !trackId) {
    const { action: what2 } = ControlSchema.parse(await readJsonBody(req, 4096))
    const s = await deps.sessions.control(id, what2)
    return sendJson(res, 200, { id: s.id, state: s.state, now: deps.sessions.now() })
  }
  if (sub === 'tracks' && !trackId) {
    const input = NewTrackSchema.parse(await readJsonBody(req, 4096))
    const session = await deps.sessions.get(id)
    if (!KINDS[session.mode].includes(input.kind)) throw new SessionError(400, `a ${session.mode} take has no ${input.kind} track`)
    const track = await deps.sessions.addTrack(id, { ...input, id: `phone-${input.kind}`, person: device.name, host: true, owner: device.id })
    return sendJson(res, 201, { id: track.id, chunks: track.chunks })
  }
  if (sub === 'tracks' && trackId && action === 'chunks') return sendJson(res, 200, await deps.sessions.appendChunk(id, trackId, device.id, seqOf(url), req))
  if (sub === 'tracks' && trackId && action === 'end') {
    const { durationMs } = EndTrackSchema.parse(await readJsonBody(req, 4096))
    const t = await deps.sessions.endTrack(id, trackId, device.id, durationMs)
    return sendJson(res, 200, { id: t.id, ended: t.ended })
  }
  if (sub === 'save' && !trackId) return save(deps, takes, req, res, id, device)
  if (sub === 'discard' && !trackId) {
    const s = await deps.sessions.get(id)
    if (s.state === 'saving' || s.state === 'saved') throw new SessionError(409, 'this take is saved')
    await deps.sessions.library.remove(id)
    await takes.remove(id)
    return sendJson(res, 200, { discarded: id })
  }
  return sendJson(res, 404, { error: 'no such route' })
}

async function save(deps: PhoneDeps, takes: PhoneTakes, req: IncomingMessage, res: ServerResponse, id: string, device: { id: string; name: string }): Promise<void> {
  const { title, summary } = SaveSchema.parse(await readJsonBody(req, 16 * 1024))
  const { sessions } = deps
  let session = await sessions.get(id)
  if (session.state === 'recording' || session.state === 'paused') session = await sessions.control(id, 'stop')
  session = await sessions.beginSave(id)
  const details = PersonRecordingSchema.parse({ title, summary, durationMs: Math.min(takeDurationMs(session, sessions.now()), MAX_TAKE_MS), marks: [] })
  let recording
  try {
    recording = await finishSession({ session, details, library: sessions.library, codebase: {}, now: sessions.now() })
  } catch (error) {
    await sessions.abandonSave(id)
    throw error
  }
  await sessions.markSaved(id)
  await takes.remove(id)
  await writeSidecar(sessions.library, id, 'phone', PhoneSidecarSchema, { device: device.id, name: device.name, savedAt: new Date(sessions.now()).toISOString() })
  return sendJson(res, 200, { id: recording.id, title: recording.title, durationMs: recording.durationMs, tracks: (recording.tracks ?? []).map((t) => t.id) })
}

/** <recording>/phone.json: which paired phone recorded it (`source` is set for a native app's upload). */
export const PhoneSidecarSchema = z.object({ device: z.string(), name: z.string(), savedAt: z.string(), source: z.string().optional() })

const nativeStores = new Map<string, NativeUploads>()
function nativeFor(deps: PhoneDeps): NativeUploads {
  const key = path.resolve(deps.sessions.library.dataDir)
  let store = nativeStores.get(key)
  if (!store) {
    store = new NativeUploads(deps.sessions.library, key)
    nativeStores.set(key, store)
  }
  return store
}

/** The native apps' upload routes; `parts` is what follows /phone/api/native. */
async function handleNative(deps: PhoneDeps, req: IncomingMessage, res: ServerResponse, device: { id: string; name: string }, parts: string[], url: URL): Promise<void> {
  const method = req.method ?? 'GET'
  const uploads = nativeFor(deps)
  const now = new Date(deps.sessions.now())
  const [what, id, action] = parts
  if (what !== 'uploads') return sendJson(res, 404, { error: 'no such route' })
  if (!id) {
    if (method !== 'POST') return sendJson(res, 404, { error: 'no such route' })
    const meta = await uploads.create(device, NewNativeSchema.parse(await readJsonBody(req, 4096)), now)
    return sendJson(res, 201, { id: meta.id, next: 0, chunkLimit: CHUNK_LIMIT, now: deps.sessions.now() })
  }
  if (!action && method === 'GET') {
    const meta = await uploads.get(device.id, id)
    return sendJson(res, 200, { id: meta.id, state: meta.recording ? 'complete' : 'receiving', next: meta.chunks, bytes: meta.bytes, ...(meta.recording ? { recording: meta.recording } : {}) })
  }
  if (method !== 'POST') return sendJson(res, 404, { error: 'no such route' })
  if (action === 'chunks') return sendJson(res, 200, await uploads.append(device.id, id, seqOf(url), req))
  if (action === 'complete') {
    const input = CompleteNativeSchema.parse(await readJsonBody(req, 4096))
    const recording = await uploads.complete(device.id, id, input, now)
    await writeSidecar(deps.sessions.library, recording.id, 'phone', PhoneSidecarSchema, { device: device.id, name: device.name, savedAt: now.toISOString(), source: 'native' })
    return sendJson(res, 200, recording)
  }
  if (action === 'discard') {
    await uploads.discard(device.id, id)
    return sendJson(res, 200, { discarded: id })
  }
  return sendJson(res, 404, { error: 'no such route' })
}

function seqOf(url: URL): number {
  const seq = Number(url.searchParams.get('seq'))
  if (!Number.isInteger(seq) || seq < 0) throw new SessionError(400, 'seq must be a whole number')
  return seq
}

async function servePage(deps: PhoneDeps, req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 404, { error: 'not found' })
  const name = parts.join('/')
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)')
  res.setHeader('Referrer-Policy', 'no-referrer')
  if (name === 'manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' }).end(JSON.stringify(MANIFEST))
    return
  }
  const file = Object.hasOwn(PAGE_FILES, name) ? PAGE_FILES[name] : undefined
  if (file === undefined) return sendJson(res, 404, { error: 'not found' })
  if (name === 'sw.js') res.setHeader('Service-Worker-Allowed', '/phone/')
  return sendFile(req, res, path.join(deps.webDir, file), TYPES[path.extname(file)] ?? 'application/octet-stream')
}

/**
 * The studio's routes on the loopback server (behind the run's token):
 *   POST   /api/sessions                      { title, mode } -> session (and the room follows it); 409 while another take records, or a guest still sends the last of one
 *   GET    /api/sessions/:id                { session, now, guests }
 *   POST   /api/sessions/:id/control          { action: start | pause | resume | stop }
 *   POST   /api/sessions/:id/tracks           { kind, mime, startedAt } -> the host's track
 *   POST   /api/sessions/:id/tracks/:t/chunks ?seq=n, body = WebM bytes
 *   POST   /api/sessions/:id/tracks/:t/end    { durationMs }
 *   POST   /api/sessions/:id/save             PersonRecording JSON -> recording (as long as the take and its tracks; the durationMs sent, up to 24 hours, does not set it)
 *   GET    /api/sessions?unsaved=1            { takes }: takes that never became recordings (crash recovery)
 *   POST   /api/sessions/:id/recover          { title?, summary? } -> recording (an unsaved take, closed at its last write)
 *   DELETE /api/sessions/:id[?cancel=1]       discard an unsaved take explicitly (cancel=1: the studio's own live take)
 *   POST   /api/sessions/:id/tracks?source=system  the computer's sound as its own track (host-system)
 *   POST   /api/sessions/:id/tracks?source=phone   a phone's sound as its own track (host-phone)
 *   GET    /api/rtc?after=n | POST /api/rtc   the host's signalling
 *   GET    /api/guests | PUT /api/guests      the guest listener: state, { enabled }
 *   POST   /api/guests/code                   a one-time pairing code
 *   DELETE /api/guests/devices/:id            forget a paired device
 *   POST   /api/recordings/:id/formcut        open the recording in FormCut
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { ApiRoutes } from './http.js'
import { sendJson } from './http.js'
import { readJsonBody } from './files.js'
import { EndTrackSchema, NewSessionSchema, NewTrackSchema } from '../model/session.js'
import { PersonRecordingSchema } from '../model/person.js'
import { SessionError, type Sessions } from '../store/sessions.js'
import { BadId } from '../store/library.js'
import { finishSession } from '../studio/finish.js'
import { recoverSession } from '../studio/recover.js'
import { codebaseContext } from '../anchors/codebase.js'
import { SignalError, type Room } from '../guests/room.js'
import type { GuestListener } from '../guests/server.js'
import { PairingError, type Devices } from '../guests/devices.js'
import { engineRpc, findEngine, HandoffError, openInFormcut } from '../handoff/formcut.js'

export interface StudioDeps {
  sessions: Sessions
  room: Room
  devices: Devices
  guests: GuestListener
  codebase?: { root: string; repoUrl?: string }
  formcut?: typeof openInFormcut
  engine?: () => Promise<string>
}

const ControlSchema = z.object({ action: z.enum(['start', 'pause', 'resume', 'stop']) })
const SignalSchema = z.object({ to: z.string().min(1).max(40), data: z.unknown() })
const EnableSchema = z.object({ enabled: z.boolean() })
const RecoverSchema = z.object({ title: z.string().min(1).max(200).optional(), summary: z.string().max(4000).optional() })

export function studioRoutes(deps: StudioDeps): ApiRoutes {
  return async (req, res, parts, url) => {
    const [, kind] = parts
    const method = req.method ?? 'GET'
    try {
      if (kind === 'sessions') return await sessionRoute(deps, req, res, parts, url, method)
      if (kind === 'rtc') return await rtcRoute(deps, req, res, url, method)
      if (kind === 'guests') return await guestsRoute(deps, req, res, parts, method)
      if (kind === 'recordings' && parts[3] === 'formcut' && method === 'POST') return await formcutRoute(deps, res, parts[2]!)
      return false
    } catch (error) {
      sendJson(res, statusOf(error), { error: messageOf(error), ...(error instanceof SessionError ? error.extra : {}) })
      return true
    }
  }
}

export function statusOf(error: unknown): number {
  if (error instanceof SessionError || error instanceof PairingError || error instanceof SignalError) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  if (error instanceof HandoffError) return 502
  if (error instanceof BadId) return 404
  return 500
}

function messageOf(error: unknown): string {
  return error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') : (error as Error).message
}

/** Room for every mark a recording may hold, with its note at full length. */
const SAVE_LIMIT = 8 * 1024 * 1024

async function json<T>(req: IncomingMessage, schema: z.ZodType<T>, limit?: number): Promise<T> {
  return schema.parse(await readJsonBody(req, limit))
}

/** A studio still has this take in hand. A stopped one, or one whose save was cut off, waits for a decision, and one whose page is gone has nobody. */
function inStudio({ sessions, room }: StudioDeps, take: { id: string; state: string }): boolean {
  if (take.state === 'stopped' || (take.state === 'saving' && !sessions.savingNow(take.id))) return false
  return room.session === take.id && !room.hostGone
}

/**
 * How long a running take's window may be silent before the take is taken for abandoned (a crash, a closed tab). A
 * recording one sends chunks every two seconds; a paused one only asks, and a hidden page may do so once a minute.
 */
const HOST_GONE_MS = { recording: 15_000, paused: 75_000 }

/** Whether the take that has the room is recording or paused in a window that is still there: guests are writing to it. */
async function roomIsRecording({ sessions, room }: StudioDeps): Promise<boolean> {
  const held = room.session ? await sessions.get(room.session).catch(() => undefined) : undefined
  if ((held?.state !== 'recording' && held?.state !== 'paused') || room.hostGone) return false
  return room.hostSilentMs() < HOST_GONE_MS[held.state]
}

/** Whether a guest who is still here is sending the last of the stopped take that has the room. */
async function guestsSending({ sessions, room }: StudioDeps): Promise<boolean> {
  const held = room.session ? await sessions.get(room.session).catch(() => undefined) : undefined
  if (held?.state !== 'stopped') return false
  const here = new Set(room.guests().filter((g) => g.online).map((g) => g.id))
  return sessions.arriving({ ...held, tracks: held.tracks.filter((t) => !t.host && here.has(t.owner)) })
}

async function sessionRoute(deps: StudioDeps, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, method: string): Promise<boolean> {
  const [, , id, sub, trackId, action] = parts
  const { sessions, room } = deps
  if (!id && method === 'GET' && url.searchParams.get('unsaved') === '1') {
    // Takes that never became recordings (P-04); the room's live take is flagged live by its recent writes.
    const takes = await sessions.list()
    sendJson(res, 200, { takes: takes.map((t) => ({ ...t, live: t.live || inStudio(deps, t) })) })
    return true
  }
  if (id && !sub && method === 'DELETE') {
    const current = await sessions.get(id)
    if (inStudio(deps, current) && (current.state === 'recording' || current.state === 'paused') && url.searchParams.get('cancel') !== '1') {
      throw new SessionError(409, 'this take is recording; stop or cancel it in the studio first')
    }
    await sessions.discard(id)
    if (room.session === id) room.open(undefined)
    sendJson(res, 200, { discarded: id })
    return true
  }
  if (sub === 'recover' && method === 'POST') {
    const take = await sessions.get(id!)
    if (inStudio(deps, take)) throw new SessionError(409, 'this take is still open in the studio; stop it there first')
    if (room.session === id && (await sessions.arriving(take))) throw new SessionError(409, 'the last of this take is still arriving; try again in a moment')
    const input = await json(req, RecoverSchema)
    const codebase = deps.codebase ? await codebaseContext(deps.codebase, [deps.codebase.root]) : {}
    const recording = await recoverSession(sessions, id!, input, codebase)
    if (room.session === id) room.open(undefined)
    sendJson(res, 200, recording)
    return true
  }
  if (!id && method === 'POST') {
    const input = await json(req, NewSessionSchema)
    if (await roomIsRecording(deps)) {
      throw new SessionError(409, 'a take is recording in another FormREC window; stop or cancel it there first (if that window is gone, try again in a minute)')
    }
    if (await guestsSending(deps)) throw new SessionError(409, 'a guest is still sending the last of the take before this one; try again in a moment')
    const session = await sessions.create(input.title, input.mode)
    room.open(session.id)
    sendJson(res, 201, session)
    return true
  }
  if (!id) return false
  if (room.session === id) room.hostHere()
  if (!sub && method === 'GET') {
    sendJson(res, 200, { session: await sessions.get(id), now: sessions.now(), guests: room.session === id ? room.guests() : [] })
    return true
  }
  if (sub === 'control' && method === 'POST') {
    const { action: what } = await json(req, ControlSchema)
    const session = await sessions.control(id, what)
    // Two windows were ready, and the other one had the room: the guests follow the take that starts.
    if (what === 'start' && room.session !== id && !(await roomIsRecording(deps))) room.open(id)
    sendJson(res, 200, session)
    return true
  }
  if (sub === 'tracks' && !trackId && method === 'POST') {
    const input = await json(req, NewTrackSchema)
    // ?source=system: the computer's own sound (a call, a video), a microphone-kind track of its own (R1-29, R1-46).
    const system = url.searchParams.get('source') === 'system' && input.kind === 'mic'
    // ?source=phone: a phone's own sound (the phone feature's capture), apart from the microphone (issue #7).
    const phone = url.searchParams.get('source') === 'phone' && input.kind === 'mic'
    const track = await sessions.addTrack(id, {
      ...input,
      id: system ? 'host-system' : phone ? 'host-phone' : `host-${input.kind}`,
      person: system ? 'System audio' : phone ? 'Phone audio' : input.person ?? 'Host',
      host: true,
      owner: 'host',
    })
    sendJson(res, 201, track)
    return true
  }
  if (sub === 'tracks' && trackId && action === 'chunks' && method === 'POST') {
    sendJson(res, 200, await sessions.appendChunk(id, trackId, 'host', seqOf(url), req))
    return true
  }
  if (sub === 'tracks' && trackId && action === 'end' && method === 'POST') {
    const { durationMs } = await json(req, EndTrackSchema)
    sendJson(res, 200, await sessions.endTrack(id, trackId, 'host', durationMs))
    return true
  }
  if (sub === 'save' && method === 'POST') {
    const details = await json(req, PersonRecordingSchema, SAVE_LIMIT)
    const codebase = deps.codebase ? await codebaseContext(deps.codebase, [deps.codebase.root]) : {}
    const session = await sessions.beginSave(id)
    let recording
    try {
      recording = await finishSession({ session, details, library: sessions.library, codebase, now: sessions.now() })
    } catch (error) {
      await sessions.abandonSave(id)
      throw error
    }
    await sessions.markSaved(id)
    if (room.session === id) room.open(undefined)
    sendJson(res, 200, recording)
    return true
  }
  return false
}

export function seqOf(url: URL): number {
  const seq = Number(url.searchParams.get('seq'))
  if (!Number.isInteger(seq) || seq < 0) throw new SessionError(400, 'seq must be a whole number')
  return seq
}

async function rtcRoute(deps: StudioDeps, req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<boolean> {
  if (method === 'GET') {
    sendJson(res, 200, { now: deps.sessions.now(), signals: deps.room.receive('host', Number(url.searchParams.get('after') ?? 0) || 0) })
    return true
  }
  if (method === 'POST') {
    const { to, data } = await json(req, SignalSchema)
    sendJson(res, 200, deps.room.send('host', to, data))
    return true
  }
  return false
}

async function guestsRoute(deps: StudioDeps, req: IncomingMessage, res: ServerResponse, parts: string[], method: string): Promise<boolean> {
  const [, , sub, deviceId] = parts
  if (!sub && method === 'GET') {
    sendJson(res, 200, { ...deps.guests.status(), devices: await deps.devices.list(), here: deps.room.guests() })
    return true
  }
  if (!sub && method === 'PUT') {
    const { enabled } = await json(req, EnableSchema)
    if (enabled) await deps.guests.start()
    else {
      await deps.guests.stop()
      deps.room.forgetAll()
    }
    sendJson(res, 200, deps.guests.status())
    return true
  }
  if (sub === 'code' && method === 'POST') {
    if (!deps.guests.status().enabled) throw new SessionError(409, 'turn on guests first')
    sendJson(res, 201, deps.devices.newCode())
    return true
  }
  if (sub === 'devices' && deviceId && method === 'DELETE') {
    const removed = await deps.devices.remove(deviceId)
    deps.room.forget(deviceId)
    sendJson(res, removed ? 200 : 404, { removed })
    return true
  }
  return false
}

async function formcutRoute(deps: StudioDeps, res: ServerResponse, id: string): Promise<boolean> {
  const recording = await deps.sessions.library.get(id)
  if (!recording) throw new SessionError(404, `no recording ${id}`)
  const engine = await (deps.engine ?? findEngine)()
  const result = await (deps.formcut ?? openInFormcut)(recording, deps.sessions.library, engineRpc(engine))
  sendJson(res, 200, result)
  return true
}

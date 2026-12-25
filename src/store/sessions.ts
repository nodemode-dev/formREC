/**
 * Studio sessions: the take's state and its tracks, persisted beside the
 * track files in the recording's folder (session.json), so a session
 * survives a restart and becomes a recording when it is saved.
 */
import { appendFile, readdir, readFile, stat, truncate } from 'node:fs/promises'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { Transform, type Readable } from 'node:stream'
import { SessionSchema, type Session, type SessionTrack, type StudioMode } from '../model/session.js'
import type { TrackFormat } from '../model/recording.js'
import { atomicWrite, newId, type Library } from './library.js'

export const CHUNK_LIMIT = 16 * 1024 * 1024
/** What one guest may send into one session, all tracks together. */
export const GUEST_LIMIT = 6 * 1024 * 1024 * 1024
/** Requests waiting on one track before more are refused. */
export const MAX_WAITING = 6
/** Tracks one guest may register in a session (three sources, a couple of reloads each). */
export const GUEST_TRACKS = 9
/** Track slots only the host may use. */
export const HOST_RESERVED = 6
export const TRACK_LIMIT = 16 * 1024 * 1024 * 1024
export const MAX_TRACKS = 48

/**
 * What happens to takes, for features that follow a take while it records (live streaming): a take was started,
 * paused, resumed or stopped, and a chunk was stored. Listeners must not throw and never slow a write: they only note.
 * `root` is the library folder the take lives in, so an app listens only to its own takes.
 */
export interface TakeEvents {
  control: [event: { root: string; id: string; action: 'start' | 'pause' | 'resume' | 'stop' }]
  chunk: [event: { root: string; id: string; trackId: string }]
}
export const takeEvents = new EventEmitter<TakeEvents>()

export class SessionError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message)
  }
}

/** Where a moment on the server clock falls on the take's timeline, paused time left out. */
export function takeTime(take: NonNullable<Session['take']>, at: number): number {
  const inPause = take.pausedAt !== undefined && at > take.pausedAt ? at - take.pausedAt : 0
  return Math.max(0, at - take.startedAt - take.pausedMs - inPause)
}

export type ChunkResult = { accepted: boolean; next: number; bytes: number }

/** The takes this process is saving now, by file. A take left 'saving' and not here was cut off by a crash. */
const saving = new Set<string>()

/** A take written to within this long may still be live in an open studio. */
export const LIVE_MS = 2 * 60 * 1000

/** An unsaved take, as the recovery list shows it. */
export interface UnsavedTake {
  id: string
  title: string
  mode: StudioMode
  createdAt: string
  state: Session['state']
  tracks: { id: string; kind: SessionTrack['kind']; person: string; bytes: number; ended: boolean }[]
  bytes: number
  durationMs: number
  touchedAt: number
  live: boolean
  recoverable: boolean
}

/** How long a take ran, up to its last write when it never stopped. */
export function estimateDuration(session: Session, touchedAt: number): number {
  const take = session.take
  if (!take) return 0
  const end = take.stoppedAt ?? Math.max(take.startedAt, touchedAt)
  const paused = take.pausedMs + (take.pausedAt !== undefined && take.stoppedAt === undefined ? Math.max(0, end - take.pausedAt) : 0)
  return Math.max(0, end - take.startedAt - paused)
}

export class Sessions {
  /** Writes to one track are serialised so chunks land in order. */
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly waiting = new Map<string, number>()

  constructor(readonly library: Library, private readonly clock: () => number = Date.now) {}

  now(): number {
    return this.clock()
  }

  async create(title: string, mode: StudioMode): Promise<Session> {
    const id = newId(title, new Date(this.clock()))
    await this.library.prepare(id)
    const session: Session = { formrec: 1, id, title, mode, createdAt: new Date(this.clock()).toISOString(), state: 'ready', tracks: [] }
    return this.write(session)
  }

  async get(id: string): Promise<Session> {
    const file = this.file(id)
    const text = await readFile(file, 'utf8').catch(() => {
      throw new SessionError(404, `no session ${id}`)
    })
    return SessionSchema.parse(JSON.parse(text))
  }

  /** Start, pause, resume or stop the take. */
  async control(id: string, action: 'start' | 'pause' | 'resume' | 'stop'): Promise<Session> {
    const changed = await this.change(id, action)
    takeEvents.emit('control', { root: this.library.root, id, action })
    return changed
  }

  private async change(id: string, action: 'start' | 'pause' | 'resume' | 'stop'): Promise<Session> {
    return this.update(id, (s) => {
      const now = this.clock()
      if (action === 'start') {
        if (s.state !== 'ready') throw new SessionError(409, 'this session has already been recorded')
        return { ...s, state: 'recording', take: { startedAt: now, pausedMs: 0, pauses: [] } }
      }
      if (!s.take || s.state === 'stopped' || s.state === 'saved' || s.state === 'ready') {
        throw new SessionError(409, `cannot ${action}: the take is ${s.state}`)
      }
      if (action === 'pause') {
        return s.state === 'paused' ? s : { ...s, state: 'paused', take: { ...s.take, pausedAt: now } }
      }
      const length = s.take.pausedAt !== undefined ? now - s.take.pausedAt : 0
      const pauses = s.take.pausedAt !== undefined
        ? [...s.take.pauses, { atMs: s.take.pausedAt - s.take.startedAt - s.take.pausedMs, lengthMs: length }]
        : s.take.pauses
      const take = { startedAt: s.take.startedAt, pausedMs: s.take.pausedMs + length, pauses }
      return action === 'resume'
        ? { ...s, state: 'recording', take }
        : { ...s, state: 'stopped', take: { ...take, stoppedAt: now } }
    })
  }

  /**
   * Register a track. Its id is the owner's prefix and the source kind; a
   * second recording of the same source (a guest who reloaded mid-take) gets
   * its own track (-2, -3, ...) rather than being appended to the first.
   */
  async addTrack(id: string, input: Omit<SessionTrack, 'chunks' | 'bytes' | 'ended' | 'takeOffsetMs' | 'format'>): Promise<SessionTrack> {
    const track = { ...input, format: formatOfMime(input.mime) }
    let added: SessionTrack | undefined
    await this.update(id, (s) => {
      if (s.state !== 'recording' && s.state !== 'paused') throw new SessionError(409, 'the take is not recording')
      const retried = track.nonce ? s.tracks.find((t) => t.owner === track.owner && t.nonce === track.nonce) : undefined
      if (retried) {
        added = retried
        return s
      }
      const clash = s.tracks.find((t) => t.id === track.id)
      if (clash && clash.owner !== track.owner) throw new SessionError(403, 'that track belongs to someone else')
      if (s.tracks.length >= MAX_TRACKS) throw new SessionError(409, 'this session has as many tracks as it can hold')
      if (track.owner !== 'host') {
        if (s.tracks.filter((t) => t.owner === track.owner).length >= GUEST_TRACKS) throw new SessionError(429, 'this guest has as many tracks as it may have')
        if (s.tracks.filter((t) => t.owner !== 'host').length >= MAX_TRACKS - HOST_RESERVED) throw new SessionError(409, 'the guests have used every track this session allows')
      }
      let trackId = track.id
      for (let n = 2; s.tracks.some((t) => t.id === trackId); n += 1) trackId = `${track.id}-${n}`
      added = { ...track, id: trackId, takeOffsetMs: takeTime(s.take!, track.startedAt), chunks: 0, bytes: 0, ended: false }
      return { ...s, tracks: [...s.tracks, added] }
    })
    return added!
  }

  /**
   * Start saving: only a stopped take, only once. Writes stop being accepted,
   * and the ones already running finish before this resolves.
   */
  async beginSave(id: string): Promise<Session> {
    let begun = false
    const session = await this.update(id, (s) => {
      if (s.state !== 'stopped') throw new SessionError(409, s.state === 'saving' || s.state === 'saved' ? 'this session is already being saved' : `stop the take before saving (it is ${s.state})`)
      begun = true
      saving.add(this.file(id))
      return { ...s, state: 'saving' }
    }).catch((error: unknown) => {
      if (begun) saving.delete(this.file(id))
      throw error
    })
    const writes = [...this.locks].filter(([key]) => key.startsWith(`${id}/`) && key !== `${id}/session`).map(([, p]) => p.catch(() => undefined))
    await Promise.all(writes)
    return session
  }

  savingNow(id: string): boolean {
    return saving.has(this.file(id))
  }

  /** Back to stopped, when saving failed. */
  async abandonSave(id: string): Promise<Session> {
    return this.update(id, (s) => (s.state === 'saving' ? { ...s, state: 'stopped' } : s)).finally(() => saving.delete(this.file(id)))
  }

  /**
   * Append chunk seq to a track. Chunks must arrive in order: a repeat of
   * one already stored is accepted without writing (a retried upload), a gap
   * is refused with the number expected.
   */
  appendChunk(id: string, trackId: string, owner: string, seq: number, body: Readable): Promise<ChunkResult> {
    const key = writeKey(id, trackId, owner)
    const waiting = this.waiting.get(key) ?? 0
    if (waiting >= MAX_WAITING) {
      body.resume()
      return Promise.reject(new SessionError(429, 'too many chunks in flight for this track'))
    }
    this.waiting.set(key, waiting + 1)
    const done = (): void => {
      const left = (this.waiting.get(key) ?? 1) - 1
      if (left <= 0) this.waiting.delete(key)
      else this.waiting.set(key, left)
    }
    return this.serial(key, async () => {
      const session = await this.get(id)
      writable(session)
      const track = this.ownTrack(session, trackId, owner)
      if (seq < track.chunks) {
        body.resume()
        return { accepted: false, next: track.chunks, bytes: track.bytes }
      }
      if (seq > track.chunks) {
        body.resume()
        throw new SessionError(409, `expected chunk ${track.chunks}, got ${seq}`, { next: track.chunks })
      }
      if (track.ended) throw new SessionError(409, 'that track has ended', { final: true })
      const ownerBytes = session.tracks.filter((t) => t.owner === owner).reduce((n, t) => n + t.bytes, 0)
      const room = owner === 'host' ? TRACK_LIMIT - track.bytes : Math.min(TRACK_LIMIT - track.bytes, GUEST_LIMIT - ownerBytes)
      if (room <= 0) throw new SessionError(413, 'this track has reached its size limit')
      const written = await appendLimited(body, (format) => this.library.trackFile(id, trackId, format), track.format, Math.min(CHUNK_LIMIT, room), track.bytes)
      const updated = await this.update(id, (s) => ({
        ...s,
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, format: written.format, chunks: t.chunks + 1, bytes: t.bytes + written.size } : t)),
      }))
      const now = updated.tracks.find((t) => t.id === trackId)!
      takeEvents.emit('chunk', { root: this.library.root, id, trackId })
      return { accepted: true, next: now.chunks, bytes: now.bytes }
    }).finally(done)
  }

  async endTrack(id: string, trackId: string, owner: string, durationMs: number): Promise<SessionTrack> {
    return this.serial(writeKey(id, trackId, owner), async () => {
      const current = await this.get(id)
      writable(current)
      const track = this.ownTrack(current, trackId, owner)
      if (track.ended) return track
      const s = await this.update(id, (cur) => ({
        ...cur,
        tracks: cur.tracks.map((t) => (t.id === trackId ? { ...t, ended: true, durationMs } : t)),
      }))
      return s.tracks.find((t) => t.id === trackId)!
    })
  }

  async markSaved(id: string): Promise<Session> {
    return this.update(id, (s) => ({ ...s, state: 'saved' })).finally(() => saving.delete(this.file(id)))
  }

  /**
   * Every take that never became a recording (crash recovery, P-04): a folder with a session.json, no recording.json,
   * and a state other than saved. Newest first. `live` is true while the take was touched in the last LIVE_MS (it may
   * still be recording in an open studio); `recoverable` is true when at least one track holds bytes.
   */
  async list(): Promise<UnsavedTake[]> {
    const names = await readdir(this.library.root).catch(() => [] as string[])
    const takes: UnsavedTake[] = []
    for (const name of names) {
      let session: Session
      try {
        if (await this.library.exists(name)) continue
        session = await this.get(name)
      } catch {
        continue
      }
      if (session.state === 'saved') continue
      const touched = await this.touchedAt(session)
      const bytes = session.tracks.reduce((n, t) => n + t.bytes, 0)
      takes.push({
        id: session.id,
        title: session.title,
        mode: session.mode,
        createdAt: session.createdAt,
        state: session.state,
        tracks: session.tracks.filter((t) => t.bytes > 0).map((t) => ({ id: t.id, kind: t.kind, person: t.person, bytes: t.bytes, ended: t.ended })),
        bytes,
        durationMs: estimateDuration(session, touched),
        touchedAt: touched,
        live: this.clock() - touched < LIVE_MS && (session.state === 'recording' || session.state === 'paused' || session.state === 'ready'),
        recoverable: bytes > 0,
      })
    }
    return takes.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /**
   * A take left recording, paused or half saved by a crash is closed: stopped at the last moment anything was written,
   * every unended track given the length it reached. Tracks stay `ended: false`, so the recording marks them incomplete.
   */
  async closeForRecovery(id: string): Promise<Session> {
    const current = await this.get(id)
    if (await this.library.exists(id)) throw new SessionError(409, 'this take is already a saved recording')
    if (current.state === 'saved') throw new SessionError(409, 'this take is already saved')
    const touched = await this.touchedAt(current)
    if ((current.state === 'recording' || current.state === 'paused') && this.clock() - touched < LIVE_MS) {
      throw new SessionError(409, 'this take is still recording in the studio; stop it there first')
    }
    if (!current.take || current.tracks.every((t) => t.bytes === 0)) throw new SessionError(409, 'this take has nothing recorded to recover')
    return this.update(id, (s) => {
      const take = s.take!
      const stoppedAt = take.stoppedAt ?? Math.max(take.startedAt, touched)
      const pausedMs = take.pausedMs + (take.pausedAt !== undefined && take.stoppedAt === undefined ? Math.max(0, stoppedAt - take.pausedAt) : 0)
      const closed = { startedAt: take.startedAt, stoppedAt, pausedMs, pauses: take.pauses }
      const tracks = s.tracks.map((t) => (t.durationMs !== undefined ? t : { ...t, durationMs: Math.max(0, stoppedAt - t.startedAt - pausedMs) }))
      return { ...s, state: 'stopped', take: closed, tracks }
    })
  }

  /** A stopped take whose last chunks may still be on their way: a track has not ended, and it was written to, or the take stopped, moments ago. */
  async arriving(session: Session): Promise<boolean> {
    const open = session.tracks.filter((t) => !t.ended)
    if (open.length === 0 || session.take?.stoppedAt === undefined) return false
    const times = await Promise.all(open.map((t) => stat(this.library.trackFile(session.id, t.id, t.format)).then((s) => s.mtimeMs, () => 0)))
    return this.clock() - Math.max(session.take.stoppedAt, ...times) < LIVE_MS
  }

  /** Remove an unsaved take and its tracks, on an explicit request only. A saved recording is never removed here. */
  async discard(id: string): Promise<void> {
    const session = await this.get(id)
    if (await this.library.exists(id)) throw new SessionError(409, 'this take is a saved recording; delete it from the library instead')
    if (session.state === 'saving') throw new SessionError(409, 'this take is being saved')
    await this.library.remove(id)
  }

  /** The last moment anything of the take was written: session.json or a track file. */
  private async touchedAt(session: Session): Promise<number> {
    const files = [this.file(session.id), ...session.tracks.map((t) => this.library.trackFile(session.id, t.id, t.format))]
    const times = await Promise.all(files.map((f) => stat(f).then((s) => s.mtimeMs, () => 0)))
    return Math.round(Math.max(...times, Date.parse(session.createdAt) || 0))
  }

  private ownTrack(session: Session, trackId: string, owner: string): SessionTrack {
    const track = session.tracks.find((t) => t.id === trackId)
    if (!track) throw new SessionError(404, `no track ${trackId}`)
    if (track.owner !== owner) throw new SessionError(403, 'that track belongs to someone else')
    return track
  }

  private file(id: string): string {
    return path.join(this.library.folder(id), 'session.json')
  }

  private async update(id: string, change: (s: Session) => Session): Promise<Session> {
    return this.serial(`${id}/session`, async () => this.write(change(await this.get(id))))
  }

  private async write(session: Session): Promise<Session> {
    const valid = SessionSchema.parse(session)
    await atomicWrite(this.file(valid.id), `${JSON.stringify(valid, null, 2)}\n`)
    return valid
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve()
    const run = before.catch(() => undefined).then(work)
    const tail = run.catch(() => undefined)
    this.locks.set(key, tail)
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key)
    })
    return run
  }
}

/**
 * Writes are serialised per host track, and per guest across all its tracks,
 * so a guest's byte allowance is checked and spent in one step.
 */
function writeKey(id: string, trackId: string, owner: string): string {
  return owner === 'host' ? `${id}/${trackId}` : `${id}/guest/${owner}`
}

/**
 * Tracks take writes while the take runs and after it stops (the last chunks
 * are still arriving); a saved session, or one never started, takes none.
 */
function writable(session: Session): void {
  if (session.state === 'saved' || session.state === 'saving') throw new SessionError(409, 'this session is saved; nothing more can be added', { final: true })
  if (session.state === 'ready') throw new SessionError(409, 'the take has not started')
}

/** Every WebM (Matroska) file starts with the EBML magic. */
export const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])

/** A fragmented MP4 (what WebKit's MediaRecorder writes) starts with an ftyp box: size, then the type. */
export const FTYP = Buffer.from('ftyp')

/** The format a first chunk is in, or undefined when it is neither WebM nor MP4. */
export function sniffFormat(head: Buffer): TrackFormat | undefined {
  if (head.length >= 4 && head.subarray(0, 4).equals(EBML_MAGIC)) return 'webm'
  if (head.length >= 8 && head.subarray(4, 8).equals(FTYP)) return 'mp4'
  return undefined
}

/** The format a recorder's mime type announces; the first chunk has the last word. */
export function formatOfMime(mime: string): TrackFormat {
  return /^(video|audio)\/mp4/i.test(mime) ? 'mp4' : 'webm'
}

/**
 * Append body to the track's file, refusing more than limit bytes (nothing is appended then). The first chunk fixes the
 * track's format (WebM or MP4) and so its file name; every later chunk is appended to that file as it is.
 */
async function appendLimited(body: Readable, fileOf: (format: TrackFormat) => string, known: TrackFormat, limit: number, at: number): Promise<{ size: number; format: TrackFormat }> {
  const chunks: Buffer[] = []
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length
      if (size > limit) return done(new SessionError(413, `a chunk may be at most ${limit} bytes`))
      chunks.push(chunk)
      done()
    },
  })
  await pipeline(body, counter)
  if (size === 0) return { size: 0, format: known }
  const data = Buffer.concat(chunks)
  const format = at === 0 ? sniffFormat(data) : known
  if (!format) throw new SessionError(415, 'a track must be WebM or MP4')
  await appendAt(fileOf(format), data, at)
  return { size, format }
}

/**
 * Put data in the file from byte `at`, where the chunks already counted end. Whatever a write that failed left behind
 * there goes first, so a chunk sent again lands once, and a write cut short is an error with nothing kept of it.
 */
export async function appendAt(file: string, data: Buffer, at: number): Promise<void> {
  const size = await stat(file).then((s) => s.size, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return 0
    throw error
  })
  const start = Math.min(size, at)
  if (size > start) await truncate(file, start)
  try {
    await appendFile(file, data, { mode: 0o600 })
  } catch (error) {
    await truncate(file, start).catch(() => undefined)
    throw error
  }
}

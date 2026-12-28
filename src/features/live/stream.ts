/**
 * One live stream of one take. The take's tracks are read from their files as chunks arrive (the recording never waits
 * for this: it only appends, this only reads) and written to the pipes of one composing FFmpeg (compose.ts), whose
 * H.264 and AAC output is handed to one FFmpeg per destination that copies it to the RTMP(S) address. A destination
 * that refuses or drops is started again with a growing wait, on its own, and never touches the others, the feed or
 * the recording; a destination that cannot keep up loses pieces of the feed instead of holding it back.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, open, rm, stat, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Writable } from 'node:stream'
import type { Library } from '../../store/library.js'
import { takeEvents, takeTime, type Sessions } from '../../store/sessions.js'
import type { SessionTrack } from '../../model/session.js'
import type { Bubble } from '../edit/adapters.js'
import { compose, hasFeed, pickInputs, type LiveHeight } from './compose.js'
import { redact, type Destination } from './destinations.js'
import { entriesNow, type Entry } from './entry.js'
import { openForward, type Forward, type ForwardOptions } from './keyforward.js'
import { canDrawText, FeedRing, Joint, lastPicture, Packets, slateArgs } from './slate.js'
import { FeedClock } from './feedclock.js'

/**
 * A second consumer of the composed feed besides the destinations: it gets every whole MPEG-TS packet the feed carries
 * (the composed picture, or the slate while the take is paused). The live link's HLS writer is one (hls.ts).
 */
export interface FeedTap {
  write(chunk: Buffer): void
}

export type DestinationState = 'connecting' | 'live' | 'reconnecting' | 'failed' | 'stopped'
export type StreamState = 'starting' | 'live' | 'reconnecting' | 'failed' | 'stopped'

export interface DestinationStatus {
  id: string
  name: string
  state: DestinationState
  /** Why it is not live (an FFmpeg error with the key and address removed); absent while live. */
  reason?: string
  secondsSent: number
  /** Failed tries in a row since it last stayed live. */
  attempts: number
}

export interface StreamStatus {
  sessionId: string
  state: StreamState
  reason?: string
  height: number
  startedAt: number
  destinations: DestinationStatus[]
}

export interface StreamDeps {
  ffmpeg: string
  library: Library
  sessions: Sessions
  sessionId: string
  destinations: Destination[]
  height: LiveHeight
  /** The effects layout of the take, read each time the feed is composed. */
  bubble(): Promise<Bubble>
  onStatus(status: StreamStatus): void
  /** How the key forwarder reaches an rtmps server (tests give their own certificate authority). */
  forward?: ForwardOptions
  /** Waits (ms) before a try after `attempt` failures; tests shorten it. */
  backoff?(attempt: number): number
  now?(): number
}

/** 1 s, 2 s, 4 s, ... up to 30 s. */
export const defaultBackoff = (attempt: number): number => Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1))
/** Tries that fail in a row before a destination is shown as failed (it still tries again every 30 s). */
export const FAILED_AFTER = 6
/** A destination that stayed live this long has recovered: its failures are forgotten. */
const STABLE_MS = 10_000
/** A stream started when the take has run longer than this shows what happens now; one that starts with the take shows it from the first picture. */
const LATE_MS = 5000
/** A destination's input holds at most this much; beyond it the feed is dropped for that destination. */
const SEND_BUFFER = 4 * 1024 * 1024

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref())

/** The last line of FFmpeg's complaint, short and without the key or the address. */
export function reasonFrom(stderr: string, destinations: readonly Destination[]): string {
  const lines = redact(stderr, destinations).split('\n').map((l) => l.trim()).filter((l) => l !== '' && !/^(\[(?:mpegts|flv)\b.*(?:Packet corrupt|PES packet size|Non-monotonic|Application provided)|frame=|size=)/.test(l))
  const last = lines[lines.length - 1] ?? 'the connection closed'
  return last.replace(/^\[[^\]]+\]\s*/, '').slice(0, 200)
}

class Sender {
  state: DestinationState = 'connecting'
  reason: string | undefined
  attempts = 0
  private sentUs = 0
  private runUs = 0
  private liveAt = 0
  private proc: ChildProcess | undefined
  private timer: NodeJS.Timeout | undefined
  private stopping = false
  private launching = false
  private joined = false
  private exited: Promise<void> = Promise.resolve()

  constructor(readonly dest: Destination, private readonly all: readonly Destination[], private readonly deps: StreamDeps, private readonly changed: () => void) {}

  status(): DestinationStatus {
    return { id: this.dest.id, name: this.dest.name, state: this.state, ...(this.reason ? { reason: this.reason } : {}), secondsSent: Math.floor((this.sentUs + this.runUs) / 1e6), attempts: this.attempts }
  }

  start(): void {
    if (this.stopping || this.proc || this.launching) return
    this.launching = true
    void this.launch()
  }

  /** The key stays here: FFmpeg publishes to a loopback address that forwards to the real server (keyforward.ts). */
  private async launch(): Promise<void> {
    let forward: Forward
    try {
      forward = await openForward(this.dest, this.deps.forward)
    } catch (error) {
      this.launching = false
      this.failed(-1, `could not open the local forwarder: ${(error as Error).message}`)
      return
    }
    this.launching = false
    if (this.stopping) { forward.close(); return }
    this.spawnFfmpeg(forward)
  }

  private spawnFfmpeg(forward: Forward): void {
    const args = [
      '-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1',
      '-fflags', '+nobuffer', '-analyzeduration', '1000000', '-probesize', '500000',
      '-f', 'mpegts', '-i', 'pipe:0',
      '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', forward.url,
    ]
    const proc = spawn(this.deps.ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc = proc
    this.joined = false
    let err = ''
    let out = ''
    proc.stdin.on('error', () => undefined)
    proc.stderr.on('data', (b: Buffer) => { err = (err + b.toString('utf8')).slice(-4000) })
    proc.stdout.on('data', (b: Buffer) => {
      out += b.toString('utf8')
      const lines = out.split('\n')
      out = lines.pop() ?? ''
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line)
        if (m && Number(m[1]) > 0) this.progress(Number(m[1]))
      }
    })
    this.exited = new Promise<void>((resolve) => {
      proc.on('error', (e) => { err += `\n${e.message}` })
      proc.on('close', (code) => {
        forward.close()
        const why = forward.failure()
        if (why) err += `\n${why}`
        this.proc = undefined
        this.sentUs += this.runUs
        this.runUs = 0
        if (this.stopping) this.set('stopped')
        else this.failed(code ?? -1, err)
        resolve()
      })
    })
  }

  private progress(us: number): void {
    this.runUs = Math.max(this.runUs, us)
    if (this.state !== 'live') {
      this.liveAt = (this.deps.now ?? Date.now)()
      this.reason = undefined
      this.set('live')
    }
  }

  private failed(code: number, stderr: string): void {
    const now = (this.deps.now ?? Date.now)()
    const stayed = this.liveAt > 0 && now - this.liveAt >= STABLE_MS
    this.liveAt = 0
    this.attempts = stayed ? 1 : this.attempts + 1
    this.reason = reasonFrom(stderr, this.all) || `FFmpeg stopped (${code})`
    this.set(this.attempts >= FAILED_AFTER ? 'failed' : 'reconnecting')
    const wait = this.attempts >= FAILED_AFTER ? 30_000 : (this.deps.backoff ?? defaultBackoff)(this.attempts)
    this.timer = setTimeout(() => { this.timer = undefined; this.start() }, wait)
    this.timer.unref()
  }

  private set(state: DestinationState): void {
    if (this.state !== state) this.state = state
    this.changed()
  }

  /** Hand a piece of the feed over, or drop it: the destination is not connected, or cannot take more. A new connection begins with `join`. */
  write(chunk: Buffer, join: Buffer | undefined): void {
    const stdin = this.proc?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableLength > SEND_BUFFER) return
    const piece = this.joined ? chunk : join
    if (!piece) return
    this.joined = true
    stdin.write(piece)
  }

  /** Start the connection again now (the feed was restarted). */
  restart(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.start() }
    else this.proc?.kill('SIGKILL')
  }

  async stop(graceMs: number): Promise<void> {
    this.stopping = true
    if (this.timer) clearTimeout(this.timer)
    const proc = this.proc
    if (!proc) { this.set('stopped'); return }
    proc.stdin?.end()
    const kill = setTimeout(() => proc.kill('SIGKILL'), graceMs)
    await this.exited
    clearTimeout(kill)
  }
}

/** Copies a track's file to a pipe as it grows. From its start, or from an entry into it (entry.ts). */
class Pump {
  private offset: number
  private lead: Buffer | undefined
  private busy = false
  private again = false
  private handle: FileHandle | undefined
  private closed = false

  constructor(private readonly file: string, private readonly sink: Writable, entry: Entry | undefined) {
    this.offset = entry?.at ?? 0
    this.lead = entry?.lead
    sink.on('error', () => undefined)
  }

  async kick(): Promise<void> {
    if (this.busy) { this.again = true; return }
    this.busy = true
    try {
      do {
        this.again = false
        await this.step()
      } while (this.again && !this.closed)
    } catch {
      // The pipe or the file went away: the feed ends or restarts, this only stops reading.
    } finally {
      this.busy = false
    }
  }

  private async step(): Promise<void> {
    this.handle ??= await open(this.file, 'r')
    const size = (await this.handle.stat()).size
    if (this.lead) {
      const lead = this.lead
      this.lead = undefined
      await this.write(lead)
    }
    while (this.offset < size && !this.closed) {
      const buf = Buffer.alloc(Math.min(size - this.offset, 256 * 1024))
      const { bytesRead } = await this.handle.read(buf, 0, buf.length, this.offset)
      if (bytesRead === 0) return
      this.offset += bytesRead
      await this.write(buf.subarray(0, bytesRead))
    }
  }

  private async write(data: Buffer): Promise<void> {
    if (this.closed || this.sink.destroyed || !this.sink.writable) throw new Error('closed')
    if (!this.sink.write(data)) {
      await new Promise<void>((resolve) => {
        const done = (): void => { this.sink.off('drain', done); this.sink.off('close', done); resolve() }
        this.sink.once('drain', done)
        this.sink.once('close', done)
      })
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.handle?.close().catch(() => undefined)
  }
}

export class LiveStream {
  private state: StreamState = 'starting'
  private reason: string | undefined
  private readonly senders: Sender[]
  private readonly startedAt: number
  private child: ChildProcess | undefined
  private pumps: Pump[] = []
  private pumpTracks: SessionTrack[] = []
  private feedFailures = 0
  /** The feed itself cannot be made: nothing more is tried. */
  private fatal = false
  private stopping = false
  private running: Promise<void> | undefined
  private wake: (() => void) | undefined
  private readonly onChunk: (e: { root: string; id: string; trackId: string }) => void
  private readonly onControl: (e: { root: string; id: string; action: string }) => void
  private readonly taps = new Set<FeedTap>()
  /** The feed in whole packets, whoever made it (the composed picture or the slate). */
  private readonly packets = new Packets()
  private readonly ring = new FeedRing()
  private readonly joint = new Joint()
  /** The take is paused: the slate is the feed's producer, the composed picture has nothing to compose. */
  private paused = false
  /** The composing FFmpeg was stopped on purpose because of a pause: not a failure. */
  private pausing = false
  private resumeHold: (() => void) | undefined
  /** Keeps the timestamps growing whichever producer makes the feed (feedclock.ts). */
  private readonly clock = new FeedClock()

  constructor(private readonly deps: StreamDeps) {
    this.startedAt = (deps.now ?? Date.now)()
    this.senders = deps.destinations.map((d) => new Sender(d, deps.destinations, deps, () => this.changed()))
    this.onChunk = (e) => {
      if (e.root !== deps.library.root || e.id !== deps.sessionId) return
      this.pumps.forEach((p, i) => { if (this.pumpTracks[i]!.id === e.trackId) void p.kick() })
    }
    this.onControl = (e) => {
      if (e.root !== deps.library.root || e.id !== deps.sessionId) return
      if (e.action === 'pause') this.pause()
      else if (e.action === 'resume') this.resumeFeed()
    }
  }

  /** Give the feed to another consumer from now on (the live link turned on mid-take). */
  addTap(tap: FeedTap): void {
    this.taps.add(tap)
  }

  removeTap(tap: FeedTap): void {
    this.taps.delete(tap)
  }

  get destinationCount(): number {
    return this.senders.length
  }

  /** Send the feed to more destinations from now on (a stream that carried the live link alone, or whose destinations were stopped). */
  addDestinations(destinations: readonly Destination[]): void {
    if (this.stopping || this.fatal) return
    this.deps.destinations.push(...destinations)
    for (const dest of destinations) {
      const sender = new Sender(dest, this.deps.destinations, this.deps, () => this.changed())
      this.senders.push(sender)
      sender.start()
    }
    this.changed()
  }

  /** End every destination and go on composing: the feed stays for the taps (the live link), with one clock. */
  async stopDestinations(): Promise<void> {
    const gone = this.senders.splice(0)
    await Promise.all(gone.map((s) => s.stop(4000)))
    this.changed()
  }

  status(): StreamStatus {
    return { sessionId: this.deps.sessionId, state: this.state, ...(this.reason ? { reason: this.reason } : {}), height: this.deps.height, startedAt: this.startedAt, destinations: this.senders.map((s) => s.status()) }
  }

  get active(): boolean {
    return this.state !== 'stopped'
  }

  /** Begin; resolves at once, the stream runs on its own. */
  start(): void {
    takeEvents.on('chunk', this.onChunk)
    takeEvents.on('control', this.onControl)
    this.running = this.run().catch((error: Error) => {
      this.reason = redact(error.message, this.deps.destinations)
      this.fatal = true
      this.state = 'failed'
      this.changed()
      void Promise.all(this.senders.map((s) => s.stop(2000)))
    })
  }

  private changed(): void {
    if (!this.stopping && !this.fatal) {
      const states = this.senders.map((s) => s.state)
      if (states.some((s) => s === 'live')) { this.state = 'live'; this.reason = undefined }
      else if (states.length > 0 && states.every((s) => s === 'failed')) { this.state = 'failed'; this.reason = this.senders[0]?.reason }
      else if (states.some((s) => s === 'reconnecting' || s === 'failed')) { this.state = 'reconnecting'; this.reason = undefined }
    }
    this.deps.onStatus(this.status())
  }

  private async run(): Promise<void> {
    const { take } = await this.deps.sessions.get(this.deps.sessionId)
    const late = take !== undefined && takeTime(take, this.deps.sessions.now()) > LATE_MS
    const tracks = await this.waitForTracks()
    if (this.stopping) return
    if (!tracks) throw new Error('nothing was recorded to stream: no track sent anything in time')
    for (const s of this.senders) s.start()
    if ((await this.deps.sessions.get(this.deps.sessionId)).state === 'paused') this.paused = true
    await this.feed(late)
  }

  /** The host's tracks once they have bytes: the first one, a moment for the rest to register, then all that sent. */
  private async waitForTracks(): Promise<SessionTrack[] | undefined> {
    const deadline = Date.now() + 20_000
    let firstSeen = 0
    while (!this.stopping && Date.now() < deadline) {
      const session = await this.deps.sessions.get(this.deps.sessionId)
      const host = session.tracks.filter((t) => t.host)
      if (host.length > 0 && firstSeen === 0) firstSeen = Date.now()
      const ready = host.filter((t) => t.bytes > 0)
      if (host.length > 0 && Date.now() - firstSeen >= 1500 && ready.length === host.length) return ready
      if (host.length > 0 && Date.now() - firstSeen >= 12_000 && ready.length > 0) return ready
      await this.nap(250)
    }
    return undefined
  }

  /** Compose and send, again after a failure of the feed itself. */
  private async feed(resume: boolean): Promise<void> {
    while (!this.stopping) {
      if (this.paused) {
        await this.hold()
        if (this.stopping) return
        resume = true
      }
      const session = await this.deps.sessions.get(this.deps.sessionId)
      const entries = resume ? await entriesNow(session.tracks.filter((t) => t.host && t.bytes > 0), (t) => this.deps.library.trackFile(this.deps.sessionId, t.id, t.format)) : undefined
      if (entries?.size === 0) {
        await this.nap(500)
        continue
      }
      const start = entries ? Math.min(...[...entries.values()].map((e) => e.ms)) : 0
      const inputs = pickInputs(entries ? session.tracks.filter((t) => entries.has(t.id)).map((t) => ({ ...t, takeOffsetMs: entries.get(t.id)!.ms - start })) : session.tracks)
      if (!hasFeed(inputs)) throw new Error('nothing was recorded to stream')
      const bubble = await this.deps.bubble()
      // A stop that came while the layout was read must not be followed by a start: nothing would ever end that FFmpeg.
      if (this.stopping) return
      const made = compose(inputs, bubble, this.deps.height)
      const child = spawn(this.deps.ffmpeg, made.args, { stdio: ['pipe', 'pipe', 'pipe', ...made.pipes.map(() => 'pipe' as const)] })
      this.child = child
      this.packets.reset()
      this.clock.next()
      // A pause that came while the layout was read: this FFmpeg is not wanted, the slate is.
      if (this.paused) { this.pausing = true; child.kill('SIGKILL') }
      let err = ''
      child.stdin!.on('error', () => undefined)
      child.stderr!.on('data', (b: Buffer) => { err = (err + b.toString('utf8')).slice(-4000) })
      child.stdout!.on('data', (b: Buffer) => this.emit(b, true))
      const startedAt = Date.now()
      this.pumpTracks = made.pipes
      this.pumps = made.pipes.map((t, i) => new Pump(this.deps.library.trackFile(this.deps.sessionId, t.id, t.format), child.stdio[3 + i] as Writable, entries?.get(t.id)))
      const exit = new Promise<number>((resolve) => {
        child.on('error', (e) => { err += `\n${e.message}`; resolve(-1) })
        child.on('close', (code) => resolve(code ?? -1))
      })
      this.pumps.forEach((p) => void p.kick())
      const timer = setInterval(() => this.pumps.forEach((p) => void p.kick()), 1000)
      const code = await exit
      clearInterval(timer)
      await Promise.all(this.pumps.map((p) => p.close()))
      this.child = undefined
      if (this.stopping) return
      if (this.pausing) { this.pausing = false; resume = true; continue }
      this.feedFailures =Date.now() - startedAt >= STABLE_MS ? 1 : this.feedFailures + 1
      if (this.feedFailures >= FAILED_AFTER) throw new Error(`the picture could not be composed: ${reasonFrom(err, this.deps.destinations) || `FFmpeg stopped (${code})`}`)
      this.reason = 'the picture feed restarted'
      this.state = 'reconnecting'
      this.changed()
      await this.nap((this.deps.backoff ?? defaultBackoff)(this.feedFailures))
      this.senders.forEach((s) => s.restart())
      resume = true
    }
  }

  /** The feed's bytes, as whole packets, to every destination and tap; the composed picture's also kept for the slate. */
  private emit(chunk: Buffer, composed: boolean): void {
    const whole = this.packets.take(chunk)
    if (!whole) return
    this.clock.apply(whole)
    const join = this.joint.from(whole)
    for (const s of this.senders) s.write(whole, join)
    for (const t of this.taps) t.write(whole)
    if (composed) this.ring.push(whole)
    if (this.senders.length === 0 && this.state !== 'live' && !this.stopping && !this.fatal) {
      this.state = 'live'
      this.reason = undefined
      this.changed()
    }
  }

  /** The take paused: the composed picture stops and the slate takes the feed over (feed() sees `pausing`). */
  private pause(): void {
    if (this.paused || this.stopping) return
    this.paused = true
    if (this.child) { this.pausing = true; this.child.kill('SIGKILL') }
  }

  private resumeFeed(): void {
    this.paused = false
    this.resumeHold?.()
  }

  /** Send the slate until the take resumes or the stream stops. */
  private async hold(): Promise<void> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-slate-')).catch(() => undefined)
    const png = dir ? path.join(dir, 'last.png') : undefined
    try {
      const made = png ? await lastPicture(this.deps.ffmpeg, this.ring.bytes(), png) : false
      if (!this.paused || this.stopping) return
      const proc = spawn(this.deps.ffmpeg, slateArgs({ height: this.deps.height, png: made ? png : undefined, text: canDrawText(this.deps.ffmpeg) }), { stdio: ['ignore', 'pipe', 'pipe'] })
      this.packets.reset()
      this.clock.next()
      proc.stdout.on('data', (b: Buffer) => this.emit(b, false))
      proc.stderr.on('data', () => undefined)
      const gone = new Promise<void>((resolve) => { proc.on('error', () => resolve()); proc.on('close', () => resolve()) })
      await new Promise<void>((resolve) => {
        this.resumeHold = resolve
        void gone.then(resolve)
        if (!this.paused || this.stopping) resolve()
      })
      this.resumeHold = undefined
      proc.kill('SIGKILL')
      await gone
      this.packets.reset()
      // The slate itself failed while the take is still paused: a pause before trying again, not a hot loop.
      if (this.paused && !this.stopping) await sleep(1000)
    } finally {
      this.resumeHold = undefined
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private nap(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms)
      timer.unref()
      function done(): void { clearTimeout(timer); resolve() }
      this.wake = done
    })
  }

  /**
   * End the stream: what the tracks hold is sent (waiting for the recorder's last chunks when `settle`), the feed is
   * closed and every destination is told the stream ended. Never throws; the recording is not touched.
   */
  async stop(settle = false): Promise<void> {
    if (this.stopping) { await this.running; return }
    this.stopping = true
    takeEvents.off('chunk', this.onChunk)
    takeEvents.off('control', this.onControl)
    this.wake?.()
    this.resumeHold?.()
    if (settle) await this.waitForEnds()
    await Promise.all(this.pumps.map((p) => p.kick()))
    const child = this.child
    if (child) {
      await sleep(1200)
      child.stdin?.write('q\n')
      child.stdin?.end()
      const kill = setTimeout(() => child.kill('SIGKILL'), 4000)
      await new Promise<void>((resolve) => { if (child.exitCode !== null) resolve(); else child.once('close', () => resolve()) })
      clearTimeout(kill)
    }
    await Promise.all(this.senders.map((s) => s.stop(4000)))
    await this.running
    this.state = 'stopped'
    this.deps.onStatus(this.status())
  }

  private async waitForEnds(): Promise<void> {
    const until = Date.now() + 6000
    while (Date.now() < until) {
      const session = await this.deps.sessions.get(this.deps.sessionId).catch(() => undefined)
      if (!session || session.tracks.filter((t) => t.host && t.bytes > 0).every((t) => t.ended)) return
      await sleep(250)
    }
  }
}

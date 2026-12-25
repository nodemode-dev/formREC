/**
 * The native display feed (R1-10 on Linux X11): FFmpeg's x11grab over one monitor's rectangle, written as the take's
 * screen track the way a browser's screen track is. FFmpeg's WebM comes out of stdout and is posted, in order, to the
 * studio's own track routes on this server (POST /api/sessions/:id/tracks, .../chunks, .../end), so the one writer per
 * track stays src/store/sessions.ts and the take's pause times, track offset, size limits and crash recovery apply
 * as they do to a browser track. Started and stopped with the take; pause freezes FFmpeg (SIGSTOP) and resume
 * continues it (SIGCONT), and the hole that leaves in FFmpeg's wall-clock frame times is closed on the way to the
 * track (webm-holes.ts), so the track holds recorded time only, as a browser track does. Live Rewind needs nothing
 * more: it pauses the take and looks back at the track as written so far, which is what the chunks are.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { PAGE_HEADER } from '../../server/window-key.js'
import { ffmpegPath } from '../../studio/remux.js'
import { captureArgs, type X11Monitor } from './x11.js'
import { HoleCollapser } from './webm-holes.js'

/** A track's first chunk holds at least this much, so it carries the whole WebM header (as web/src/uploader.ts does). */
const HEAD_BYTES = 1024
const FLUSH_MS = 1000
const FIRST_DATA_MS = 15_000
const QUIT_MS = 8000
const RETRIES = 4
/** The take's state is asked every this many flushes (seconds). */
const WATCH_EVERY = 3

export class FeedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export interface FeedOptions {
  /** The loopback port of this server, once it listens. */
  port(): number | undefined
  token: string
  pageKey: string
  env?: NodeJS.ProcessEnv
  clock?: () => number
}

export interface FeedStatus {
  sessionId: string
  trackId: string
  monitor: X11Monitor
  state: 'recording' | 'paused' | 'ended'
  chunks: number
  bytes: number
  error?: string
}

interface Run {
  sessionId: string
  trackId: string
  monitor: X11Monitor
  proc: ChildProcessWithoutNullStreams
  startedAt: number
  pausedAt?: number
  pausedMs: number
  buffer: Buffer[]
  buffered: number
  seq: number
  bytes: number
  queue: Promise<void>
  timer?: ReturnType<typeof setInterval>
  exited: Promise<void>
  ended?: { durationMs: number }
  /** Set by whoever finishes the run first (stop, or FFmpeg ending by itself), so it is finished once. */
  closing?: boolean
  finishing?: Promise<void>
  /** A take-state check is in flight. */
  watching?: boolean
  holes: HoleCollapser
  error?: string
  stderr: string
}

export class NativeFeed {
  private readonly runs = new Map<string, Run>()
  /** Takes whose feed is being started (FFmpeg spawned, first bytes and the track not yet there): a second start for one is refused, and stopAll ends their FFmpegs too. */
  private readonly starting = new Map<string, ChildProcessWithoutNullStreams | undefined>()
  /** Counts stopAll calls, so a start that was under way when the app closed ends instead of becoming a run. */
  private generation = 0
  private readonly clock: () => number

  constructor(private readonly opts: FeedOptions) {
    this.clock = opts.clock ?? Date.now
  }

  status(sessionId: string): FeedStatus | undefined {
    const run = this.runs.get(sessionId)
    return run && {
      sessionId, trackId: run.trackId, monitor: run.monitor, state: run.ended ? 'ended' : run.pausedAt !== undefined ? 'paused' : 'recording',
      chunks: run.seq, bytes: run.bytes, ...(run.error ? { error: run.error } : {}),
    }
  }

  active(): string | null {
    return [...this.runs.values()].find((r) => !r.ended)?.sessionId ?? null
  }

  /** Start recording `monitor` into the session's screen track; resolves once FFmpeg has produced its first bytes. */
  async start(sessionId: string, monitor: X11Monitor): Promise<FeedStatus> {
    const before = this.runs.get(sessionId)
    if ((before && !before.ended) || this.starting.has(sessionId)) throw new FeedError(409, 'this take already has a native display feed')
    const generation = this.generation
    this.starting.set(sessionId, undefined)
    try {
      return await this.begin(sessionId, monitor, generation)
    } finally {
      this.starting.delete(sessionId)
    }
  }

  private async begin(sessionId: string, monitor: X11Monitor, generation: number): Promise<FeedStatus> {
    const session = await this.api<{ session: { state: string } }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}`)
    if (session.session.state !== 'recording' && session.session.state !== 'paused') throw new FeedError(409, `the take is ${session.session.state}; start it first`)
    if (generation !== this.generation) throw new FeedError(503, 'the app is closing')
    const env = this.opts.env ?? process.env
    const proc = spawn(ffmpegPath(env), captureArgs(monitor, env), { stdio: ['pipe', 'pipe', 'pipe'] })
    this.starting.set(sessionId, proc)
    const run: Run = {
      sessionId, trackId: '', monitor, proc, startedAt: 0, pausedMs: 0, buffer: [], buffered: 0, seq: 0, bytes: 0, queue: Promise.resolve(), stderr: '', holes: new HoleCollapser(),
      exited: new Promise<void>((resolve) => proc.once('close', () => resolve())),
    }
    proc.stdin.on('error', () => undefined)
    proc.stderr.on('data', (d: Buffer) => { run.stderr = (run.stderr + d.toString()).slice(-2000) })
    const first = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new FeedError(502, 'FFmpeg produced no picture from the display')), FIRST_DATA_MS)
      proc.once('error', (e) => { clearTimeout(timer); reject(new FeedError(502, `FFmpeg could not start: ${e.message}`)) })
      proc.once('close', () => { clearTimeout(timer); reject(new FeedError(502, `FFmpeg stopped at once: ${run.stderr.trim().split('\n').pop() || 'no reason given'}`)) })
      proc.stdout.once('data', () => { clearTimeout(timer); resolve() })
    })
    proc.stdout.on('data', (d: Buffer) => this.collect(run, d))
    try {
      await first
      run.startedAt = this.clock()
      const track = await this.api<{ id: string }>('POST', `/api/sessions/${encodeURIComponent(sessionId)}/tracks`, {
        kind: 'screen', mime: 'video/webm;codecs=vp8', startedAt: run.startedAt, person: 'Host', nonce: `nf${run.startedAt.toString(36)}`,
      })
      run.trackId = track.id
      if (generation !== this.generation) throw new FeedError(503, 'the app is closing')
    } catch (error) {
      proc.kill('SIGKILL')
      await run.exited
      throw error
    }
    this.runs.set(sessionId, run)
    let tick = 0
    run.timer = setInterval(() => {
      this.flush(run, false)
      if (++tick % WATCH_EVERY === 0) void this.watch(run)
    }, FLUSH_MS)
    proc.once('close', () => this.onExit(run))
    return this.status(sessionId)!
  }

  pause(sessionId: string): FeedStatus {
    const run = this.live(sessionId)
    if (run.pausedAt === undefined) {
      run.pausedAt = this.clock()
      run.proc.kill('SIGSTOP')
    }
    return this.status(sessionId)!
  }

  resume(sessionId: string): FeedStatus {
    const run = this.live(sessionId)
    if (run.pausedAt !== undefined) {
      const length = this.clock() - run.pausedAt
      run.pausedMs += length
      run.pausedAt = undefined
      run.holes.expectHole(length)
      run.proc.kill('SIGCONT')
    }
    return this.status(sessionId)!
  }

  /** Stop FFmpeg, send what is left and end the track; resolves with the recorded length (paused time left out). */
  async stop(sessionId: string): Promise<{ durationMs: number; bytes: number; trackId: string; error?: string }> {
    const run = this.runs.get(sessionId)
    if (!run) throw new FeedError(404, 'no native display feed for this take')
    this.close(run)
    await run.finishing
    this.runs.delete(sessionId)
    return { durationMs: run.ended!.durationMs, bytes: run.bytes, trackId: run.trackId, ...(run.error ? { error: run.error } : {}) }
  }

  /** Ask FFmpeg to finish and send what is left, once; the run stays listed until stop() collects its result. */
  private close(run: Run): void {
    if (run.closing) return
    run.closing = true
    const at = this.clock()
    if (run.pausedAt !== undefined) {
      run.pausedMs += at - run.pausedAt
      run.pausedAt = undefined
      run.proc.kill('SIGCONT')
    }
    const durationMs = Math.max(0, at - run.startedAt - run.pausedMs)
    run.proc.stdin.end('q\n')
    const killer = setTimeout(() => run.proc.kill('SIGKILL'), QUIT_MS)
    run.finishing = run.exited.then(() => clearTimeout(killer)).then(() => this.finish(run, durationMs))
  }

  /** A take that ended without the panel's stop (the page was closed, the take was paused for good) ends its feed too. */
  private async watch(run: Run): Promise<void> {
    if (run.closing || run.watching) return
    run.watching = true
    try {
      const { session } = await this.api<{ session: { state: string } }>('GET', `/api/sessions/${encodeURIComponent(run.sessionId)}`)
      if (session.state !== 'recording' && session.state !== 'paused') this.close(run)
    } catch (error) {
      if (error instanceof FeedError && error.status === 404) this.close(run)
    } finally {
      run.watching = false
    }
  }

  /** The app closes: every FFmpeg stops now; the takes stay as they are for crash recovery. */
  async stopAll(): Promise<void> {
    const all = [...this.runs.values()]
    this.generation += 1
    this.runs.clear()
    for (const run of all) {
      if (run.timer) clearInterval(run.timer)
      if (run.pausedAt !== undefined) run.proc.kill('SIGCONT')
      run.proc.kill('SIGKILL')
    }
    for (const proc of this.starting.values()) proc?.kill('SIGKILL')
    await Promise.all(all.map((r) => r.exited))
  }

  // FFmpeg ended by itself (the display went away): the track is ended at the length it reached, the take goes on.
  private onExit(run: Run): void {
    if (run.closing || !this.runs.has(run.sessionId)) return
    run.closing = true
    run.error = `FFmpeg stopped: ${run.stderr.trim().split('\n').pop() || 'the display is gone'}`
    const at = run.pausedAt ?? this.clock()
    run.finishing = this.finish(run, Math.max(0, at - run.startedAt - run.pausedMs))
  }

  private async finish(run: Run, durationMs: number): Promise<void> {
    if (run.timer) clearInterval(run.timer)
    run.timer = undefined
    const rest = run.holes.flush()
    if (rest.length) this.collect(run, rest, true)
    if (run.holes.problem) run.error = run.error ?? run.holes.problem
    this.flush(run, true)
    await run.queue
    run.ended = { durationMs }
    await this.api('POST', `${this.trackBase(run)}/end`, { durationMs: Math.round(durationMs) }).catch((e: Error) => { run.error = run.error ?? e.message })
  }

  private live(sessionId: string): Run {
    const run = this.runs.get(sessionId)
    if (!run || run.ended) throw new FeedError(404, 'no native display feed for this take')
    return run
  }

  /** Bytes from FFmpeg (`passed`: already through the hole collapser) wait for the next chunk. */
  private collect(run: Run, data: Buffer, passed = false): void {
    const out = passed ? data : run.holes.push(data)
    if (out.length === 0) return
    run.buffer.push(out)
    run.buffered += out.length
    if (run.buffered >= 8 * 1024 * 1024) this.flush(run, false)
  }

  /** Queue the buffered bytes as the next chunk; the first chunk waits for HEAD_BYTES unless this is the last. */
  private flush(run: Run, last: boolean): void {
    if (run.buffered === 0 || (!last && run.seq === 0 && run.buffered < HEAD_BYTES)) return
    const body = Buffer.concat(run.buffer)
    run.buffer = []
    run.buffered = 0
    const seq = run.seq
    run.seq += 1
    run.queue = run.queue.then(() => this.postChunk(run, seq, body))
  }

  private async postChunk(run: Run, seq: number, body: Buffer): Promise<void> {
    if (run.error && run.error.startsWith('upload')) return
    for (let attempt = 0; ; attempt += 1) {
      try {
        const reply = await this.api<{ bytes?: number }>('POST', `${this.trackBase(run)}/chunks?seq=${seq}`, body)
        run.bytes = typeof reply.bytes === 'number' ? reply.bytes : run.bytes + body.length
        return
      } catch (error) {
        const status = error instanceof FeedError ? error.status : 0
        if ((status >= 400 && status < 500 && status !== 429) || attempt >= RETRIES) {
          run.error = `upload failed: ${(error as Error).message}`
          if (run.proc.exitCode === null) run.proc.kill('SIGKILL')
          return
        }
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt))
      }
    }
  }

  private trackBase(run: Run): string {
    return `/api/sessions/${encodeURIComponent(run.sessionId)}/tracks/${encodeURIComponent(run.trackId)}`
  }

  private async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const port = this.opts.port()
    if (!port) throw new FeedError(503, 'the server is not listening yet')
    const raw = Buffer.isBuffer(body)
    let res: Response
    try {
      res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.opts.token}`, [PAGE_HEADER]: this.opts.pageKey, ...(body === undefined ? {} : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }) },
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
      })
    } catch (error) {
      throw new FeedError(0, (error as Error).message)
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: string }
    if (!res.ok) throw new FeedError(res.status, json.error ?? res.statusText)
    return json
  }
}

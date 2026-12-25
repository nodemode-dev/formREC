/**
 * A phone as the take's picture (issue #7): started, paused, resumed and stopped with the studio's take, like the
 * desktop feature's native display feed. The phone's picture becomes the take's screen track at the size and frame
 * rate the phone sent (stream copied, never scaled), and its sound, when it has any, a track of its own
 * (`?source=phone`, "Phone audio"), apart from the microphone. Both tracks are registered on the studio's own routes
 * when the take starts (a track can be added only while the take records) and filled when it stops, after the
 * segments are joined, so the one writer per track stays src/store/sessions.ts and the take's offsets, limits and
 * crash recovery apply as they do to a browser track.
 *
 * Sources recorded here are producers.ts's. Two arrive as finished files instead: the iPhone or iPad on USB (the
 * desktop app's shell writes <data>/phone/captures/<capture>/capture.mov, a name the server chose) and a phone
 * recording file uploaded to narrate over (files.ts), trimmed to the time the take played it.
 */
import { spawn } from 'node:child_process'
import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { PAGE_HEADER } from '../../server/window-key.js'
import { AdbHelpers } from './adb.js'
import { findAdb, findPhoneFfmpeg, listAirPlay, runFor } from './discover.js'
import { AirPlayProducer, pickEncoder, ProducerError, ScrcpyProducer, ScreenrecordProducer, SimulatorProducer, type Producer, type SegmentResult } from './producers.js'
import { phoneFilePath } from './files.js'

const SERIAL = /^[A-Za-z0-9][\w.:@-]{0,119}$/
export const PhoneSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('android'), serial: z.string().regex(SERIAL), showTaps: z.boolean().default(true), demoMode: z.boolean().default(false), audio: z.boolean().default(true) }),
  z.object({ kind: z.literal('simulator'), udid: z.string().regex(/^[0-9A-F-]{36}$/i) }),
  z.object({ kind: z.literal('airplay'), window: z.number().int().min(0) }),
  z.object({ kind: z.literal('ios-usb'), name: z.string().trim().min(1).max(120) }),
  z.object({ kind: z.literal('file'), file: z.string().regex(/^f[a-f0-9]{24}$/) }),
])
export type PhoneSource = z.infer<typeof PhoneSourceSchema>

export const CAPTURE_ID = /^c[a-f0-9]{24}$/
/** What the shell writes for an iPhone on USB, inside the capture folder the server made. */
export const IOS_CAPTURE_FILE = 'capture.mov'
const CHUNK_BYTES = 8 * 1024 * 1024
const RETRIES = 4

export class PhoneFeedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export interface FeedOptions {
  port(): number | undefined
  token: string
  pageKey: string
  dataDir: string
  clock?: () => number
  /** Seams for tests. */
  ffmpeg?: () => Promise<string | undefined>
  adb?: () => Promise<string | undefined>
  producer?: (source: PhoneSource) => Promise<Producer | undefined>
}

export interface PhoneFeedStatus {
  sessionId: string
  source: PhoneSource['kind']
  captureId: string
  state: 'recording' | 'paused' | 'ended'
  audio: boolean
  notes: string[]
  /** For ios-usb: the folder the shell writes capture.mov in. */
  captureDir?: string
}

interface Run {
  sessionId: string
  source: PhoneSource
  captureId: string
  dir: string
  producer?: Producer
  segments: (SegmentResult & { wallMs?: number })[]
  /** When the current segment's first picture came (this clock). */
  segStart: number
  n: number
  startedAt: number
  pausedAt?: number
  pausedMs: number
  screenTrack: string
  audioTrack?: string
  notes: string[]
  ended?: boolean
}

export class PhoneFeed {
  private readonly runs = new Map<string, Run>()
  private readonly starting = new Set<string>()
  private readonly clock: () => number
  readonly helpers: AdbHelpers
  private generation = 0

  constructor(private readonly opts: FeedOptions) {
    this.clock = opts.clock ?? Date.now
    this.helpers = new AdbHelpers(() => this.adb())
  }

  private ffmpeg(): Promise<string | undefined> {
    return (this.opts.ffmpeg ?? (() => findPhoneFfmpeg()))()
  }

  private adb(): Promise<string | undefined> {
    return (this.opts.adb ?? (() => findAdb()))()
  }

  status(sessionId: string): PhoneFeedStatus | undefined {
    const run = this.runs.get(sessionId)
    return run && this.view(run)
  }

  active(): string | null {
    return [...this.runs.values()].find((r) => !r.ended)?.sessionId ?? null
  }

  private view(run: Run): PhoneFeedStatus {
    return {
      sessionId: run.sessionId, source: run.source.kind, captureId: run.captureId,
      state: run.ended ? 'ended' : run.pausedAt !== undefined ? 'paused' : 'recording',
      audio: Boolean(run.audioTrack), notes: [...run.notes, ...(run.producer?.problem ? [run.producer.problem] : [])],
      ...(run.source.kind === 'ios-usb' ? { captureDir: run.dir } : {}),
    }
  }

  async start(sessionId: string, source: PhoneSource): Promise<PhoneFeedStatus> {
    if (this.runs.get(sessionId) && !this.runs.get(sessionId)!.ended) throw new PhoneFeedError(409, 'this take already records a phone')
    if (this.starting.has(sessionId)) throw new PhoneFeedError(409, 'this take is already starting a phone')
    this.starting.add(sessionId)
    const generation = this.generation
    try {
      const { session } = await this.api<{ session: { state: string } }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}`)
      if (session.state !== 'recording' && session.state !== 'paused') throw new PhoneFeedError(409, `the take is ${session.state}; start it first`)
      const captureId = `c${randomBytes(12).toString('hex')}`
      const dir = path.join(this.opts.dataDir, 'phone', 'captures', captureId)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const run: Run = { sessionId, source, captureId, dir, segments: [], segStart: 0, n: 0, startedAt: 0, pausedMs: 0, screenTrack: '', notes: [] }
      try {
        await this.open(run)
        if (generation !== this.generation) throw new PhoneFeedError(503, 'the app is closing')
        // The shell's recording of an iPhone starts after this answer (it needs the capture folder): begin() registers its tracks.
        if (source.kind !== 'ios-usb') await this.register(run)
      } catch (error) {
        await run.producer?.close().catch(() => undefined)
        if (source.kind === 'android') await this.helpers.restore(source.serial)
        await rm(dir, { recursive: true, force: true })
        throw error instanceof ProducerError ? new PhoneFeedError(error.status, error.message) : error
      }
      this.runs.set(sessionId, run)
      return this.view(run)
    } finally {
      this.starting.delete(sessionId)
    }
  }

  /** The producer for a recorded-here source, its first segment, and the take's start on this clock. */
  private async open(run: Run): Promise<void> {
    const source = run.source
    if (source.kind === 'ios-usb' || source.kind === 'file') {
      if (source.kind === 'file') await stat(phoneFilePath(this.opts.dataDir, source.file)).catch(() => { throw new PhoneFeedError(404, 'that phone recording is no longer here; choose it again') })
      run.startedAt = this.clock()
      return
    }
    if (source.kind === 'android') run.notes.push(...(await this.helpers.apply(source.serial, { showTaps: source.showTaps, demoMode: source.demoMode })))
    const producer = await (this.opts.producer ?? ((s) => this.makeProducer(s, run)))(source)
    if (!producer) throw new PhoneFeedError(404, 'that phone source is not here any more')
    run.producer = producer
    run.startedAt = await producer.begin(run.dir, run.n)
    run.segStart = run.startedAt
    if (producer.audioNote && !producer.audio) run.notes.push(`No phone sound: ${producer.audioNote}.`)
  }

  private async makeProducer(source: PhoneSource, run: Run): Promise<Producer | undefined> {
    const ffmpeg = await this.ffmpeg()
    if (source.kind === 'simulator') return new SimulatorProducer(source.udid, this.clock)
    if (source.kind === 'airplay') {
      if (!ffmpeg) throw new PhoneFeedError(424, 'recording the AirPlay mirror needs FFmpeg (brew install ffmpeg, or set FORMREC_FFMPEG)')
      const window = (await listAirPlay()).find((w) => w.id === source.window)
      if (!window) return undefined
      return new AirPlayProducer(ffmpeg, window, await pickEncoder(ffmpeg), this.clock)
    }
    if (source.kind !== 'android') return undefined
    const adb = await this.adb()
    if (!adb) throw new PhoneFeedError(424, 'adb is not installed')
    if (!ffmpeg) throw new PhoneFeedError(424, 'recording an Android phone needs FFmpeg (brew install ffmpeg, or set FORMREC_FFMPEG)')
    const scrcpy = new ScrcpyProducer(adb, source.serial, ffmpeg, this.opts.dataDir, source.audio, this.clock)
    try {
      await scrcpy.open()
      return scrcpy
    } catch (error) {
      run.notes.push(`Recorded with screenrecord instead of the scrcpy server (${(error as Error).message}).`)
      return new ScreenrecordProducer(adb, source.serial, this.clock)
    }
  }

  private async register(run: Run): Promise<void> {
    const base = `/api/sessions/${encodeURIComponent(run.sessionId)}/tracks`
    const nonce = run.captureId.slice(1, 21)
    const screen = await this.api<{ id: string }>('POST', base, { kind: 'screen', mime: 'video/mp4', startedAt: run.startedAt, person: 'Phone', nonce: `ps${nonce}` })
    run.screenTrack = screen.id
    if (await this.wantsAudio(run)) {
      const audio = await this.api<{ id: string }>('POST', `${base}?source=phone`, { kind: 'mic', mime: 'audio/mp4', startedAt: run.startedAt, nonce: `pa${nonce}` })
      run.audioTrack = audio.id
    }
  }

  private async wantsAudio(run: Run): Promise<boolean> {
    if (run.producer) return run.producer.audio
    if (!(await this.ffmpeg())) {
      run.notes.push('Without FFmpeg the phone\'s sound stays inside the picture track instead of a track of its own.')
      return false
    }
    if (run.source.kind === 'file') return hasAudio((await this.ffmpeg())!, phoneFilePath(this.opts.dataDir, run.source.file))
    return true
  }

  /** The shell has started recording the iPhone: its tracks start now. */
  async begin(sessionId: string): Promise<PhoneFeedStatus> {
    const run = this.live(sessionId)
    if (!run.screenTrack) {
      run.startedAt = this.clock()
      await this.register(run)
    }
    return this.view(run)
  }

  async pause(sessionId: string): Promise<PhoneFeedStatus> {
    const run = this.live(sessionId)
    if (run.pausedAt !== undefined) return this.view(run)
    run.pausedAt = this.clock()
    if (run.producer) run.segments.push(await this.endSegment(run))
    return this.view(run)
  }

  async resume(sessionId: string): Promise<PhoneFeedStatus> {
    const run = this.live(sessionId)
    if (run.pausedAt === undefined) return this.view(run)
    run.pausedMs += this.clock() - run.pausedAt
    run.pausedAt = undefined
    if (run.producer) {
      run.n += 1
      run.segStart = await run.producer.begin(run.dir, run.n).catch((error: Error) => { run.notes.push(`The phone did not resume: ${error.message}`); return this.clock() })
    }
    return this.view(run)
  }

  /** End the phone's part of the take: join, split, send and end its tracks. `durationMs` is the played length of a file source. */
  async stop(sessionId: string, input: { durationMs?: number } = {}): Promise<{ durationMs: number; tracks: string[]; notes: string[] }> {
    const run = this.runs.get(sessionId)
    if (!run || run.ended) throw new PhoneFeedError(404, 'this take records no phone')
    if (!run.screenTrack) {
      this.runs.delete(sessionId)
      await rm(run.dir, { recursive: true, force: true }).catch(() => undefined)
      throw new PhoneFeedError(409, 'the phone never started recording')
    }
    run.ended = true
    const at = this.clock()
    if (run.pausedAt !== undefined) run.pausedMs += at - run.pausedAt
    else if (run.producer) run.segments.push(await this.endSegment(run).catch(() => ({ video: [], audio: [] })))
    if (run.producer?.problem) run.notes.push(run.producer.problem)
    await run.producer?.close().catch(() => undefined)
    if (run.source.kind === 'android') await this.helpers.restore(run.source.serial)
    const wall = Math.max(0, at - run.startedAt - run.pausedMs)
    try {
      const { video, audio } = this.inputs(run)
      const lengthMs = run.source.kind === 'file' && input.durationMs !== undefined ? input.durationMs : undefined
      const made = await this.ingest(run, video, audio, lengthMs)
      const tracks: string[] = []
      if (made.video) tracks.push(await this.send(run, run.screenTrack, made.video, made.videoMs ?? lengthMs ?? wall))
      if (run.audioTrack && made.audio) tracks.push(await this.send(run, run.audioTrack, made.audio, made.audioMs ?? lengthMs ?? wall))
      if (!made.video) run.notes.push('The phone gave no picture for this take.')
      return { durationMs: made.videoMs ?? lengthMs ?? wall, tracks, notes: run.notes }
    } finally {
      this.runs.delete(sessionId)
      await rm(run.dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async endSegment(run: Run): Promise<SegmentResult & { wallMs: number }> {
    const result = await run.producer!.end()
    return { ...result, wallMs: Math.max(0, this.clock() - run.segStart) }
  }

  /**
   * A recorder that writes frames only when the screen changes (the Simulator) can leave a segment shorter than the
   * time it recorded; joined as it is, every later segment would play early. Such a segment's last picture is held
   * to its recorded length (re-encoded at the same size; only these segments).
   */
  private async padded(run: Run, ffmpeg: string): Promise<string[]> {
    const out: string[] = []
    let encoder: string | undefined
    for (const [k, seg] of run.segments.entries()) {
      if (seg.video.length !== 1 || seg.wallMs === undefined) { out.push(...seg.video); continue }
      const file = seg.video[0]!
      const ms = await probeMs(ffmpeg, file)
      if (ms === undefined || seg.wallMs - ms < PAD_SLACK_MS) { out.push(file); continue }
      encoder ??= await pickEncoder(ffmpeg)
      const target = path.join(run.dir, `held-${k}.mkv`)
      const ok = await runFor(ffmpeg, padArgs(file, target, seg.wallMs - ms, encoder), 30 * 60_000).then(() => true, () => false)
      out.push(ok ? target : file)
    }
    return out
  }

  private inputs(run: Run): { video: string[]; audio: string[] } {
    if (run.source.kind === 'ios-usb') {
      const file = path.join(run.dir, IOS_CAPTURE_FILE)
      return { video: [file], audio: [file] }
    }
    if (run.source.kind === 'file') {
      const file = phoneFilePath(this.opts.dataDir, run.source.file)
      return { video: [file], audio: [file] }
    }
    return { video: run.segments.flatMap((s) => s.video), audio: run.segments.flatMap((s) => s.audio) }
  }

  /** The take's MP4 picture and M4A sound from the inputs (joined, picture stream copied, sound in AAC). */
  private async ingest(run: Run, video: string[], audio: string[], lengthMs?: number): Promise<{ video?: string; audio?: string; videoMs?: number; audioMs?: number }> {
    const present = async (files: string[]): Promise<string[]> => {
      const out: string[] = []
      for (const f of files) if (((await stat(f).catch(() => undefined))?.size ?? 0) > 0) out.push(f)
      return out
    }
    const ffmpegFirst = await this.ffmpeg()
    if (ffmpegFirst && run.producer) video = await this.padded(run, ffmpegFirst)
    const pictures = await present(video)
    const sounds = await present(audio)
    if (!pictures.length) return {}
    const ffmpeg = await this.ffmpeg()
    if (!ffmpeg) {
      // Without FFmpeg only one finished MP4 or MOV file can be the track (it starts with ftyp), sound inside.
      if (pictures.length > 1) run.notes.push('Without FFmpeg only the part before the first pause is kept.')
      return { video: pictures[0]! }
    }
    const out: { video?: string; audio?: string; videoMs?: number; audioMs?: number } = {}
    const v = path.join(run.dir, 'phone-video.mp4')
    if (await join(ffmpeg, run.dir, pictures, v, 'video', lengthMs)) out.video = v
    else run.notes.push('FFmpeg could not join the phone\'s picture.')
    if (run.audioTrack && sounds.length) {
      const a = path.join(run.dir, 'phone-audio.m4a')
      if (await join(ffmpeg, run.dir, sounds, a, 'audio', lengthMs)) out.audio = a
    }
    if (out.video) { const ms = await probeMs(ffmpeg, out.video); if (ms !== undefined) out.videoMs = ms }
    if (out.audio) { const ms = await probeMs(ffmpeg, out.audio); if (ms !== undefined) out.audioMs = ms }
    return out
  }

  /** Post a finished file to a registered track in chunks, then end it. */
  private async send(run: Run, trackId: string, file: string, durationMs: number): Promise<string> {
    const base = `/api/sessions/${encodeURIComponent(run.sessionId)}/tracks/${encodeURIComponent(trackId)}`
    const size = (await stat(file)).size
    const handle = await open(file, 'r')
    try {
      for (let seq = 0, at = 0; at < size; seq += 1, at += CHUNK_BYTES) {
        const body = Buffer.alloc(Math.min(CHUNK_BYTES, size - at))
        await handle.read(body, 0, body.length, at)
        await this.withRetries(() => this.api('POST', `${base}/chunks?seq=${seq}`, body))
      }
    } finally {
      await handle.close()
    }
    await this.withRetries(() => this.api('POST', `${base}/end`, { durationMs: Math.round(durationMs) }))
    return trackId
  }

  private async withRetries<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await work()
      } catch (error) {
        const status = error instanceof PhoneFeedError ? error.status : 0
        if ((status >= 400 && status < 500 && status !== 429) || attempt >= RETRIES) throw error
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt))
      }
    }
  }

  /** The app closes: every producer stops and every phone setting is put back; the takes stay for crash recovery. */
  async stopAll(): Promise<void> {
    this.generation += 1
    const all = [...this.runs.values()]
    this.runs.clear()
    for (const run of all) {
      await run.producer?.close().catch(() => undefined)
      await rm(run.dir, { recursive: true, force: true }).catch(() => undefined)
    }
    await this.helpers.restoreAll()
  }

  private live(sessionId: string): Run {
    const run = this.runs.get(sessionId)
    if (!run || run.ended) throw new PhoneFeedError(404, 'this take records no phone')
    return run
  }

  private async api<T = unknown>(method: string, route: string, body?: unknown): Promise<T> {
    const port = this.opts.port()
    if (!port) throw new PhoneFeedError(503, 'the server is not listening yet')
    const raw = Buffer.isBuffer(body)
    let res: Response
    try {
      res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { Authorization: `Bearer ${this.opts.token}`, [PAGE_HEADER]: this.opts.pageKey, ...(body === undefined ? {} : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }) },
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
      })
    } catch (error) {
      throw new PhoneFeedError(0, (error as Error).message)
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: string }
    if (!res.ok) throw new PhoneFeedError(res.status, json.error ?? res.statusText)
    return json
  }
}

/** A segment whose picture ends this much before its recorded time gets its last picture held. */
export const PAD_SLACK_MS = 400

/** Hold the last picture for `extraMs` more (tpad), re-encoded at the same size, no sound. */
export function padArgs(file: string, out: string, extraMs: number, encoder: string): string[] {
  const enc = encoder === 'h264_videotoolbox' ? ['-c:v', 'h264_videotoolbox', '-q:v', '70'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16']
  return ['-hide_banner', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', file, '-an', '-vf', `tpad=stop_mode=clone:stop_duration=${(extraMs / 1000).toFixed(3)},format=yuv420p`, ...enc, '-f', 'matroska', out]
}

/** FFmpeg's concat list: one `file '<path>'` line per input, quotes escaped as the demuxer reads them. */
export function concatList(files: string[]): string {
  return files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n'
}

/** The arguments that join inputs into one picture (stream copied, MP4, index first) or one sound (AAC in M4A). */
export function joinArgs(list: string | undefined, single: string | undefined, out: string, what: 'video' | 'audio', lengthMs?: number): string[] {
  const input = list ? ['-f', 'concat', '-safe', '0', '-i', list] : ['-i', single!]
  const length = lengthMs !== undefined && lengthMs > 0 ? ['-t', (lengthMs / 1000).toFixed(3)] : []
  const streams = what === 'video'
    ? ['-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart', '-f', 'mp4']
    : ['-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'ipod']
  return ['-hide_banner', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe,concat', ...input, ...length, ...streams, out]
}

async function join(ffmpeg: string, dir: string, files: string[], out: string, what: 'video' | 'audio', lengthMs?: number): Promise<boolean> {
  let list: string | undefined
  if (files.length > 1) {
    list = path.join(dir, `${what}-list.txt`)
    await writeFile(list, concatList(files), { mode: 0o600 })
  }
  try {
    await runFor(ffmpeg, joinArgs(list, files[0], out, what, lengthMs), 30 * 60_000)
    return ((await stat(out).catch(() => undefined))?.size ?? 0) > 0
  } catch {
    return false
  }
}

/** FFmpeg's log for reading a file's header (it exits with an error when given no output; the log is what is wanted). */
function headerLog(ffmpeg: string, file: string): Promise<string> {
  return new Promise((resolve) => {
    let err = ''
    const p = spawn(ffmpeg, ['-hide_banner', '-protocol_whitelist', 'file', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] })
    const timer = setTimeout(() => p.kill('SIGKILL'), 60_000)
    p.stderr.on('data', (d: Buffer) => { if (err.length < 64_000) err += d.toString() })
    p.on('close', () => { clearTimeout(timer); resolve(err) })
    p.on('error', () => { clearTimeout(timer); resolve(err) })
  })
}

/** A file's length from FFmpeg's reading of its header. */
export async function probeMs(ffmpeg: string, file: string): Promise<number | undefined> {
  return durationOf(await headerLog(ffmpeg, file))
}

export function durationOf(ffmpegLog: string): number | undefined {
  const m = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(ffmpegLog)
  return m ? Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000) : undefined
}

/** True when the file holds a sound stream. */
export async function hasAudio(ffmpeg: string, file: string): Promise<boolean> {
  return /Stream #\d+:\d+.*: Audio:/.test(await headerLog(ffmpeg, file))
}

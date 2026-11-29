/**
 * What records a phone source on this computer, one segment at a time (a pause ends a segment, a resume starts the
 * next; the take's tracks are the segments joined, so they hold recorded time only, as a browser track does):
 * - AndroidScrcpy: the scrcpy server over adb (USB, Wi-Fi or an emulator), the device's H.264 at its native size and
 *   frame rate into Matroska with the device's timestamps (mkv.ts), and on Android 11 and later its sound as raw PCM,
 *   encoded to AAC by FFmpeg;
 * - AndroidScreenrecord: the fallback when the scrcpy server cannot be had, `screenrecord` on the device (no sound;
 *   it stops itself after three minutes, so one segment may hold several files), pulled after each segment;
 * - Simulator: `xcrun simctl io <udid> recordVideo --codec=h264` (the iOS Simulator has no sound capture);
 * - AirPlayMirror: FFmpeg's avfoundation screen input cropped to the AirPlay receiver's mirror window.
 * The iPhone on USB is recorded by the desktop app's shell and the phone recording file is uploaded; feed.ts takes
 * those as finished files.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type net from 'node:net'
import path from 'node:path'
import { runFor, type AirPlayWindow } from './discover.js'
import { onDevice } from './adb.js'
import { MkvVideoWriter } from './mkv.js'
import { connectFirst, connectNext, DEVICE_JAR, ensureServer, freePort, newScid, readAudioHandshake, serverCommand, socketName, type ByteReader, type Packet } from './scrcpy.js'

export interface SegmentResult { video: string[]; audio: string[] }

export interface Producer {
  /** True when this source records sound to its own track. */
  readonly audio: boolean
  /** Why there is no sound, when audio is false for a source that could have had it. */
  readonly audioNote?: string
  /** Start a segment written under `dir` as segment `n`; resolves with the moment (ms, this clock) of its first picture. */
  begin(dir: string, n: number): Promise<number>
  /** End the segment; resolves with its finished files. */
  end(): Promise<SegmentResult>
  /** Release everything this source holds. */
  close(): Promise<void>
  /** Set when the source stopped by itself. */
  problem?: string
}

export class ProducerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const FIRST_PICTURE_MS = 20_000
const QUIT_MS = 8000

function exited(proc: ChildProcess): Promise<void> {
  return proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((r) => proc.once('close', () => r()))
}

async function stopProcess(proc: ChildProcess, how: () => void): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  how()
  const timer = setTimeout(() => proc.kill('SIGKILL'), QUIT_MS)
  await exited(proc)
  clearTimeout(timer)
}

async function nonEmpty(files: string[]): Promise<string[]> {
  const out: string[] = []
  for (const f of files) if (((await stat(f).catch(() => undefined))?.size ?? 0) > 0) out.push(f)
  return out
}

/** The iOS Simulator's own recorder. */
export class SimulatorProducer implements Producer {
  readonly audio = false
  readonly audioNote = 'the iOS Simulator records no sound'
  private proc: ChildProcess | undefined
  private file = ''
  problem?: string

  constructor(private readonly udid: string, private readonly clock: () => number = Date.now) {
    if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new ProducerError(400, 'not a simulator id')
  }

  async begin(dir: string, n: number): Promise<number> {
    this.file = path.join(dir, `seg-${n}.mov`)
    const proc = spawn('xcrun', ['simctl', 'io', this.udid, 'recordVideo', '--codec=h264', '--force', this.file], { stdio: ['ignore', 'pipe', 'pipe'] })
    this.proc = proc
    let said = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ProducerError(502, 'the Simulator did not start recording')), FIRST_PICTURE_MS)
      const look = (d: Buffer): void => {
        said = (said + d.toString()).slice(-2000)
        if (/recording started/i.test(said)) { clearTimeout(timer); resolve() }
      }
      proc.stdout!.on('data', look)
      proc.stderr!.on('data', look)
      proc.once('error', (e) => { clearTimeout(timer); reject(new ProducerError(502, `simctl could not start: ${e.message}`)) })
      proc.once('close', () => { clearTimeout(timer); reject(new ProducerError(502, `simctl stopped: ${said.trim().split('\n').pop() || 'no reason given'}`)) })
    })
    proc.once('close', () => { if (this.proc === proc) this.problem = 'the Simulator stopped recording' })
    return this.clock()
  }

  async end(): Promise<SegmentResult> {
    const proc = this.proc
    this.proc = undefined
    if (proc) await stopProcess(proc, () => proc.kill('SIGINT'))
    return { video: await nonEmpty([this.file]), audio: [] }
  }

  async close(): Promise<void> {
    if (this.proc) await this.end()
  }
}

/** FFmpeg's avfoundation screen input over the display the mirror window is on, cropped to the window. */
export class AirPlayProducer implements Producer {
  readonly audio = false
  readonly audioNote = 'the mirror window is recorded as a picture; the phone\'s sound plays through this computer'
  private proc: ChildProcess | undefined
  private file = ''
  problem?: string

  constructor(private readonly ffmpeg: string, private readonly window: AirPlayWindow, private readonly encoder: string, private readonly clock: () => number = Date.now) {}

  async begin(dir: string, n: number): Promise<number> {
    this.file = path.join(dir, `seg-${n}.mkv`)
    const proc = spawn(this.ffmpeg, airplayArgs(this.window, this.encoder, this.file), { stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc = proc
    proc.stdin!.on('error', () => undefined)
    let said = ''
    proc.stderr!.on('data', (d: Buffer) => { said = (said + d.toString()).slice(-2000) })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ProducerError(502, 'FFmpeg produced no picture of the mirror window')), FIRST_PICTURE_MS)
      proc.stdout!.on('data', (d: Buffer) => { if (/frame=[1-9]/.test(d.toString())) { clearTimeout(timer); resolve() } })
      proc.once('error', (e) => { clearTimeout(timer); reject(new ProducerError(502, `FFmpeg could not start: ${e.message}`)) })
      proc.once('close', () => { clearTimeout(timer); reject(new ProducerError(502, `FFmpeg stopped: ${said.trim().split('\n').pop() || 'no reason given'} (FormRec needs Screen Recording permission in System Settings, Privacy and Security)`)) })
    })
    proc.once('close', () => { if (this.proc === proc) this.problem = 'FFmpeg stopped recording the mirror window' })
    return this.clock()
  }

  async end(): Promise<SegmentResult> {
    const proc = this.proc
    this.proc = undefined
    if (proc) await stopProcess(proc, () => proc.stdin!.end('q\n'))
    return { video: await nonEmpty([this.file]), audio: [] }
  }

  async close(): Promise<void> {
    if (this.proc) await this.end()
  }
}

export function airplayArgs(w: AirPlayWindow, encoder: string, out: string): string[] {
  const enc = encoder === 'h264_videotoolbox' ? ['-c:v', 'h264_videotoolbox', '-b:v', '12M', '-realtime', '1'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18']
  return [
    '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
    '-f', 'avfoundation', '-capture_cursor', '0', '-framerate', '30', '-i', `Capture screen ${w.screen}:none`,
    '-vf', `crop=${w.crop.width}:${w.crop.height}:${w.crop.x}:${w.crop.y},format=yuv420p`, ...enc, '-f', 'matroska', out,
  ]
}

/** `screenrecord` on the phone, files pulled after each segment. */
export class ScreenrecordProducer implements Producer {
  readonly audio = false
  readonly audioNote = 'screenrecord records no sound (the scrcpy server was not available)'
  private proc: ChildProcess | undefined
  private parts: string[] = []
  private dir = ''
  private n = 0
  private ending = false
  problem?: string

  constructor(private readonly adb: string, private readonly serial: string, private readonly clock: () => number = Date.now, private readonly run = runFor) {}

  private remote(k: number): string {
    return `/sdcard/formrec-seg-${this.n}-${k}.mp4`
  }

  private next(): void {
    const k = this.parts.length
    this.parts.push(this.remote(k))
    const proc = spawn(this.adb, onDevice(this.serial, 'shell', 'screenrecord', '--time-limit', '180', this.remote(k)), { stdio: 'ignore' })
    this.proc = proc
    // screenrecord ends itself at its time limit: the segment goes on in a new file.
    proc.once('close', () => { if (this.proc === proc && !this.ending) this.next() })
  }

  async begin(dir: string, n: number): Promise<number> {
    this.dir = dir
    this.n = n
    this.parts = []
    this.ending = false
    this.next()
    await new Promise((r) => setTimeout(r, 800))
    if (this.proc?.exitCode !== null && this.proc?.exitCode !== undefined) throw new ProducerError(502, 'screenrecord did not start on the phone')
    return this.clock() - 800
  }

  async end(): Promise<SegmentResult> {
    this.ending = true
    const proc = this.proc
    this.proc = undefined
    if (proc) await stopProcess(proc, () => { void this.run(this.adb, onDevice(this.serial, 'shell', 'pkill', '-2', 'screenrecord')).catch(() => proc.kill('SIGINT')) })
    // The phone finishes writing the file after the signal.
    await new Promise((r) => setTimeout(r, 1000))
    const local: string[] = []
    for (const [k, remote] of this.parts.entries()) {
      const file = path.join(this.dir, `seg-${this.n}-${k}.mp4`)
      await this.run(this.adb, onDevice(this.serial, 'pull', remote, file), 120_000).catch(() => undefined)
      await this.run(this.adb, onDevice(this.serial, 'shell', 'rm', '-f', remote)).catch(() => undefined)
      local.push(file)
    }
    return { video: await nonEmpty(local), audio: [] }
  }

  async close(): Promise<void> {
    if (this.proc) await this.end()
  }
}

/** The scrcpy server: one connection for the whole take, segment files switched on begin and end. */
export class ScrcpyProducer implements Producer {
  audio = false
  audioNote?: string
  problem?: string
  private shell: ChildProcess | undefined
  private port = 0
  private sockets: net.Socket[] = []
  private config: Buffer | undefined
  private size = { width: 0, height: 0 }
  private video: { out: WriteStream; mkv: MkvVideoWriter; file: string; first?: (at: number) => void; inject?: Buffer } | undefined
  private sound: { proc: ChildProcess; file: string } | undefined
  private closed = false

  constructor(
    private readonly adb: string,
    private readonly serial: string,
    private readonly ffmpeg: string,
    private readonly dataDir: string,
    private readonly wantAudio: boolean,
    private readonly clock: () => number = Date.now,
    private readonly run = runFor,
  ) {}

  /** Push the server, open the tunnel, start it and read both handshakes. */
  async open(): Promise<void> {
    const server = await ensureServer(this.dataDir)
    await this.run(this.adb, onDevice(this.serial, 'push', server, DEVICE_JAR), 60_000)
    const scid = newScid()
    this.port = await freePort()
    await this.run(this.adb, onDevice(this.serial, 'forward', `tcp:${this.port}`, socketName(scid)))
    let said = ''
    const shell = spawn(this.adb, onDevice(this.serial, 'shell', ...serverCommand({ scid, audio: this.wantAudio })), { stdio: ['ignore', 'pipe', 'pipe'] })
    this.shell = shell
    const keep = (d: Buffer): void => { said = (said + d.toString()).slice(-4000) }
    shell.stdout!.on('data', keep)
    shell.stderr!.on('data', keep)
    shell.once('close', () => { if (!this.closed) this.problem = `the scrcpy server stopped: ${lastError(said)}` })
    try {
      const first = await connectFirst(this.port)
      this.sockets.push(first.socket)
      if (first.meta.codec !== 'h264') throw new ProducerError(502, `the phone sent ${first.meta.codec}, not H.264`)
      this.size = { width: first.meta.width, height: first.meta.height }
      if (this.wantAudio) {
        const next = await connectNext(this.port)
        this.sockets.push(next.socket)
        const audio = await readAudioHandshake(next.reader)
        if ('none' in audio) this.audioNote = audio.none
        else if (audio.codec !== 'raw') this.audioNote = `the phone sent ${audio.codec} sound, not raw PCM`
        else this.audio = true
        void this.pump(next.reader, (p) => this.onAudio(p))
      }
      void this.pump(first.reader, (p) => this.onVideo(p))
    } catch (error) {
      await this.close()
      throw error instanceof ProducerError ? error : new ProducerError(502, `${(error as Error).message}${said ? ` (${lastError(said)})` : ''}`)
    }
  }

  private async pump(reader: ByteReader, take: (p: Packet) => void): Promise<void> {
    try {
      for (;;) take(await reader.packet())
    } catch (error) {
      if (!this.closed) this.problem = `the phone stopped sending: ${(error as Error).message}`
    }
  }

  private onVideo(p: Packet): void {
    if (p.config) {
      // A new config mid-segment (the phone rotated, the encoder restarted): its parameter sets go in band before the next frame.
      if (this.video && this.config && !this.config.equals(p.data)) this.video.inject = p.data
      this.config = p.data
      return
    }
    const v = this.video
    if (!v || !this.config) return
    const data = v.inject ? Buffer.concat([v.inject, p.data]) : p.data
    if (v.inject && p.key) v.inject = undefined
    if (v.mkv.frame(this.config, p.ptsUs ?? 0, p.key, data) && v.first) {
      v.first(this.clock())
      v.first = undefined
    }
  }

  private onAudio(p: Packet): void {
    // Sound is kept from the segment's first picture on, so the two tracks start together.
    if (p.config || !this.sound || !this.video || this.video.first) return
    this.sound.proc.stdin!.write(p.data)
  }

  async begin(dir: string, n: number): Promise<number> {
    const file = path.join(dir, `seg-${n}.mkv`)
    const out = createWriteStream(file, { mode: 0o600 })
    const at = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ProducerError(502, 'the phone sent no picture (unlock it and keep the screen on)')), FIRST_PICTURE_MS)
      this.video = { out, file, mkv: new MkvVideoWriter((b) => out.write(b), this.size), first: (t) => { clearTimeout(timer); resolve(t) } }
    })
    if (this.audio) {
      const audioFile = path.join(dir, `seg-${n}.mka`)
      const proc = spawn(this.ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', '-c:a', 'aac', '-b:a', '192k', '-f', 'matroska', audioFile], { stdio: ['pipe', 'ignore', 'ignore'] })
      proc.stdin!.on('error', () => undefined)
      this.sound = { proc, file: audioFile }
    }
    return at
  }

  async end(): Promise<SegmentResult> {
    const v = this.video
    const s = this.sound
    this.video = undefined
    this.sound = undefined
    const result: SegmentResult = { video: [], audio: [] }
    if (v) {
      await new Promise<void>((r) => v.out.end(() => r()))
      if (v.mkv.wrote) result.video.push(v.file)
    }
    if (s) {
      await stopProcess(s.proc, () => s.proc.stdin!.end())
      result.audio.push(...(await nonEmpty([s.file])))
    }
    return result
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.video || this.sound) await this.end().catch(() => undefined)
    for (const s of this.sockets) s.destroy()
    const shell = this.shell
    if (shell) await stopProcess(shell, () => shell.kill('SIGTERM'))
    if (this.port) await this.run(this.adb, onDevice(this.serial, 'forward', '--remove', `tcp:${this.port}`)).catch(() => undefined)
  }
}

function lastError(text: string): string {
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean)
  return (lines.reverse().find((l) => /error|exception|denied/i.test(l)) ?? lines[0] ?? 'no reason given').slice(0, 300)
}

/** h264_videotoolbox when FFmpeg has it (macOS), else libx264. */
export async function pickEncoder(ffmpeg: string): Promise<string> {
  const list = await runFor(ffmpeg, ['-hide_banner', '-encoders'], 10_000).catch(() => '')
  return /\bh264_videotoolbox\b/.test(list) ? 'h264_videotoolbox' : 'libx264'
}

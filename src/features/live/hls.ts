/**
 * The live link's picture: one FFmpeg that takes the composed feed (the MPEG-TS the destinations get, stream copy, no
 * second encode) and writes HLS with fragmented MP4 segments, a short window of them, into the take's own folder
 * under the live feature (`<recording folder>/live/`). The files have fixed names (index.m3u8, init.mp4, seg-N.m4s),
 * old segments are deleted as the window moves, and the whole folder is removed when the take ends: nothing of it is
 * kept in the recording. fMP4 is what Media Source takes directly, so the page needs no transmuxer.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

/** A segment is cut at the first keyframe past this (the feed has a keyframe every two seconds). */
export const SEGMENT_SECONDS = 2
/** Segments the playlist lists: the window a viewer can join into. */
export const WINDOW_SEGMENTS = 6

export const PLAYLIST = 'index.m3u8'
export const INIT = 'init.mp4'
export const SEGMENT_NAME = /^seg-\d{1,9}\.m4s$/

/** The folder a take's live files go in. */
export const liveFolder = (recordingFolder: string): string => path.join(recordingFolder, 'live')

/** The file name a request may ask for, or undefined: the playlist, the init segment, or a numbered segment. Nothing else. */
export function liveFileName(name: string): string | undefined {
  return name === PLAYLIST || name === INIT || SEGMENT_NAME.test(name) ? name : undefined
}

export function liveMime(name: string): string {
  return name === PLAYLIST ? 'application/vnd.apple.mpegurl' : 'video/mp4'
}

/** FFmpeg's arguments for HLS from MPEG-TS on stdin into `dir`. */
export function hlsArgs(dir: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'warning', '-nostats',
    '-fflags', '+nobuffer', '-analyzeduration', '1000000', '-probesize', '500000',
    '-f', 'mpegts', '-i', 'pipe:0',
    '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
    '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_list_size', String(WINDOW_SEGMENTS),
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', INIT,
    '-hls_flags', 'delete_segments+independent_segments+omit_endlist+temp_file',
    '-hls_segment_filename', path.join(dir, 'seg-%d.m4s'),
    path.join(dir, PLAYLIST),
  ]
}

/** A piece of the feed this writer may hold back before it drops pieces instead (a stalled disk must not stall the take). */
const INPUT_BUFFER = 4 * 1024 * 1024

export class HlsWriter {
  private proc: ChildProcess | undefined
  private exited: Promise<void> = Promise.resolve()
  private stopped = false
  /** FFmpeg's last words, for a message when it stops by itself. */
  error = ''

  constructor(private readonly ffmpeg: string, readonly dir: string) {}

  get running(): boolean {
    return this.proc !== undefined
  }

  /** Begin with an empty folder (a left-over from a crash is removed). */
  async start(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true })
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const proc = spawn(this.ffmpeg, hlsArgs(this.dir), { stdio: ['pipe', 'ignore', 'pipe'] })
    this.proc = proc
    proc.stdin!.on('error', () => undefined)
    proc.stderr!.on('data', (b: Buffer) => { this.error = (this.error + b.toString('utf8')).slice(-2000) })
    this.exited = new Promise<void>((resolve) => {
      proc.on('error', (e) => { this.error += `\n${e.message}` })
      proc.on('close', () => { this.proc = undefined; resolve() })
    })
  }

  /** A piece of the feed. */
  write(chunk: Buffer): void {
    const stdin = this.proc?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableLength > INPUT_BUFFER) return
    stdin.write(chunk)
  }

  /** Whether the first segment is listed: a viewer can start. */
  async ready(): Promise<boolean> {
    return stat(path.join(this.dir, PLAYLIST)).then((s) => s.size > 0, () => false)
  }

  /** End the writing and remove every file. Never throws. */
  async stop(graceMs = 4000): Promise<void> {
    this.stopped = true
    const proc = this.proc
    if (proc) {
      proc.stdin?.end()
      const kill = setTimeout(() => proc.kill('SIGKILL'), graceMs)
      await this.exited
      clearTimeout(kill)
    }
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined)
  }

  get ended(): boolean {
    return this.stopped
  }
}

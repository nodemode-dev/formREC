/**
 * What the documents feature does with FFmpeg, when it is on this computer (FORMREC_FFMPEG or the PATH, as
 * studio/remux.ts): read a video's length, grab a poster frame, and export a playable file (MP4, WebM, M4A, WAV) with a
 * studio take's tracks composed at their offsets. Every input is a file FormRec chose inside a recording's folder, and
 * FFmpeg may open local files only (-protocol_whitelist file). Without FFmpeg, import still works (no length, no
 * poster) and export says what to install.
 */
import { execFile, spawn } from 'node:child_process'
import { rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { Recording } from '../../model/recording.js'
import { ffmpegPath } from '../../studio/remux.js'

const run = promisify(execFile)

export const POSTER = 'documents-poster.png'
export const IMPORTED_MP4 = 'documents-video.mp4'
/** The files this feature adds to a recording's folder, as the media route checks them. */
export const FILES = /^(documents-poster\.png|documents-video\.mp4|documents-export-[a-z0-9]{8}\.(mp4|webm|m4a|wav|srt))$/

let probed: Promise<boolean> | undefined

/** Whether FFmpeg answers (asked once per run). */
export function hasFfmpeg(): Promise<boolean> {
  probed ??= run(ffmpegPath(), ['-version'], { timeout: 10_000 }).then(() => true, () => false)
  return probed
}

/** The length of a media file in ms, from FFmpeg's reading of its header; undefined when it cannot tell. */
export async function probeDuration(file: string): Promise<number | undefined> {
  if (!(await hasFfmpeg())) return undefined
  const text = await run(ffmpegPath(), ['-hide_banner', '-protocol_whitelist', 'file', '-i', file], { timeout: 60_000 }).then(
    (r) => r.stderr,
    (error: { stderr?: string }) => error.stderr ?? '',
  )
  const m = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(text)
  if (!m) return undefined
  return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000)
}

/** The picture a poster is taken from: the main picture, else the host's screen, else any camera. */
export function pictureFile(rec: Recording): string | undefined {
  if (rec.video) return rec.video
  const tracks = [...rec.tracks].sort((a, b) => Number(b.host) - Number(a.host))
  return tracks.find((t) => t.kind === 'screen')?.file ?? tracks.find((t) => t.kind === 'camera')?.file
}

/** Write documents-poster.png (640 wide) in the recording's folder. True when one was written. */
export async function makePoster(dir: string, rec: Recording): Promise<boolean> {
  const source = pictureFile(rec)
  if (!source || !(await hasFfmpeg())) return false
  const out = path.join(dir, POSTER)
  if (await stat(out).then(() => true, () => false)) return false
  const tmp = path.join(dir, `.poster-${randomBytes(4).toString('hex')}.png`)
  try {
    for (const at of ['1', '0']) {
      await run(ffmpegPath(), ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-ss', at, '-i', path.join(dir, source), '-frames:v', '1', '-vf', 'scale=640:-2', tmp], { timeout: 60_000 }).catch(() => undefined)
      if ((await stat(tmp).then((s) => s.size, () => 0)) > 0) break
    }
    if ((await stat(tmp).then((s) => s.size, () => 0)) === 0) return false
    await rename(tmp, out)
    return true
  } finally {
    await rm(tmp, { force: true })
  }
}

export type ExportFormat = 'mp4' | 'webm' | 'm4a' | 'wav'
export type ExportLayout = 'bubble' | 'screen' | 'camera' | 'side'
export type ExportCaptions = 'none' | 'sidecar' | 'burn'

export interface ExportPlan {
  args: string[]
  /** What the output holds, for the person. */
  video: boolean
  audio: boolean
}

const W = 1280
const H = 720

/**
 * The FFmpeg arguments for one export. Paths are relative to the recording's folder (FFmpeg runs there), so captions
 * can be burnt in with subtitles=captions.vtt without escaping a folder name.
 */
export function exportPlan(rec: Recording, format: ExportFormat, layout: ExportLayout, captions: ExportCaptions, out: string): ExportPlan {
  const audioOnly = format === 'm4a' || format === 'wav'
  const seconds = Math.max(0.1, rec.durationMs / 1000).toFixed(3)
  const inputs: string[] = []
  const add = (file: string): number => {
    inputs.push('-protocol_whitelist', 'file', '-i', file)
    return inputs.filter((x) => x === '-i').length - 1
  }
  const graph: string[] = []
  let videoOut: string | undefined
  let audioOut: string | undefined
  const fit = (label: string, w: number, h: number): string => `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1${label}`
  const shift = (ms: number): string => `setpts=PTS-STARTPTS+${(Math.max(0, ms) / 1000).toFixed(3)}/TB`
  if (rec.tracks.length === 0) {
    // A walkthrough or an imported video: one file with its picture and its sound, if any.
    const i = add(rec.video ?? 'video.webm')
    if (!audioOnly) {
      graph.push(`[${i}:v]${fit('', W, H)}${captions === 'burn' ? ',subtitles=captions.vtt' : ''}[v]`)
      videoOut = '[v]'
    }
    audioOut = `${i}:a?`
  } else {
    const host = [...rec.tracks].sort((a, b) => Number(b.host) - Number(a.host))
    const screen = host.find((t) => t.kind === 'screen')
    const camera = host.find((t) => t.kind === 'camera')
    const mics = rec.tracks.filter((t) => t.kind === 'mic')
    if (!audioOnly && (screen || camera)) {
      graph.push(`color=c=black:s=${W}x${H}:r=30:d=${seconds}[base]`)
      let last = '[base]'
      const lay = (track: { file: string; offsetMs: number }, w: number, h: number, x: string, y: string, tag: string): void => {
        const i = add(track.file)
        graph.push(`[${i}:v]${fit('', w, h)},${shift(track.offsetMs)}[${tag}]`)
        graph.push(`${last}[${tag}]overlay=${x}:${y}:eof_action=pass[${tag}o]`)
        last = `[${tag}o]`
      }
      const want = layout === 'camera' ? (camera ? 'camera' : 'screen') : layout === 'screen' || !camera ? (screen ? 'screen' : 'camera') : !screen ? 'camera' : layout
      if (want === 'screen' && screen) lay(screen, W, H, '0', '0', 's')
      if (want === 'camera' && camera) lay(camera, W, H, '0', '0', 'c')
      if (want === 'bubble' && screen && camera) {
        lay(screen, W, H, '0', '0', 's')
        lay(camera, 320, 180, `${W - 320 - 32}`, `${H - 180 - 32}`, 'c')
      }
      if (want === 'side' && screen && camera) {
        lay(screen, W / 2, H, '0', '0', 's')
        lay(camera, W / 2, H, `${W / 2}`, '0', 'c')
      }
      graph.push(`${last}${captions === 'burn' ? 'subtitles=captions.vtt' : 'null'}[v]`)
      videoOut = '[v]'
    }
    if (mics.length > 0) {
      const labels = mics.map((m, n) => {
        const i = add(m.file)
        graph.push(`[${i}:a]adelay=${Math.max(0, Math.round(m.offsetMs))}:all=1[a${n}]`)
        return `[a${n}]`
      })
      graph.push(mics.length === 1 ? `${labels[0]}anull[a]` : `${labels.join('')}amix=inputs=${mics.length}:normalize=0[a]`)
      audioOut = '[a]'
    }
  }
  if (audioOnly && !audioOut) throw new Error('this recording has no sound to export')
  if (!audioOnly && !videoOut) throw new Error('this recording has no picture; export it as M4A or WAV')
  const codecs: Record<ExportFormat, string[]> = {
    mp4: ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart'],
    webm: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2M', '-c:a', 'libopus'],
    m4a: ['-vn', '-c:a', 'aac', '-b:a', '192k'],
    wav: ['-vn', '-c:a', 'pcm_s16le'],
  }
  const maps: string[] = []
  if (videoOut && !audioOnly) maps.push('-map', videoOut)
  if (audioOut) maps.push('-map', audioOut)
  const args = [
    '-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1',
    ...inputs,
    ...(graph.length > 0 ? ['-filter_complex', graph.join(';')] : []),
    ...maps,
    ...codecs[format],
    '-t', seconds,
    out,
  ]
  return { args, video: !audioOnly && videoOut !== undefined, audio: audioOut !== undefined }
}

/** Captions as SubRip, from the chapters' spoken text (the same lines as captions.vtt). */
export function chaptersSrt(rec: Recording): string {
  const stamp = (ms: number): string => {
    const t = Math.max(0, Math.round(ms))
    const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
    return `${pad(Math.floor(t / 3_600_000))}:${pad(Math.floor(t / 60_000) % 60)}:${pad(Math.floor(t / 1000) % 60)},${pad(t % 1000, 3)}`
  }
  return rec.chapters
    .filter((c) => c.say.trim() !== '')
    .map((c, i) => `${i + 1}\n${stamp(c.startMs)} --> ${stamp(Math.max(c.endMs, c.startMs + 500))}\n${c.say.trim()}\n`)
    .join('\n')
}

/** Run FFmpeg in dir; progress is 0..1 from its -progress lines. */
export function runFfmpeg(dir: string, args: string[], durationMs: number, onProgress: (p: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], signal })
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      const m = /out_time_us=(\d+)/.exec(text) ?? /out_time_ms=(\d+)/.exec(text)
      if (m && durationMs > 0) onProgress(Math.min(0.99, Number(m[1]) / 1000 / durationMs))
    })
    child.stderr.setEncoding('utf8').on('data', (text: string) => { err = (err + text).slice(-2000) })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg failed: ${err.trim().split('\n').slice(-3).join(' ') || `exit ${code}`}`))))
  })
}

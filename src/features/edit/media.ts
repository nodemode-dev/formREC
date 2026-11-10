/**
 * Everything editing asks of FFmpeg: what it can do here, what a file holds, and one filter graph that renders an edit
 * decision list (the studio composite of screen, camera bubble and microphones; the kept spans and stitched clips;
 * the frame, captions, noise reduction, replaced speech and ducked music). FFmpeg comes from FORMREC_FFMPEG or the
 * PATH; when it is missing every caller gets a FfmpegMissing with what to install.
 */
import { spawn } from 'node:child_process'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import { ffmpegPath } from '../../studio/remux.js'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { DEFAULT_BUBBLE, type Bubble } from './adapters.js'
import type { EditState, Segment } from './schema.js'

export class FfmpegMissing extends Error {
  constructor(bin: string) {
    super(`FFmpeg was not found (${bin}). Install FFmpeg (https://ffmpeg.org/download.html) or set FORMREC_FFMPEG to its path, then try again.`)
  }
}
export class RenderError extends Error {}

export const ffmpeg = (): string => ffmpegPath()

export interface RunResult { code: number; stdout: Buffer; stderr: string }

/** Runs FFmpeg; `onTime` gets the output time in ms from -progress. Never throws for a non-zero exit. */
export function runFfmpeg(args: string[], opts: { cwd?: string; onTime?: (ms: number) => void; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  const bin = ffmpeg()
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    let err = ''
    let partial = ''
    child.stdout.on('data', (b: Buffer) => {
      if (!opts.onTime) { out.push(b); return }
      partial += b.toString('utf8')
      const lines = partial.split('\n')
      partial = lines.pop() ?? ''
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line)
        if (m) opts.onTime(Number(m[1]) / 1000)
      }
    })
    child.stderr.on('data', (b: Buffer) => { err = (err + b.toString('utf8')).slice(-200_000) })
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 60 * 60_000)
    const abort = (): void => { child.kill('SIGKILL') }
    opts.signal?.addEventListener('abort', abort, { once: true })
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(e.code === 'ENOENT' ? new FfmpegMissing(bin) : e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', abort)
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err })
    })
  })
}

export interface FfmpegInfo { found: boolean; path: string; version?: string; subtitles: boolean; rnnoiseModel?: string }

let cached: { at: number; info: FfmpegInfo } | undefined

export async function ffmpegInfo(env: NodeJS.ProcessEnv = process.env): Promise<FfmpegInfo> {
  if (cached && Date.now() - cached.at < 30_000 && cached.info.path === ffmpeg()) return cached.info
  const model = env.FORMREC_RNNOISE_MODEL && (await access(env.FORMREC_RNNOISE_MODEL).then(() => true, () => false)) ? env.FORMREC_RNNOISE_MODEL : undefined
  let info: FfmpegInfo
  try {
    const v = await runFfmpeg(['-hide_banner', '-version'], { timeoutMs: 10_000 })
    const f = await runFfmpeg(['-hide_banner', '-filters'], { timeoutMs: 10_000 })
    const filters = f.stdout.toString('utf8')
    info = { found: v.code === 0, path: ffmpeg(), version: /ffmpeg version (\S+)/.exec(v.stdout.toString('utf8'))?.[1], subtitles: / subtitles /.test(filters), rnnoiseModel: model }
  } catch {
    info = { found: false, path: ffmpeg(), subtitles: false, rnnoiseModel: model }
  }
  cached = { at: Date.now(), info }
  return info
}

export interface Probe { hasVideo: boolean; hasAudio: boolean; durationMs?: number }

/** What a file holds, from FFmpeg's own report (no ffprobe needed). Decodes it when the container has no duration. */
export async function probe(file: string): Promise<Probe> {
  const r = await runFfmpeg(['-hide_banner', '-protocol_whitelist', 'file', '-i', file], { timeoutMs: 30_000 })
  const text = r.stderr
  const hasVideo = /Stream #\d+:\d+[^\n]*: Video:(?![^\n]*attached pic)/.test(text)
  const hasAudio = /Stream #\d+:\d+[^\n]*: Audio:/.test(text)
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(text)
  let durationMs = d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : undefined
  if (durationMs === undefined && (hasVideo || hasAudio)) {
    const full = await runFfmpeg(['-hide_banner', '-protocol_whitelist', 'file', '-i', file, '-f', 'null', '-'], { timeoutMs: 10 * 60_000 })
    const times = [...full.stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)]
    const last = times[times.length - 1]
    if (last) durationMs = Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 1000)
  }
  return { hasVideo, hasAudio, durationMs }
}

const exists = (file: string): Promise<boolean> => stat(file).then((s) => s.isFile() && s.size > 0, () => false)

/** One source of pictures and sound on its own timeline: a recording (composited) or a file. */
export interface SourceSpec {
  key: string
  durationMs: number
  video?: { file: string; offsetMs: number }
  bubble?: { file: string; offsetMs: number; shape: Bubble }
  audios: { file: string; offsetMs: number }[]
}

/** A recording as one picture and one sound: the main picture, the host's camera as a bubble, every microphone. */
export async function recordingSource(library: Library, rec: Recording, bubble: Bubble = DEFAULT_BUBBLE, key = rec.id): Promise<SourceSpec> {
  const dir = library.folder(rec.id)
  const at = (f: string): string => path.join(dir, f)
  const spec: SourceSpec = { key, durationMs: rec.durationMs, audios: [] }
  const tracks = rec.tracks ?? []
  if (tracks.length === 0) {
    const file = at(rec.video ?? 'video.webm')
    if (await exists(file)) {
      spec.video = { file, offsetMs: 0 }
      if ((await probe(file)).hasAudio) spec.audios.push({ file, offsetMs: 0 })
    }
    return spec
  }
  const main = tracks.find((t) => t.file === rec.video)
  if (main && (await exists(at(main.file)))) spec.video = { file: at(main.file), offsetMs: main.offsetMs }
  const cam = main?.kind === 'screen' ? tracks.find((t) => t.host && t.kind === 'camera') : undefined
  if (cam && !bubble.hidden && (await exists(at(cam.file)))) spec.bubble = { file: at(cam.file), offsetMs: cam.offsetMs, shape: bubble }
  for (const t of tracks.filter((x) => x.kind === 'mic')) if (await exists(at(t.file))) spec.audios.push({ file: at(t.file), offsetMs: t.offsetMs })
  if (spec.audios.length === 0 && spec.video && (await probe(spec.video.file)).hasAudio) spec.audios.push({ ...spec.video })
  return spec
}

export async function fileSource(file: string, key: string): Promise<SourceSpec> {
  const p = await probe(file)
  if (!p.hasVideo && !p.hasAudio) throw new RenderError(`${path.basename(file)} holds no pictures or sound`)
  return { key, durationMs: p.durationMs ?? 0, video: p.hasVideo ? { file, offsetMs: 0 } : undefined, audios: p.hasAudio ? [{ file, offsetMs: 0 }] : [] }
}

export function segmentKey(s: Segment, selfId: string): string {
  return s.source === 'self' ? selfId : s.source === 'recording' ? `rec:${s.recordingId}` : `file:${s.file}`
}

export interface Graph {
  width: number
  height: number
  segments: readonly Segment[]
  sources: ReadonlyMap<string, SourceSpec>
  selfKey: string
  state: Pick<EditState, 'background' | 'noise' | 'tts' | 'music'>
  /** Folder holding the edit's own files (tts, music, captions). */
  folder: string
  want: { video: boolean; audio: boolean }
  /** An SRT file name inside folder to burn in. */
  captionsFile?: string
  annotate?: string
  rnnoiseModel?: string
  /** Extra filters at the end of each chain (for example silencedetect, or a small greyscale for analysis). */
  videoTail?: string
  audioTail?: string
  /** Leave the frame and music out (analysis renders). */
  bare?: boolean
}

const sec = (ms: number): string => (Math.max(0, ms) / 1000).toFixed(3)
const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2)
const hex = (c: string): string => `0x${c.replace('#', '')}`

/** The FFmpeg arguments (inputs and -filter_complex) for a graph; outputs [fv] and [fa]. Pure apart from its inputs. */
export function buildGraph(g: Graph): { args: string[]; notes: string[]; totalMs: number } {
  const args: string[] = []
  const f: string[] = []
  const notes: string[] = []
  let inputs = 0
  const input = (file: string, loop = false): number => {
    if (loop) args.push('-stream_loop', '-1')
    args.push('-protocol_whitelist', 'file', '-i', file)
    return inputs++
  }
  const lavfi = (src: string): number => {
    args.push('-f', 'lavfi', '-i', src)
    return inputs++
  }
  const W = even(g.width)
  const H = even(g.height)
  const bg = g.bare ? 'none' : g.state.background.kind
  const pad = bg === 'none' ? 0 : Math.round(H * g.state.background.padding)
  const CW = even(W - 2 * pad)
  const CH = even(H - 2 * pad)
  const total = g.segments.reduce((s, x) => s + (x.endMs - x.startMs), 0)
  const uses = new Map<string, number>()
  for (const s of g.segments) uses.set(segmentKey(s, g.selfKey), (uses.get(segmentKey(s, g.selfKey)) ?? 0) + 1)
  const labels = new Map<string, { v: string[]; a: string[] }>()
  let k = 0
  for (const [key, n] of uses) {
    const src = g.sources.get(key)
    if (!src) throw new RenderError(`a clip's source is missing: ${key}`)
    const D = Math.max(src.durationMs, ...g.segments.filter((s) => segmentKey(s, g.selfKey) === key).map((s) => s.endMs))
    const id = `s${k++}`
    const v: string[] = []
    const a: string[] = []
    if (g.want.video) {
      const fit = `scale=${CW}:${CH}:force_original_aspect_ratio=decrease,pad=${CW}:${CH}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p`
      if (src.video) {
        const i = input(src.video.file)
        const o = src.video.offsetMs
        const lead = o < 0 ? `trim=start=${sec(-o)},setpts=PTS-STARTPTS,` : ''
        const late = o > 0 ? `,tpad=start_duration=${sec(o)}:color=black` : ''
        f.push(`[${i}:v]${lead}${fit}${late}[${id}m]`)
      } else {
        const i = lavfi(`color=c=0x111318:s=${CW}x${CH}:r=30:d=${sec(D)}`)
        f.push(`[${i}:v]setsar=1,format=yuv420p[${id}m]`)
      }
      let base = `${id}m`
      if (src.bubble) {
        const b = src.bubble
        const B = even(CH * b.shape.size)
        const m = Math.round(CH * 0.035)
        const x = b.shape.corner.endsWith('l') ? `${m}` : `W-w-${m}`
        const y = b.shape.corner.startsWith('t') ? `${m}` : `H-h-${m}`
        const i = input(b.file)
        const o = b.offsetMs
        const lead = o < 0 ? `trim=start=${sec(-o)},setpts=PTS-STARTPTS,` : ''
        const late = o > 0 ? `,setpts=PTS+${sec(o)}/TB` : ''
        const mask = b.shape.shape === 'circle' ? `,format=yuva420p,geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lte(hypot(X-W/2,Y-H/2),W/2),255,0)'` : ''
        f.push(`[${i}:v]${lead}scale=${B}:${B}:force_original_aspect_ratio=increase,crop=${B}:${B},setsar=1,fps=30${mask}${late}[${id}b]`)
        f.push(`[${base}][${id}b]overlay=${x}:${y}:eof_action=pass,format=yuv420p[${id}o]`)
        base = `${id}o`
      }
      f.push(`[${base}]tpad=stop_mode=clone:stop_duration=${sec(D)},trim=duration=${sec(D)},setpts=PTS-STARTPTS${n > 1 ? `,split=${n}` : ''}${Array.from({ length: n }, (_, j) => `[${id}v${j}]`).join('')}`)
      for (let j = 0; j < n; j++) v.push(`${id}v${j}`)
    }
    if (g.want.audio) {
      const parts: string[] = []
      const norm = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo'
      for (const [j, au] of src.audios.entries()) {
        const i = input(au.file)
        const o = au.offsetMs
        const shift = o > 0 ? `,adelay=${Math.round(o)}:all=1` : o < 0 ? `,atrim=start=${sec(-o)},asetpts=PTS-STARTPTS` : ''
        f.push(`[${i}:a]${norm}${shift}[${id}a${j}]`)
        parts.push(`[${id}a${j}]`)
      }
      if (parts.length === 0) {
        const i = lavfi('anullsrc=r=48000:cl=stereo')
        f.push(`[${i}:a]${norm},atrim=duration=${sec(D)}[${id}a0]`)
        parts.push(`[${id}a0]`)
      }
      let mixed = parts.length > 1 ? `${parts.join('')}amix=inputs=${parts.length}:normalize=0:duration=longest` : `${parts[0]}anull`
      // Replaced speech (R2-10): the recording is muted over each span and the synthesised voice placed there.
      const tts = key === g.selfKey ? g.state.tts : []
      if (tts.length > 0) {
        const mutes = tts.map((t) => `volume=0:enable='between(t,${sec(t.startMs)},${sec(t.endMs)})'`).join(',')
        f.push(`${mixed},${mutes}[${id}am]`)
        const voices: string[] = [`[${id}am]`]
        for (const [j, t] of tts.entries()) {
          const i = input(path.join(g.folder, t.file))
          const span = t.endMs - t.startMs
          const speed = t.durationMs && t.durationMs > span * 1.05 ? Math.min(2, t.durationMs / span) : 1
          f.push(`[${i}:a]${norm}${speed > 1 ? `,atempo=${speed.toFixed(3)}` : ''},atrim=duration=${sec(span)},adelay=${Math.round(t.startMs)}:all=1[${id}t${j}]`)
          voices.push(`[${id}t${j}]`)
        }
        mixed = `${voices.join('')}amix=inputs=${voices.length}:normalize=0:duration=first`
      }
      const noise = g.bare ? 'off' : g.state.noise
      let denoise = ''
      if (noise === 'light') denoise = ',afftdn=nr=12:nf=-50'
      else if (noise === 'strong') denoise = ',afftdn=nr=30:nf=-40'
      else if (noise === 'voice') {
        if (g.rnnoiseModel && !/['\\,;[\]]/.test(g.rnnoiseModel)) denoise = `,arnndn=m='${g.rnnoiseModel}'`
        else { denoise = ',afftdn=nr=30:nf=-40'; notes.push('The voice model for arnndn was not found (FORMREC_RNNOISE_MODEL), so strong FFT noise reduction was used.') }
      }
      f.push(`${mixed}${denoise},apad=whole_dur=${sec(D)},atrim=duration=${sec(D)},asetpts=PTS-STARTPTS${n > 1 ? `,asplit=${n}` : ''}${Array.from({ length: n }, (_, j) => `[${id}x${j}]`).join('')}`)
      for (let j = 0; j < n; j++) a.push(`${id}x${j}`)
    }
    labels.set(key, { v, a })
  }
  const pairs: string[] = []
  for (const [i, s] of g.segments.entries()) {
    const l = labels.get(segmentKey(s, g.selfKey))!
    const range = `start=${sec(s.startMs)}:end=${sec(s.endMs)}`
    if (g.want.video) { f.push(`[${l.v.shift()}]trim=${range},setpts=PTS-STARTPTS[v${i}]`); pairs.push(`[v${i}]`) }
    if (g.want.audio) { f.push(`[${l.a.shift()}]atrim=${range},asetpts=PTS-STARTPTS[a${i}]`); pairs.push(`[a${i}]`) }
  }
  const N = g.segments.length
  const vOut = g.want.video ? 'cv' : ''
  const aOut = g.want.audio ? 'ca' : ''
  if (N > 1) f.push(`${pairs.join('')}concat=n=${N}:v=${g.want.video ? 1 : 0}:a=${g.want.audio ? 1 : 0}${vOut ? `[${vOut}]` : ''}${aOut ? `[${aOut}]` : ''}`)
  else {
    if (g.want.video) f.push(`[v0]null[cv]`)
    if (g.want.audio) f.push(`[a0]anull[ca]`)
  }
  if (g.want.video) {
    let chain = 'cv'
    if (g.annotate) { f.push(`[cv]${g.annotate}[cvn]`); chain = 'cvn' }
    if (bg === 'color') { f.push(`[${chain}]pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${hex(g.state.background.color)}[cvb]`); chain = 'cvb' }
    else if (bg === 'gradient') {
      const i = lavfi(`gradients=s=${W}x${H}:c0=${hex(g.state.background.color)}:c1=${hex(g.state.background.color2)}:x0=0:y0=0:x1=${W}:y1=${H}:speed=0.00001:r=30:d=${sec(total + 1000)}`)
      f.push(`[${i}:v]format=yuv420p[bgv]`, `[bgv][${chain}]overlay=(W-w)/2:(H-h)/2:shortest=1[cvb]`)
      chain = 'cvb'
    }
    const caps = g.captionsFile ? `,subtitles=filename=${g.captionsFile}:force_style='FontName=DejaVu Sans,FontSize=${Math.max(10, Math.round(H / 34))},BorderStyle=3,Outline=1,Shadow=0,MarginV=${Math.round(H / 30)}'` : ''
    f.push(`[${chain}]setsar=1${caps},format=yuv420p${g.videoTail ? `,${g.videoTail}` : ''}[fv]`)
  }
  if (g.want.audio) {
    const music = g.bare ? null : g.state.music
    if (music) {
      const i = input(path.join(g.folder, music.file), true)
      f.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${music.volume.toFixed(3)},atrim=duration=${sec(total)}[mus]`)
      if (music.duck) {
        f.push('[ca]asplit=2[voice][side]', '[mus][side]sidechaincompress=threshold=0.02:ratio=12:attack=20:release=500[duck]', '[voice][duck]amix=inputs=2:normalize=0:duration=first[cm]')
      } else f.push('[ca][mus]amix=inputs=2:normalize=0:duration=first[cm]')
      f.push(`[cm]anull${g.audioTail ? `,${g.audioTail}` : ''}[fa]`)
    } else f.push(`[ca]anull${g.audioTail ? `,${g.audioTail}` : ''}[fa]`)
  }
  args.push('-filter_complex', f.join(';'))
  return { args, notes, totalMs: total }
}

export type Format = 'mp4' | 'webm' | 'gif' | 'm4a' | 'wav'

/** Output arguments for a format, after buildGraph's. */
export function outputArgs(format: Format, out: string, opts: { gifWidth?: number; maxMs?: number } = {}): string[] {
  const limit = opts.maxMs ? ['-t', sec(opts.maxMs)] : []
  switch (format) {
    case 'mp4':
      return ['-map', '[fv]', '-map', '[fa]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', ...limit, out]
    case 'webm':
      return ['-map', '[fv]', '-map', '[fa]', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2M', '-c:a', 'libvorbis', ...limit, out]
    case 'm4a':
      return ['-map', '[fa]', '-vn', '-c:a', 'aac', '-b:a', '192k', ...limit, out]
    case 'wav':
      return ['-map', '[fa]', '-vn', '-c:a', 'pcm_s16le', ...limit, out]
    case 'gif':
      return ['-map', '[fv]', '-loop', '0', ...limit, out]
  }
}

/** The GIF tail: a palette made from the edited picture itself. */
export function gifTail(width: number): string {
  return `fps=10,scale=${even(width)}:-2:flags=lanczos,split[g1][g2];[g1]palettegen=stats_mode=diff[pal];[g2][pal]paletteuse=dither=bayer:bayer_scale=4`
}

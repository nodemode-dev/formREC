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
import { avatarForExport, bubbleBox, DEFAULT_BUBBLE, type AnnotateRender, type Bubble } from './adapters.js'
import type { Span } from '../../studio/meta.js'
import { frameLayer } from './bubble-frame.js'
import type { EditState, Segment } from './schema.js'
import { exportVoiceover, LOUDNESS, type ExportVoiceover } from '../voiceover/store.js'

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

export interface Probe { hasVideo: boolean; hasAudio: boolean; durationMs?: number; width?: number; height?: number }

/** What a file holds, from FFmpeg's own report (no ffprobe needed). Decodes it when the container has no duration. */
export async function probe(file: string): Promise<Probe> {
  const r = await runFfmpeg(['-hide_banner', '-protocol_whitelist', 'file', '-i', file], { timeoutMs: 30_000 })
  const text = r.stderr
  const hasVideo = /Stream #\d+:\d+[^\n]*: Video:(?![^\n]*attached pic)/.test(text)
  const hasAudio = /Stream #\d+:\d+[^\n]*: Audio:/.test(text)
  const dims = /Stream #\d+:\d+[^\n]*: Video:(?![^\n]*attached pic)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(text)
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(text)
  let durationMs = d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : undefined
  if (durationMs === undefined && (hasVideo || hasAudio)) {
    const full = await runFfmpeg(['-hide_banner', '-protocol_whitelist', 'file', '-i', file, '-f', 'null', '-'], { timeoutMs: 10 * 60_000 })
    const times = [...full.stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)]
    const last = times[times.length - 1]
    if (last) durationMs = Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 1000)
  }
  return { hasVideo, hasAudio, durationMs, ...(dims ? { width: Number(dims[1]), height: Number(dims[2]) } : {}) }
}

const exists = (file: string): Promise<boolean> => stat(file).then((s) => s.isFile() && s.size > 0, () => false)

/** One source of pictures and sound on its own timeline: a recording (composited) or a file. */
/** A picture file on the source's timeline, with its size when FFmpeg reported it. */
export interface Picture { file: string; offsetMs: number; width?: number; height?: number }

export interface SourceSpec {
  key: string
  durationMs: number
  video?: Picture
  bubble?: { file: string; offsetMs: number; shape: Bubble }
  /** The camera beside the main picture (the side-by-side layout), or below it when `stack` is set. */
  side?: Picture
  /** The camera goes under the main picture, full width (the stacked layout of a vertical clip). */
  stack?: boolean
  audios: { file: string; offsetMs: number }[]
  voice?: ExportVoiceover
}

/**
 * How a studio take's pictures are composed (documents' Export dialog offers these): the camera as a bubble on the
 * screen (bubble, the default), the screen only, the camera only, or the screen and the camera side by side.
 */
export type Layout = 'bubble' | 'screen' | 'camera' | 'side' | 'stack'

async function picture(file: string, offsetMs: number): Promise<Picture> {
  const p = await probe(file).catch(() => undefined)
  return { file, offsetMs, ...(p?.width && p.height ? { width: p.width, height: p.height } : {}) }
}

/**
 * A recording as one picture and one sound: the main picture, the host's camera as a bubble, every microphone. When the
 * recording has no camera bubble and its AI avatar is on (ai feature), the avatar is drawn where the bubble would be,
 * labelled "AI avatar", and its voice-over is mixed in (R2-45); `avatar` false leaves it out (the share renditions).
 */
export async function recordingSource(library: Library, rec: Recording, bubble: Bubble = DEFAULT_BUBBLE, key = rec.id, layout: Layout = 'bubble', withAvatar = true): Promise<SourceSpec> {
  const spec = await baseSource(library, rec, bubble, key, layout)
  const voice = await exportVoiceover(library, rec).catch(() => undefined)
  if (voice) spec.voice = voice
  if (!withAvatar || layout !== 'bubble' || spec.bubble || bubble.hidden || !spec.video) return spec
  const avatar = await avatarForExport(library, rec)
  if (!avatar) return spec
  return {
    ...spec,
    bubble: { file: avatar.file, offsetMs: 0, shape: bubble },
    audios: avatar.voice ? [...spec.audios, { file: avatar.voice, offsetMs: 0 }] : spec.audios,
  }
}

async function baseSource(library: Library, rec: Recording, bubble: Bubble, key: string, layout: Layout): Promise<SourceSpec> {
  const dir = library.folder(rec.id)
  const at = (f: string): string => path.join(dir, f)
  const spec: SourceSpec = { key, durationMs: rec.durationMs, audios: [] }
  const tracks = rec.tracks ?? []
  if (tracks.length === 0) {
    const file = at(rec.video ?? 'video.webm')
    if (await exists(file)) {
      spec.video = await picture(file, 0)
      if ((await probe(file)).hasAudio) spec.audios.push({ file, offsetMs: 0 })
    }
    return spec
  }
  const host = [...tracks].sort((a, b) => Number(b.host) - Number(a.host))
  const camera = host.find((t) => t.kind === 'camera')
  let main = tracks.find((t) => t.file === rec.video)
  if (layout === 'camera' && camera && (await exists(at(camera.file)))) main = camera
  if (layout === 'screen' && main?.kind !== 'screen') main = host.find((t) => t.kind === 'screen') ?? main
  if (main && (await exists(at(main.file)))) spec.video = await picture(at(main.file), main.offsetMs)
  const cam = main?.kind === 'screen' ? tracks.find((t) => t.host && t.kind === 'camera') : undefined
  if ((layout === 'side' || layout === 'stack') && cam && (await exists(at(cam.file)))) {
    spec.side = await picture(at(cam.file), cam.offsetMs)
    if (layout === 'stack') spec.stack = true
  }
  else if (layout === 'bubble' && cam && !bubble.hidden && (await exists(at(cam.file)))) spec.bubble = { file: at(cam.file), offsetMs: cam.offsetMs, shape: bubble }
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
  /** The annotate track (adapters.ts annotateFilter), drawn on the self source's picture before the cuts. */
  annotate?: AnnotateRender
  rnnoiseModel?: string
  /** Apply the noise filter to the sound (the export dialog's "Apply noise filter"). */
  noiseFilter?: boolean
  /** Extra filters at the end of each chain (for example silencedetect, or a small greyscale for analysis). */
  videoTail?: string
  audioTail?: string
  /** Leave the frame and music out (analysis renders). */
  bare?: boolean
  /** Fill the picture's box by cropping its middle instead of leaving bars (the clips of other shapes). */
  cover?: boolean
  /** The subtitles filter's force_style for the burnt-in captions, in place of the exporter's own. */
  captionStyle?: string
}

/**
 * The box of the main picture inside the content area (cw by ch): the whole area, its left half beside the camera, or
 * for the stacked layout the full width at the picture's own height (at most 60% of the area) with the camera below.
 */
export function mainBox(src: Pick<SourceSpec, 'side' | 'stack' | 'video'>, cw: number, ch: number): { w: number; h: number } {
  const ev = (n: number): number => Math.max(2, Math.round(n / 2) * 2)
  if (!src.side) return { w: cw, h: ch }
  if (!src.stack) return { w: ev(cw / 2), h: ch }
  const v = src.video
  const aspect = v?.width && v.height ? v.height / v.width : 9 / 16
  return { w: cw, h: ev(Math.min(ch * 0.6, cw * aspect)) }
}

const sec = (ms: number): string => (Math.max(0, ms) / 1000).toFixed(3)
const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2)
const hex = (c: string): string => `0x${c.replace('#', '')}`

/** The largest even size with the picture's aspect that fits in a box. */
export function fitted(width: number, height: number, boxW: number, boxH: number): { w: number; h: number } {
  const k = Math.min(boxW / width, boxH / height)
  const down = (n: number, max: number): number => Math.max(2, Math.min(max - (max % 2), Math.floor((n * k) / 2) * 2))
  return { w: down(width, boxW), h: down(height, boxH) }
}

/** An FFmpeg expression true while t is in any of the spans. */
export function anyOf(spans: readonly Span[]): string {
  return spans.map((s) => `between(t,${sec(s.startMs)},${sec(s.endMs)})`).join('+')
}

export const DUCK_ATTACK_MS = 150
export const DUCK_RELEASE_MS = 400

export function duckEnvelope(voice: Pick<ExportVoiceover, 'lines' | 'duckLevel'>): string {
  const spans = voice.lines.filter((l) => l.durationMs > 0)
  if (spans.length === 0 || voice.duckLevel >= 1) return ''
  const a = DUCK_ATTACK_MS / 1000
  const r = DUCK_RELEASE_MS / 1000
  const k = spans.map((l) => `clip(min((t-${sec(l.offsetMs)}+${a})/${a},(${sec(l.offsetMs + l.durationMs)}+${r}-t)/${r}),0,1)`)
  return `1-${(1 - Math.max(0, voice.duckLevel)).toFixed(3)}*min(1,${k.join('+')})`
}

/**
 * annotate's filter graph (render.ts filterScript, which reads [0:v] and its overlay [1:v] and writes [annotated]) as
 * steps of a larger graph: the picture comes from `from`, the overlay from input `overlayInput`, the result goes to
 * `to`, every other label gets `prefix` so it cannot meet another chain's, and the text callouts' files are read from
 * the render's folder (FFmpeg runs in the recording's folder).
 */
export function chainAnnotate(ann: Pick<AnnotateRender, 'script' | 'dir'>, from: string, overlayInput: number, prefix: string, to: string): string[] {
  if (!/^\.edit-annotate-[a-z0-9]{6,20}$/.test(ann.dir)) throw new RenderError('the annotate render folder is not one edit made')
  return ann.script.split(/;\s*\n?/).map((s) => s.trim()).filter((s) => s !== '').map((step) => step
    .replace(/\[([^\]]+)\]/g, (_m, label: string) => {
      if (label === '0:v') return `[${from}]`
      if (label === '1:v') return `[${overlayInput}:v]`
      if (label === 'annotated') return `[${to}]`
      if (!/^[a-z0-9_]+$/i.test(label)) throw new RenderError(`annotate's graph has an unexpected label ${label}`)
      return `[${prefix}${label}]`
    })
    .replace(/textfile=((?:text|key)-\d+\.txt)/g, (_m, name: string) => `textfile=${ann.dir}/${name}`))
}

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
      // The main picture's box: the whole content area, or its left half beside the camera.
      const box = mainBox(src, CW, CH)
      const BW = box.w
      const MH = box.h
      const fit = (w: number, h: number): string => `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p`
      const fill = (w: number, h: number): string => `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=30,format=yuv420p`
      const placeMain = g.cover ? fill : fit
      const placeCamera = g.cover || src.stack ? fill : fit
      const timing = (o: number): { lead: string; late: string } => ({
        lead: o < 0 ? `trim=start=${sec(-o)},setpts=PTS-STARTPTS,` : '',
        late: o > 0 ? `,tpad=start_duration=${sec(o)}:color=black` : '',
      })
      const ann = key === g.selfKey && !g.bare ? g.annotate : undefined
      if (src.video && ann) {
        // Annotations are normalised to the main picture and timed on the recording: the picture is scaled to its
        // own fitted size, placed on the recording's timeline, annotated with annotate's graph, then padded.
        const fw = { w: Math.min(BW, even(ann.width)), h: Math.min(MH, even(ann.height)) }
        const i = input(src.video.file)
        const { lead, late } = timing(src.video.offsetMs)
        f.push(`[${i}:v]${lead}scale=${fw.w}:${fw.h},setsar=1,fps=30,format=yuv420p${late}[${id}p]`)
        args.push('-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', ann.concat)
        const ov = inputs++
        f.push(...chainAnnotate(ann, `${id}p`, ov, `${id}n_`, `${id}q`))
        f.push(`[${id}q]pad=${BW}:${MH}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p[${id}m]`)
      } else if (src.video) {
        const i = input(src.video.file)
        const { lead, late } = timing(src.video.offsetMs)
        f.push(`[${i}:v]${lead}${placeMain(BW, MH)}${late}[${id}m]`)
      } else {
        const i = lavfi(`color=c=0x111318:s=${BW}x${MH}:r=30:d=${sec(D)}`)
        f.push(`[${i}:v]setsar=1,format=yuv420p[${id}m]`)
      }
      let base = `${id}m`
      if (src.side) {
        const i = input(src.side.file)
        const { lead, late } = timing(src.side.offsetMs)
        f.push(`[${i}:v]${lead}${placeCamera(BW, src.stack ? CH - MH : CH)}${late}[${id}c]`)
        f.push(`[${base}][${id}c]${src.stack ? 'vstack' : 'hstack'}=inputs=2:shortest=0,scale=${CW}:${CH},setsar=1,format=yuv420p[${id}h]`)
        base = `${id}h`
      }
      if (src.bubble) {
        const b = src.bubble
        // Effects' own geometry (bubbleRect, bubbleRadius) on the content picture, as the player places it.
        const box = bubbleBox(b.shape, CW, CH)
        const bw = even(box.width)
        const bh = even(box.height)
        const R = Math.min(Math.round(box.radius), Math.floor(Math.min(bw, bh) / 2))
        const i = input(b.file)
        const o = b.offsetMs
        const lead = o < 0 ? `trim=start=${sec(-o)},setpts=PTS-STARTPTS,` : ''
        const late = o > 0 ? `,setpts=PTS+${sec(o)}/TB` : ''
        const mask = R > 0
          ? `,format=yuva420p,geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lte(hypot(max(abs(X-W/2)-(W/2-${R}),0),max(abs(Y-H/2)-(H/2-${R}),0)),${R}),255,0)'`
          : ''
        const fill = b.shape.fill.length > 0
        // The frame (ring, thick, glow, double) as the player draws it, around the box: one transparent layer laid over the
        // padded camera, so it lasts as long as the camera does and is hidden with it.
        const frame = frameLayer({ width: bw, height: bh, radius: R }, b.shape.layout.frame.style, b.shape.layout.frame.color, CH)
        f.push(`[${i}:v]${lead}setsar=1,fps=30${late}${fill ? `,split=2[${id}bs][${id}fs]` : `[${id}bs]`}`)
        const cam = `scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},setsar=1${mask}`
        if (frame) {
          const m = frame.margin
          f.push(`[${id}bs]${cam}${R > 0 ? '' : ',format=yuva420p'},pad=${bw + 2 * m}:${bh + 2 * m}:${m}:${m}:color=black@0[${id}bp]`)
          f.push(`${frame.source}[${id}fr]`)
          f.push(`[${id}bp][${id}fr]overlay=0:0:format=auto[${id}b]`)
        } else f.push(`[${id}bs]${cam}[${id}b]`)
        const m = frame?.margin ?? 0
        const off = b.shape.off.length > 0 ? `:enable='not(${anyOf(b.shape.off)})'` : ''
        f.push(`[${base}][${id}b]overlay=${box.x - m}:${box.y - m}:eof_action=pass${off},format=yuv420p[${id}o]`)
        base = `${id}o`
        if (fill) {
          f.push(`[${id}fs]scale=${CW}:${CH}:force_original_aspect_ratio=increase,crop=${CW}:${CH},setsar=1[${id}f]`)
          f.push(`[${base}][${id}f]overlay=0:0:eof_action=pass:enable='${anyOf(b.shape.fill)}',format=yuv420p[${id}F]`)
          base = `${id}F`
        }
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
      // The export dialog's "Apply noise filter" (effects, R2-15), on top of the edit's own setting: the voice model when
      // there is one, else the strongest FFT reduction with the noise floor tracked (the room's level is not known).
      if (g.noiseFilter && !g.bare) {
        if (g.rnnoiseModel && !/['\\,;[\]]/.test(g.rnnoiseModel)) denoise += `,arnndn=m='${g.rnnoiseModel}'`
        else { denoise += ',afftdn=nr=97:nf=-25:tn=1:nt=w'; notes.push('Apply noise filter used FFT noise reduction; set FORMREC_RNNOISE_MODEL to an RNNoise model file for the voice model.') }
      }
      let bed = `${mixed}${denoise}`
      const voice = g.bare ? undefined : src.voice
      if (voice && voice.lines.length > 0) {
        f.push(`${bed}[${id}bed]`)
        const said: string[] = []
        for (const [j, l] of voice.lines.entries()) {
          const i = input(l.file)
          f.push(`[${i}:a]${voice.loudness ? `${LOUDNESS},` : ''}${norm},adelay=${Math.round(Math.max(0, l.offsetMs))}:all=1[${id}vo${j}]`)
          said.push(`[${id}vo${j}]`)
        }
        const envelope = voice.duck ? duckEnvelope(voice) : ''
        f.push(`[${id}bed]${envelope ? `volume='${envelope}':eval=frame` : 'anull'}[${id}bd]`)
        bed = `[${id}bd]${said.join('')}amix=inputs=${said.length + 1}:normalize=0:duration=longest`
      }
      f.push(`${bed},apad=whole_dur=${sec(D)},atrim=duration=${sec(D)},asetpts=PTS-STARTPTS${n > 1 ? `,asplit=${n}` : ''}${Array.from({ length: n }, (_, j) => `[${id}x${j}]`).join('')}`)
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
    if (bg === 'color') { f.push(`[${chain}]pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${hex(g.state.background.color)}[cvb]`); chain = 'cvb' }
    else if (bg === 'gradient') {
      const i = lavfi(`gradients=s=${W}x${H}:c0=${hex(g.state.background.color)}:c1=${hex(g.state.background.color2)}:x0=0:y0=0:x1=${W}:y1=${H}:speed=0.00001:r=30:d=${sec(total + 1000)}`)
      f.push(`[${i}:v]format=yuv420p[bgv]`, `[bgv][${chain}]overlay=(W-w)/2:(H-h)/2:shortest=1[cvb]`)
      chain = 'cvb'
    }
    const style = g.captionStyle ?? `FontName=DejaVu Sans,FontSize=${Math.max(10, Math.round(H / 34))},BorderStyle=3,Outline=1,Shadow=0,MarginV=${Math.round(H / 30)}`
    const caps = g.captionsFile ? `,subtitles=filename=${g.captionsFile}:force_style='${style}'` : ''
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

/**
 * The share renditions (R3-33, R4-54): the heights a recording is offered at, each re-encoded from the main export.
 * Only heights at or below the source's are made; a source shorter than the smallest step gets one rendition at its
 * own height under the smallest step's name.
 */
export const LADDER = [360, 720, 1080, 2160] as const
export type Rung = (typeof LADDER)[number]

/** The rendition's file name inside the recording's folder. */
export const rungFile = (height: number): string => `share-${height}.mp4`

/** CRF and the rate ceiling (kbit/s) per step: a ceiling keeps a busy screen from blowing past what a connection carries. */
const RUNG_RATE: Record<Rung, { crf: number; maxrate: number }> = {
  360: { crf: 26, maxrate: 800 },
  720: { crf: 24, maxrate: 2800 },
  1080: { crf: 23, maxrate: 5500 },
  2160: { crf: 24, maxrate: 16000 },
}

/** The ladder for a source of this height: every step at or below it, and at least one. */
export function ladderFor(sourceHeight: number): Rung[] {
  const steps = LADDER.filter((h) => h <= sourceHeight)
  return steps.length > 0 ? steps : [LADDER[0]]
}

/** The largest step at or below a source height (what the master export is rendered at), else the smallest. */
export function masterHeight(sourceHeight: number): Rung {
  return ladderFor(sourceHeight).at(-1)!
}

/**
 * FFmpeg arguments for one step: H.264 (yuv420p) and AAC in an MP4 with the index first (faststart), the picture
 * scaled to the height with an even width and its aspect kept, never enlarged. `best` is the person asking for the
 * best quality (a slower preset); otherwise veryfast.
 */
export function rungArgs(input: string, out: string, rung: number, sourceHeight: number, opts: { best?: boolean } = {}): string[] {
  const rate = RUNG_RATE[(LADDER as readonly number[]).includes(rung) ? (rung as Rung) : LADDER[0]]
  const height = even(Math.min(rung, sourceHeight))
  return [
    '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1', '-protocol_whitelist', 'file', '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=-2:${height}:flags=lanczos,setsar=1,format=yuv420p`,
    '-c:v', 'libx264', '-preset', opts.best ? 'slow' : 'veryfast', '-crf', String(rate.crf),
    '-maxrate', `${rate.maxrate}k`, '-bufsize', `${rate.maxrate * 2}k`, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', rung <= 360 ? '96k' : '128k', '-ac', '2',
    '-movflags', '+faststart', '-f', 'mp4', out,
  ]
}

/** The GIF tail: a palette made from the edited picture itself. */
export function gifTail(width: number): string {
  return `fps=10,scale=${even(width)}:-2:flags=lanczos,split[g1][g2];[g1]palettegen=stats_mode=diff[pal];[g2][pal]paletteuse=dither=bayer:bayer_scale=4`
}

/**
 * The camera pipeline: a captured camera stream in, a processed stream out. Frames are drawn through WebGL2 with
 * mirror, touch-up (an edge-preserving smoothing on skin tones), auto lighting (levels from each frame's histogram),
 * background blur or replacement, and a colour filter (effects-render.ts draws). Frames come from insertable streams
 * (MediaStreamTrackProcessor and MediaStreamTrackGenerator) where the browser has them, drawn in a worker
 * (effects-worker.ts) so the page stays responsive and keeps running while the tab is in the background; otherwise
 * from a hidden video element into a canvas's captureStream.
 *
 * Segmentation: the platform's own `backgroundBlur` track constraint when the camera offers it (blur only); otherwise
 * FormRec's own person segmentation on a 160x90 copy of each frame: a head-and-shoulders prior, a colour model
 * learned online (background colours from the frame's edges, person colours from its centre), and motion, smoothed in
 * space and time. It separates a person from a plain or distinct background well; hair against a similar wall, hands
 * far from the body and people off centre are where it fails. See docs/parity/effects.md.
 *
 * Everything above the Pipeline class is pure and tested in Node (tests/effects-pipeline.test.ts).
 */
import type { Background, Filter } from './effects-layout.js'
import { pumpFrames, Renderer } from './effects-render.js'

// ---------- pure parts ----------

/** A colour transform on 0..1 RGB: out = m (row-major 3x3) * rgb + off. */
export interface ColorMatrix { m: number[]; off: number[] }

const IDENTITY: ColorMatrix = { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], off: [0, 0, 0] }
const LUMA = [0.299, 0.587, 0.114] as const

export function saturation(s: number): ColorMatrix {
  const [r, g, b] = LUMA
  const k = 1 - s
  return { m: [k * r + s, k * g, k * b, k * r, k * g + s, k * b, k * r, k * g, k * b + s], off: [0, 0, 0] }
}

/** Then scale contrast around mid grey and add a per-channel tint (gain, lift). */
export function compose(base: ColorMatrix, contrast: number, gain: [number, number, number] = [1, 1, 1], lift: [number, number, number] = [0, 0, 0]): ColorMatrix {
  const m = base.m.map((v, i) => v * contrast * gain[Math.floor(i / 3)]!)
  const off = base.off.map((v, i) => (v * contrast + 0.5 * (1 - contrast)) * gain[i]! + lift[i]!)
  return { m, off }
}

/** The filters (after Loom for Mac: None, Vivid, Mono, Chrome, Warm, Vibey, Rainbow). Rainbow adds a moving hue wash. */
export function filterMatrix(filter: Filter): ColorMatrix {
  switch (filter) {
    case 'vivid': return compose(saturation(1.45), 1.08)
    case 'mono': return compose(saturation(0), 1.12)
    case 'chrome': return compose(saturation(0.82), 1.15, [0.98, 1, 1.04], [0, 0.005, 0.02])
    case 'warm': return compose(saturation(1.05), 1.02, [1.08, 1.02, 0.88], [0.02, 0.01, 0])
    case 'vibey': return compose(saturation(1.3), 1.05, [1.05, 0.94, 1.1], [0.04, 0, 0.04])
    default: return IDENTITY
  }
}

export function applyMatrix(cm: ColorMatrix, rgb: [number, number, number]): [number, number, number] {
  const [r, g, b] = rgb
  const c = (i: number): number => Math.max(0, Math.min(1, cm.m[i * 3]! * r + cm.m[i * 3 + 1]! * g + cm.m[i * 3 + 2]! * b + cm.off[i]!))
  return [c(0), c(1), c(2)]
}

/** GLSL wants mat3 column by column. */
export function columnMajor(m: readonly number[]): number[] {
  return [m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!]
}

export interface FrameStats { mean: number; low: number; high: number }

/** Mean luma and the 2nd and 98th percentiles of an RGBA block, all 0..1. */
export function frameStats(rgba: Uint8ClampedArray | Uint8Array): FrameStats {
  const hist = new Uint32Array(256)
  let sum = 0
  const n = rgba.length / 4
  for (let i = 0; i < rgba.length; i += 4) {
    const y = Math.round(LUMA[0] * rgba[i]! + LUMA[1] * rgba[i + 1]! + LUMA[2] * rgba[i + 2]!)
    hist[y]! += 1
    sum += y
  }
  const at = (fraction: number): number => {
    const want = fraction * n
    let seen = 0
    for (let v = 0; v < 256; v += 1) { seen += hist[v]!; if (seen >= want) return v / 255 }
    return 1
  }
  return { mean: n ? sum / n / 255 : 0, low: at(0.02), high: at(0.98) }
}

/** Levels: out = ((in - lo) * scale) ^ gamma. */
export interface Levels { lo: number; scale: number; gamma: number }
export const FLAT_LEVELS: Levels = { lo: 0, scale: 1, gamma: 1 }

/**
 * Auto lighting from frame statistics: stretch the used range (bounded, so noise in a dark room is not blown up)
 * and bend the mid tones so the frame's mean lands near 0.47. `prev` smooths it over frames so it never flickers.
 */
export function autoLevels(stats: FrameStats, prev: Levels = FLAT_LEVELS, follow = 0.08): Levels {
  const lo = Math.min(0.15, Math.max(0, stats.low))
  const hi = Math.max(lo + 0.35, Math.min(1, stats.high))
  const scale = Math.min(2.2, 1 / (hi - lo))
  const stretched = Math.max(0.02, Math.min(0.98, (stats.mean - lo) * scale))
  const gamma = Math.max(0.55, Math.min(1.4, Math.log(0.47) / Math.log(stretched)))
  const mix = (a: number, b: number): number => a + (b - a) * follow
  return { lo: mix(prev.lo, lo), scale: mix(prev.scale, scale), gamma: mix(prev.gamma, gamma) }
}

export function applyLevels(l: Levels, v: number): number {
  return Math.pow(Math.max(0, Math.min(1, (v - l.lo) * l.scale)), l.gamma)
}

/** How much a colour looks like skin, 0..1 (a box in YCbCr with soft edges; the shader has the same test). */
export function skinLikelihood(r: number, g: number, b: number): number {
  const y = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b
  const cb = 0.5 - 0.168736 * r - 0.331264 * g + 0.5 * b
  const cr = 0.5 + 0.5 * r - 0.418688 * g - 0.081312 * b
  const a = smoothstep(0.5, 0.54, cr) * (1 - smoothstep(0.66, 0.7, cr))
  const c = smoothstep(0.28, 0.32, cb) * (1 - smoothstep(0.48, 0.52, cb))
  return a * c * smoothstep(0.12, 0.2, y)
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/** Where a person usually is in a webcam frame: a head ellipse over shoulders, 0..1, at fractions (x, y) from the top left. */
export function personPrior(x: number, y: number): number {
  const hx = (x - 0.5) / 0.15
  const hy = (y - 0.36) / 0.26
  const head = 1 - smoothstep(0.75, 1.15, Math.hypot(hx, hy))
  const half = 0.2 + Math.max(0, y - 0.55) * 1.1
  const body = smoothstep(0.5, 0.62, y) * (1 - smoothstep(half - 0.05, half + 0.05, Math.abs(x - 0.5)))
  return Math.max(head, body)
}

const BINS = 16
const binOf = (r: number, g: number, b: number): number => ((r >> 4) * BINS + (g >> 4)) * BINS + (b >> 4)

/** The built-in person segmentation, run on a small RGBA copy of each frame. */
export class Segmenter {
  readonly mask: Float32Array
  readonly bytes: Uint8Array
  private readonly prior: Float32Array
  private readonly fg = new Float32Array(BINS ** 3)
  private readonly bg = new Float32Array(BINS ** 3)
  private prevLuma: Float32Array | undefined
  private readonly scratch: Float32Array
  frames = 0

  constructor(readonly width: number, readonly height: number) {
    const n = width * height
    this.mask = new Float32Array(n)
    this.bytes = new Uint8Array(n)
    this.scratch = new Float32Array(n)
    this.prior = new Float32Array(n)
    for (let j = 0; j < height; j += 1) for (let i = 0; i < width; i += 1) {
      const p = personPrior((i + 0.5) / width, (j + 0.5) / height)
      this.prior[j * width + i] = p
      this.mask[j * width + i] = p
    }
  }

  /** One frame (RGBA, width x height, top row first); updates `mask` (0..1) and `bytes` (0..255). */
  update(rgba: Uint8ClampedArray | Uint8Array): void {
    const { width: w, height: h } = this
    const n = w * h
    // Forget slowly, so the colour model follows a change of light or clothes.
    for (let k = 0; k < this.fg.length; k += 1) { this.fg[k]! *= 0.97; this.bg[k]! *= 0.97 }
    const luma = new Float32Array(n)
    for (let p = 0; p < n; p += 1) {
      const r = rgba[p * 4]!, g = rgba[p * 4 + 1]!, b = rgba[p * 4 + 2]!
      luma[p] = (LUMA[0] * r + LUMA[1] * g + LUMA[2] * b) / 255
      const bin = binOf(r, g, b)
      const prior = this.prior[p]!
      const m = this.mask[p]!
      // Teach the model: sure background from the edges, sure person from the centre, and (gently) its own answers.
      if (prior < 0.02) this.bg[bin]! += 1
      else if (m < 0.08) this.bg[bin]! += 0.25
      if (prior > 0.9) this.fg[bin]! += 1
      else if (m > 0.92) this.fg[bin]! += 0.25
    }
    let fgSum = 1e-6
    let bgSum = 1e-6
    for (let k = 0; k < this.fg.length; k += 1) { fgSum += this.fg[k]!; bgSum += this.bg[k]! }
    for (let p = 0; p < n; p += 1) {
      const bin = binOf(rgba[p * 4]!, rgba[p * 4 + 1]!, rgba[p * 4 + 2]!)
      const pf = (this.fg[bin]! + 0.02) / fgSum
      const pb = (this.bg[bin]! + 0.02) / bgSum
      const colour = pf / (pf + pb)
      const prior = this.prior[p]!
      const motion = this.prevLuma ? Math.min(1, Math.abs(luma[p]! - this.prevLuma[p]!) * 10) : 0
      let score = colour * 0.6 + prior * 0.4
      // Movement near the body is the person (a hand, a turned head); far out at the edges it is not trusted.
      score = Math.max(score, motion * smoothstep(0.02, 0.3, prior + 0.15))
      this.scratch[p] = smoothstep(0.42, 0.62, score)
    }
    this.prevLuma = luma
    // A 3x3 box in space, then follow in time.
    for (let j = 0; j < h; j += 1) for (let i = 0; i < w; i += 1) {
      let sum = 0
      let count = 0
      for (let dj = -1; dj <= 1; dj += 1) for (let di = -1; di <= 1; di += 1) {
        const x = i + di, y = j + dj
        if (x < 0 || y < 0 || x >= w || y >= h) continue
        sum += this.scratch[y * w + x]!
        count += 1
      }
      const p = j * w + i
      const next = this.mask[p]! * 0.55 + (sum / count) * 0.45
      this.mask[p] = next
      this.bytes[p] = Math.round(next * 255)
    }
    this.frames += 1
  }
}

/** A running average and a list of recent samples of frame time, in ms. */
export class FrameTimer {
  private samples: number[] = []
  constructor(private readonly keep = 240) {}
  add(ms: number): void {
    this.samples.push(ms)
    if (this.samples.length > this.keep) this.samples.shift()
  }
  summary(): { frames: number; meanMs: number; p95Ms: number } {
    const s = [...this.samples].sort((a, b) => a - b)
    const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0
    return { frames: s.length, meanMs: Number(mean.toFixed(2)), p95Ms: Number((s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] ?? 0).toFixed(2)) }
  }
}

/** The output size: the camera's size, scaled down to at most maxWidth wide, even numbers (encoders want them). */
export function outputSize(width: number, height: number, maxWidth: number): { width: number; height: number } {
  const w = Math.max(2, width || 1280)
  const hgt = Math.max(2, height || 720)
  const scale = Math.min(1, maxWidth / w)
  const even = (v: number): number => Math.max(2, Math.round(v * scale / 2) * 2)
  return { width: even(w), height: even(hgt) }
}

// ---------- the pipeline (browser only) ----------

export interface CameraEffects {
  mirror: boolean
  filter: Filter
  touchUp: number
  autoLight: boolean
  background: Background
  backgroundColor: string
  preset: number
  /** A data: URL picture for background 'image'. */
  backgroundImage?: string
}

export const PRESETS: readonly { name: string; stops: [string, string, string] }[] = [
  { name: 'Dusk', stops: ['#2b1b3d', '#7a3b52', '#e48a5a'] },
  { name: 'Studio', stops: ['#1c1c20', '#3a3a42', '#5a5a64'] },
  { name: 'Forest', stops: ['#0f2a1d', '#1f5134', '#6c9a5b'] },
  { name: 'Ocean', stops: ['#08203a', '#11507a', '#5fb2c9'] },
]

export const VERT = `#version 300 es
in vec2 aPos; out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`

export const FRAG = `#version 300 es
precision mediump float;
in vec2 vUv; out vec4 o;
uniform sampler2D uVideo; uniform sampler2D uMask; uniform sampler2D uBg;
uniform int uBgMode; uniform bool uMirror; uniform bool uHasMask;
uniform mat3 uMat; uniform vec3 uOff; uniform float uRainbow; uniform float uTime;
uniform vec3 uLevels; uniform float uTouch; uniform vec2 uTexel; uniform vec2 uBgTexel;
float skin(vec3 c) {
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  float cb = 0.5 - 0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
  float cr = 0.5 + 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;
  return smoothstep(0.5, 0.54, cr) * (1.0 - smoothstep(0.66, 0.7, cr)) * smoothstep(0.28, 0.32, cb) * (1.0 - smoothstep(0.48, 0.52, cb)) * smoothstep(0.12, 0.2, y);
}
void main() {
  vec2 uv = uMirror ? vec2(1.0 - vUv.x, vUv.y) : vUv;
  vec3 c = texture(uVideo, uv).rgb;
  if (uTouch > 0.0) {
    vec3 sum = c; float wsum = 1.0;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.785398;
      vec2 d = vec2(cos(a), sin(a)) * uTexel * 2.5;
      vec3 s = texture(uVideo, uv + d).rgb; float w = exp(-dot(s - c, s - c) * 60.0); sum += s * w; wsum += w;
      s = texture(uVideo, uv + d * 2.0).rgb; w = exp(-dot(s - c, s - c) * 60.0) * 0.6; sum += s * w; wsum += w;
    }
    c = mix(c, sum / wsum, clamp(uTouch * skin(c) * 0.9, 0.0, 1.0));
  }
  if (uBgMode > 0) {
    float m = uHasMask ? smoothstep(0.35, 0.65, texture(uMask, uv).r) : 1.0;
    vec3 b = vec3(0.0);
    if (uBgMode == 1) {
      for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) b += texture(uBg, uv + vec2(float(x), float(y)) * uBgTexel * 1.5).rgb;
      b /= 9.0;
    } else b = texture(uBg, vUv).rgb;
    c = mix(b, c, m);
  }
  c = pow(clamp((c - uLevels.x) * uLevels.y, 0.0, 1.0), vec3(uLevels.z));
  c = clamp(uMat * c + uOff, 0.0, 1.0);
  if (uRainbow > 0.0) {
    vec3 hue = clamp(abs(fract(vUv.y * 0.8 + vUv.x * 0.3 + uTime * 0.05 + vec3(0.0, 0.6667, 0.3333)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(c, hue * (0.35 + 0.85 * l), 0.35);
  }
  o = vec4(c, 1.0);
}`


/** The blur the camera can do itself (Chrome on some platforms). */
export function browserBlur(track: MediaStreamTrack): boolean {
  const caps = (track.getCapabilities?.() ?? {}) as { backgroundBlur?: boolean[] }
  return Array.isArray(caps.backgroundBlur) && caps.backgroundBlur.includes(true)
}

declare class MediaStreamTrackProcessor<T> { constructor(init: { track: MediaStreamTrack; maxBufferSize?: number }); readonly readable: ReadableStream<T> }
declare class MediaStreamTrackGenerator extends MediaStreamTrack { constructor(init: { kind: 'video' | 'audio' }); readonly writable: WritableStream<VideoFrame> }

export interface PipelineOptions {
  maxWidth?: number
  /** 'auto' picks the worker where it can run; tests force the others to compare them. */
  path?: 'auto' | 'worker' | 'insertable' | 'element'
}

type Stats = { frames: number; meanMs: number; p95Ms: number }

/** Where the pipeline can run here: a worker with insertable streams and WebGL2 on an OffscreenCanvas, or the page. */
export function pickPath(want: PipelineOptions['path'] = 'auto'): 'worker' | 'insertable' | 'element' {
  const insertable = typeof MediaStreamTrackProcessor !== 'undefined' && typeof MediaStreamTrackGenerator !== 'undefined' && typeof VideoFrame !== 'undefined'
  let offscreenGl = false
  try { offscreenGl = typeof OffscreenCanvas !== 'undefined' && new OffscreenCanvas(1, 1).getContext('webgl2') !== null } catch { offscreenGl = false }
  if (want === 'element' || !insertable) return 'element'
  if (want === 'insertable') return 'insertable'
  return typeof Worker !== 'undefined' && offscreenGl ? 'worker' : 'insertable'
}

/**
 * One running camera pipeline. Setting `effects` changes the output from the next frame (the studio's live preview).
 * `stream` is the processed stream to preview and record.
 */
export class Pipeline {
  readonly stream: MediaStream
  readonly path: 'worker' | 'insertable' | 'element'
  private workerSegmentation: 'none' | 'browser' | 'builtin' = 'none'
  webgl = true
  private fx: CameraEffects
  private readonly input: MediaStreamTrack
  private readonly outTrack: MediaStreamTrack
  private renderer: Renderer | undefined
  private worker: Worker | undefined
  private workerStats: Stats = { frames: 0, meanMs: 0, p95Ms: 0 }
  private stopped = false
  private pictureFor: string | undefined
  private video: HTMLVideoElement | null = null
  private blurOn = false
  readonly width: number
  readonly height: number

  constructor(source: MediaStream, effects: CameraEffects, opts: PipelineOptions = {}) {
    const track = source.getVideoTracks()[0]
    if (!track) throw new Error('the camera stream has no video')
    this.input = track
    this.fx = effects
    const settings = track.getSettings()
    const size = outputSize(settings.width ?? 1280, settings.height ?? 720, opts.maxWidth ?? 1280)
    this.width = size.width
    this.height = size.height
    this.path = pickPath(opts.path)
    if (this.path === 'element') {
      const el = document.createElement('canvas')
      el.width = size.width
      el.height = size.height
      this.renderer = new Renderer(el)
      this.webgl = this.renderer.webgl
      this.outTrack = el.captureStream(30).getVideoTracks()[0]!
      this.elementLoop()
    } else {
      const generator = new MediaStreamTrackGenerator({ kind: 'video' })
      this.outTrack = generator
      const readable = new MediaStreamTrackProcessor<VideoFrame>({ track, maxBufferSize: 2 }).readable
      if (this.path === 'worker') {
        const worker = new Worker('/effects-worker.js', { type: 'module' })
        this.worker = worker
        worker.onmessage = (e: MessageEvent<{ type: string; stats?: Stats; segmentation?: 'none' | 'browser' | 'builtin'; webgl?: boolean }>) => {
          const m = e.data
          if (m.type === 'stats' && m.stats) {
            this.workerStats = m.stats
            this.workerSegmentation = m.segmentation ?? 'none'
            this.webgl = m.webgl ?? true
          } else if (m.type === 'ended' || m.type === 'error') this.stop()
        }
        worker.postMessage({ type: 'start', readable, writable: generator.writable, width: size.width, height: size.height, effects }, [readable as unknown as Transferable, generator.writable as unknown as Transferable])
      } else {
        this.renderer = new Renderer(new OffscreenCanvas(size.width, size.height))
        this.webgl = this.renderer.webgl
        const r = this.renderer
        void pumpFrames(readable, generator.writable, r, () => this.fx, () => this.stopped).finally(() => this.stop())
      }
    }
    this.stream = new MediaStream([this.outTrack, ...source.getAudioTracks()])
    this.effects = effects
  }

  get effects(): CameraEffects { return this.fx }

  set effects(next: CameraEffects) {
    this.fx = next
    this.worker?.postMessage({ type: 'effects', effects: next })
    this.syncBrowserBlur(next.background === 'blur')
    if (next.background === 'image' && next.backgroundImage && next.backgroundImage !== this.pictureFor) {
      this.pictureFor = next.backgroundImage
      void decodePicture(next.backgroundImage).then((bitmap) => {
        if (this.stopped) { bitmap.close(); return }
        if (this.worker) this.worker.postMessage({ type: 'picture', bitmap }, [bitmap])
        else this.renderer?.setPicture(bitmap)
      }, () => { this.pictureFor = undefined })
    }
  }

  /** Frame time so far (the last 240 frames). */
  stats(): Stats {
    return this.renderer ? this.renderer.timer.summary() : this.workerStats
  }

  /** How the background is separated now: by the camera, by FormRec's own segmentation, or not at all. */
  get segmentation(): 'none' | 'browser' | 'builtin' {
    return this.renderer ? this.renderer.segmentation : this.workerSegmentation
  }

  /** The element path: a hidden video element drawn whenever it has a new frame. */
  private elementLoop(): void {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = new MediaStream([this.input])
    this.video = video
    void video.play().catch(() => undefined)
    const next = (): void => {
      if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(step)
      else requestAnimationFrame(step)
    }
    const step = (): void => {
      if (this.stopped) return
      if (this.outTrack.readyState === 'ended' || this.input.readyState === 'ended') { this.stop(); return }
      if (video.readyState >= 2) this.renderer!.render(video, video.videoWidth, video.videoHeight, this.fx)
      next()
    }
    next()
  }

  private syncBrowserBlur(want: boolean): void {
    const can = browserBlur(this.input)
    const on = want && can
    if (on === this.blurOn) return
    this.blurOn = on
    const tell = (v: boolean): void => {
      if (this.renderer) this.renderer.browserBlur = v
      this.worker?.postMessage({ type: 'blur', on: v })
    }
    tell(on)
    if (can) void this.input.applyConstraints({ backgroundBlur: on } as MediaTrackConstraints).catch(() => { this.blurOn = false; tell(false) })
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.input.stop()
    this.outTrack.stop()
    this.worker?.postMessage({ type: 'stop' })
    const worker = this.worker
    // Let the worker close its streams, then end it.
    if (worker) setTimeout(() => worker.terminate(), 1000)
    this.renderer?.dispose()
    if (this.video) this.video.srcObject = null
  }

  get running(): boolean { return !this.stopped }
}

/** A data: URL picture as a bitmap (decoded on the page, where Image exists; the worker gets the bitmap). */
async function decodePicture(url: string): Promise<ImageBitmap> {
  const img = new Image()
  img.src = url
  await img.decode()
  return createImageBitmap(img)
}

/** A still bubble: the viewer's picture, or initials on a colour, as a camera stream (redrawn a few times a second). */
export function avatarStream(avatar: { name: string; color: string; image?: string }, text: string, size = 640): { stream: MediaStream; stop(): void } {
  const el = document.createElement('canvas')
  el.width = size
  el.height = size
  const g = el.getContext('2d')!
  let img: HTMLImageElement | null = null
  if (avatar.image) {
    img = new Image()
    img.src = avatar.image
  }
  const draw = (): void => {
    g.fillStyle = avatar.color
    g.fillRect(0, 0, size, size)
    if (img && img.complete && img.naturalWidth > 0) {
      const scale = Math.max(size / img.naturalWidth, size / img.naturalHeight)
      g.drawImage(img, (size - img.naturalWidth * scale) / 2, (size - img.naturalHeight * scale) / 2, img.naturalWidth * scale, img.naturalHeight * scale)
    } else {
      g.fillStyle = '#ffffff'
      g.font = `600 ${Math.round(size * 0.36)}px system-ui, sans-serif`
      g.textAlign = 'center'
      g.textBaseline = 'middle'
      g.fillText(text || '?', size / 2, size / 2 + size * 0.02)
    }
  }
  draw()
  const stream = el.captureStream(0)
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
  const tick = setInterval(() => {
    if (track.readyState === 'ended') { clearInterval(tick); return }
    draw()
    track.requestFrame()
  }, 200)
  return { stream, stop: () => { clearInterval(tick); track.stop() } }
}

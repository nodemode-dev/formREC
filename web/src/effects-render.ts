/**
 * Drawing one camera frame with the effects (WebGL2, or the 2D context's filters when WebGL2 is missing), and the
 * insertable-streams loop that feeds it. No DOM: it runs in the effects worker (effects-worker.ts) and, where there is
 * no worker path, on the page (effects-pipeline.ts).
 */
import {
  autoLevels, columnMajor, filterMatrix, FLAT_LEVELS, FRAG, frameStats, FrameTimer, PRESETS, Segmenter, VERT,
  type CameraEffects, type Levels,
} from './effects-pipeline.js'
import type { Filter } from './effects-layout.js'

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
type AnyCanvas = OffscreenCanvas | HTMLCanvasElement

export function makeCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  return c
}

export type Segmentation = 'none' | 'browser' | 'builtin'

export class Renderer {
  readonly timer = new FrameTimer()
  segmentation: Segmentation = 'none'
  /** The camera blurs its own background (the backgroundBlur constraint is on). */
  browserBlur = false
  private gl: WebGL2RenderingContext | null = null
  private ctx2d: Canvas2D | null = null
  private program: WebGLProgram | null = null
  private uniforms = new Map<string, WebGLUniformLocation | null>()
  private tex: { video: WebGLTexture; mask: WebGLTexture; bg: WebGLTexture } | null = null
  private readonly smallCtx: Canvas2D
  private readonly blurCanvas: AnyCanvas
  private readonly blurCtx: Canvas2D
  private readonly seg = new Segmenter(160, 90)
  private levels: Levels = FLAT_LEVELS
  private bgKey = ''
  private picture: ImageBitmap | null = null
  private pictureKey = 0
  private readonly started = performance.now()

  constructor(readonly out: AnyCanvas) {
    this.smallCtx = makeCanvas(160, 90).getContext('2d', { willReadFrequently: true }) as Canvas2D
    this.blurCanvas = makeCanvas(192, 108)
    this.blurCtx = this.blurCanvas.getContext('2d') as Canvas2D
    this.setupGl()
  }

  get webgl(): boolean { return this.gl !== null }

  /** The viewer's background picture, decoded where an Image exists and handed over as a bitmap. */
  setPicture(bitmap: ImageBitmap | null): void {
    this.picture?.close()
    this.picture = bitmap
    this.pictureKey += 1
  }

  private setupGl(): void {
    const gl = this.out.getContext('webgl2', { premultipliedAlpha: false, antialias: false, depth: false }) as WebGL2RenderingContext | null
    if (!gl) {
      this.ctx2d = this.out.getContext('2d') as Canvas2D
      return
    }
    const shader = (kind: number, text: string): WebGLShader => {
      const s = gl.createShader(kind)!
      gl.shaderSource(s, text)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`camera shader: ${gl.getShaderInfoLog(s) ?? ''}`)
      return s
    }
    const program = gl.createProgram()!
    gl.attachShader(program, shader(gl.VERTEX_SHADER, VERT))
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAG))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`camera program: ${gl.getProgramInfoLog(program) ?? ''}`)
    gl.useProgram(program)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(program, 'aPos')
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    const texture = (unit: number, name: string): WebGLTexture => {
      const t = gl.createTexture()!
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]))
      gl.uniform1i(gl.getUniformLocation(program, name), unit)
      return t
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    this.tex = { video: texture(0, 'uVideo'), mask: texture(1, 'uMask'), bg: texture(2, 'uBg') }
    for (const name of ['uBgMode', 'uHasMask', 'uMirror', 'uMat', 'uOff', 'uRainbow', 'uTime', 'uLevels', 'uTouch', 'uTexel', 'uBgTexel']) {
      this.uniforms.set(name, gl.getUniformLocation(program, name))
    }
    this.gl = gl
    this.program = program
  }

  /** Process one frame into the output canvas. */
  render(frame: TexImageSource & CanvasImageSource, width: number, height: number, fx: CameraEffects): void {
    const t0 = performance.now()
    const wantBlur = fx.background === 'blur'
    const replace = fx.background === 'color' || fx.background === 'preset' || fx.background === 'image'
    const ownBlur = wantBlur && this.browserBlur
    const builtinMask = this.gl !== null && ((wantBlur && !ownBlur) || replace)
    this.segmentation = builtinMask ? 'builtin' : ownBlur ? 'browser' : 'none'
    if (builtinMask || fx.autoLight) {
      this.smallCtx.drawImage(frame, 0, 0, width, height, 0, 0, 160, 90)
      const pixels = this.smallCtx.getImageData(0, 0, 160, 90).data
      if (builtinMask) this.seg.update(pixels)
      this.levels = fx.autoLight ? autoLevels(frameStats(pixels), this.levels) : FLAT_LEVELS
    } else this.levels = FLAT_LEVELS
    if (this.gl) this.drawGl(frame, width, height, fx, builtinMask, wantBlur && !ownBlur, replace)
    else this.draw2d(frame, fx)
    this.timer.add(performance.now() - t0)
  }

  private drawGl(frame: TexImageSource, width: number, height: number, fx: CameraEffects, mask: boolean, blur: boolean, replace: boolean): void {
    const gl = this.gl!
    const tex = this.tex!
    const u = (name: string): WebGLUniformLocation | null => this.uniforms.get(name) ?? null
    gl.viewport(0, 0, this.out.width, this.out.height)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex.video)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)
    if (mask) {
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, tex.mask)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 160, 90, 0, gl.RED, gl.UNSIGNED_BYTE, this.seg.bytes)
    }
    if (blur) {
      this.blurCtx.filter = 'blur(4px)'
      this.blurCtx.drawImage(frame as CanvasImageSource, 0, 0, width, height, 0, 0, 192, 108)
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_2D, tex.bg)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.blurCanvas as TexImageSource)
      this.bgKey = 'blur'
    } else if (replace) this.uploadBackground(fx)
    const cm = filterMatrix(fx.filter)
    gl.uniform1i(u('uBgMode'), blur ? 1 : replace ? 2 : 0)
    gl.uniform1i(u('uHasMask'), mask ? 1 : 0)
    gl.uniform1i(u('uMirror'), fx.mirror ? 1 : 0)
    gl.uniformMatrix3fv(u('uMat'), false, columnMajor(cm.m))
    gl.uniform3fv(u('uOff'), cm.off)
    gl.uniform1f(u('uRainbow'), fx.filter === 'rainbow' ? 1 : 0)
    gl.uniform1f(u('uTime'), (performance.now() - this.started) / 1000)
    gl.uniform3f(u('uLevels'), this.levels.lo, this.levels.scale, this.levels.gamma)
    gl.uniform1f(u('uTouch'), fx.touchUp)
    gl.uniform2f(u('uTexel'), 1 / Math.max(1, width), 1 / Math.max(1, height))
    gl.uniform2f(u('uBgTexel'), 1 / 192, 1 / 108)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  /** A solid colour, a preset gradient or the viewer's picture, uploaded once per change. */
  private uploadBackground(fx: CameraEffects): void {
    const key = fx.background === 'color' ? `c${fx.backgroundColor}` : fx.background === 'preset' ? `p${fx.preset}` : `i${this.pictureKey}`
    if (key === this.bgKey) return
    if (fx.background === 'image' && !this.picture) return
    const w = 640
    const hgt = Math.round(640 * this.out.height / this.out.width)
    const c = makeCanvas(w, hgt)
    const g = c.getContext('2d') as Canvas2D
    if (fx.background === 'color') {
      g.fillStyle = fx.backgroundColor
      g.fillRect(0, 0, w, hgt)
    } else if (fx.background === 'preset') {
      const stops = PRESETS[fx.preset]?.stops ?? PRESETS[0]!.stops
      const grad = g.createLinearGradient(0, 0, w, hgt)
      stops.forEach((s, i) => grad.addColorStop(i / (stops.length - 1), s))
      g.fillStyle = grad
      g.fillRect(0, 0, w, hgt)
    } else {
      const img = this.picture!
      const scale = Math.max(w / img.width, hgt / img.height)
      g.drawImage(img, (w - img.width * scale) / 2, (hgt - img.height * scale) / 2, img.width * scale, img.height * scale)
    }
    const gl = this.gl!
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.tex!.bg)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c as TexImageSource)
    this.bgKey = key
  }

  /** No WebGL2: mirror, the filters and a rough brightness through the 2D context's own filter; no segmentation. */
  private draw2d(frame: CanvasImageSource, fx: CameraEffects): void {
    const g = this.ctx2d!
    const css: Record<Filter, string> = {
      none: 'none', vivid: 'saturate(1.45) contrast(1.08)', mono: 'grayscale(1) contrast(1.12)', chrome: 'saturate(.82) contrast(1.15)',
      warm: 'sepia(.25) saturate(1.1)', vibey: 'saturate(1.3) hue-rotate(-12deg)', rainbow: 'saturate(1.4) hue-rotate(30deg)',
    }
    const light = fx.autoLight ? ` brightness(${Math.min(2, Math.max(1, this.levels.scale)).toFixed(2)})` : ''
    g.save()
    g.filter = `${css[fx.filter]}${light}`
    if (fx.mirror) { g.translate(this.out.width, 0); g.scale(-1, 1) }
    g.drawImage(frame, 0, 0, this.out.width, this.out.height)
    g.restore()
  }

  dispose(): void {
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext()
    this.picture?.close()
    this.picture = null
  }
}

/**
 * Insertable streams: read camera frames, draw each, write the result, until either end stops. Frames that arrive
 * while one is being drawn wait in the processor's small queue; the browser drops the oldest when it is full, so a
 * slow machine records fewer frames instead of falling behind.
 */
export async function pumpFrames(
  readable: ReadableStream<VideoFrame>, writable: WritableStream<VideoFrame>, renderer: Renderer,
  effects: () => CameraEffects, stopped: () => boolean,
): Promise<void> {
  const reader = readable.getReader()
  const writer = writable.getWriter()
  try {
    while (!stopped()) {
      const { value: frame, done } = await reader.read()
      if (done || !frame) break
      const timestamp = frame.timestamp ?? 0
      try {
        renderer.render(frame, frame.displayWidth, frame.displayHeight, effects())
      } finally {
        frame.close()
      }
      const made = new VideoFrame(renderer.out as OffscreenCanvas, { timestamp })
      try {
        await writer.write(made)
      } catch {
        made.close()
        break
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    void writer.close().catch(() => undefined)
  }
}

/**
 * The studio's compositor: one canvas drawn about 30 times a second and recorded as the screen track. It does the
 * region crop (R1-09: the captured screen drawn at the chosen rectangle), the presentation layout (R1-57: slides
 * from image files, or a captured tab or window, with the camera beside it) and the recording canvas (R1-44: a
 * backdrop with a heading and text, the camera in a corner, at the side, in the centre or not at all). The camera
 * can be switched off mid-take (R1-19) and is then left out of the picture.
 */
import { regionPixels, type Region } from './studio-logic.js'

export type Backdrop = 'plain' | 'dusk' | 'paper' | 'grid'
export type CameraPlace = 'none' | 'corner' | 'side' | 'centre'

export interface ComposeScene {
  /** The captured screen, tab or window, if any. */
  screen?: HTMLVideoElement
  /** A crop of the screen, as fractions. */
  region?: Region
  /** The current slide, when slides come from image files. */
  slide?: HTMLImageElement | ImageBitmap
  camera?: HTMLVideoElement
  cameraOn: boolean
  place: CameraPlace
  backdrop: Backdrop
  heading: string
  text: string
}

/** Colours are read from the studio's tokens once, so the canvas follows the theme without literals here. */
export interface Palette { plain: string; dusk: [string, string]; paper: string; ink: string; inkSoft: string; grid: string; frame: string }

export function readPalette(root: Element): Palette {
  const css = getComputedStyle(root)
  const v = (name: string) => css.getPropertyValue(name).trim()
  return {
    plain: v('--studio-canvas-plain'),
    dusk: [v('--studio-canvas-dusk-a'), v('--studio-canvas-dusk-b')],
    paper: v('--studio-canvas-paper'),
    ink: v('--studio-canvas-ink'),
    inkSoft: v('--studio-canvas-ink-soft'),
    grid: v('--studio-canvas-grid'),
    frame: v('--studio-canvas-frame'),
  }
}

export class Compositor {
  readonly canvas: HTMLCanvasElement
  readonly stream: MediaStream
  /** The context drawn into: the output canvas, or the cached layer while that is redrawn. */
  private g: CanvasRenderingContext2D
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(width: number, height: number, private scene: ComposeScene, private readonly palette: Palette, fps = 30) {
    this.canvas = document.createElement('canvas')
    this.canvas.width = width
    this.canvas.height = height
    this.g = this.canvas.getContext('2d')!
    this.draw()
    this.stream = this.canvas.captureStream(fps)
    // A timer, not requestAnimationFrame: the picture keeps coming when the studio tab is in the background.
    this.timer = setInterval(() => this.draw(), Math.round(1000 / fps))
  }

  update(change: Partial<ComposeScene>): void {
    this.scene = { ...this.scene, ...change }
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
    this.stream.getTracks().forEach((t) => t.stop())
  }

  /** The backdrop and the words change only when the scene does: drawn once into this layer, copied each frame. */
  private layer: HTMLCanvasElement | undefined
  private layerKey = ''

  private draw(): void {
    const { canvas } = this
    const W = canvas.width
    const H = canvas.height
    const s = this.scene
    const camOn = Boolean(s.camera && s.cameraOn && s.place !== 'none' && s.camera.videoWidth > 0)
    const side = camOn && s.place === 'side'
    const pad = Math.round(H * 0.04)
    // The content box: the whole picture, or the left part when the camera sits beside it.
    const box = side ? { x: pad, y: pad, w: Math.round(W * 0.7) - pad * 1.5, h: H - pad * 2 } : { x: 0, y: 0, w: W, h: H }
    const source = this.source()
    const key = JSON.stringify([s.backdrop, s.heading, s.text, side, Boolean(source), Boolean(s.region)])
    if (!this.layer || key !== this.layerKey) {
      this.layer ??= document.createElement('canvas')
      this.layer.width = W
      this.layer.height = H
      const real = this.g
      const g2 = this.layer.getContext('2d')!
      this.g = g2
      this.background(W, H)
      if (!source && (s.heading || s.text)) this.words(box, side)
      this.g = real
      this.layerKey = key
    }
    const { g } = this
    g.drawImage(this.layer, 0, 0)
    if (source) {
      const scale = Math.min(box.w / source.sw, box.h / source.sh)
      const dw = source.sw * scale
      const dh = source.sh * scale
      g.drawImage(source.el, source.sx, source.sy, source.sw, source.sh, box.x + (box.w - dw) / 2, box.y + (box.h - dh) / 2, dw, dh)
    }
    if (camOn) this.camera(W, H, pad, s.place)
  }

  private source(): { el: CanvasImageSource; w: number; h: number; crop: boolean; sx: number; sy: number; sw: number; sh: number } | undefined {
    const s = this.scene
    if (s.slide) {
      const w = 'naturalWidth' in s.slide ? s.slide.naturalWidth : s.slide.width
      const h = 'naturalHeight' in s.slide ? s.slide.naturalHeight : s.slide.height
      if (w > 0 && h > 0) return { el: s.slide, w, h, crop: false, sx: 0, sy: 0, sw: w, sh: h }
    }
    if (s.screen && s.screen.videoWidth > 0) {
      const w = s.screen.videoWidth
      const h = s.screen.videoHeight
      if (s.region) {
        const r = regionPixels(s.region, w, h)
        return { el: s.screen, w, h, crop: true, ...r }
      }
      return { el: s.screen, w, h, crop: false, sx: 0, sy: 0, sw: w, sh: h }
    }
    return undefined
  }

  private background(W: number, H: number): void {
    const { g, palette: p } = this
    const s = this.scene
    if (s.screen && s.region && !s.slide) {
      g.fillStyle = p.plain
      g.fillRect(0, 0, W, H)
      return
    }
    if (s.backdrop === 'dusk') {
      const grad = g.createLinearGradient(0, 0, W, H)
      grad.addColorStop(0, p.dusk[0])
      grad.addColorStop(1, p.dusk[1])
      g.fillStyle = grad
    } else g.fillStyle = s.backdrop === 'paper' ? p.paper : p.plain
    g.fillRect(0, 0, W, H)
    if (s.backdrop === 'grid') {
      g.strokeStyle = p.grid
      g.lineWidth = 1
      const step = Math.round(H / 18)
      for (let x = 0; x < W; x += step) { g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); g.stroke() }
      for (let y = 0; y < H; y += step) { g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(W, y + 0.5); g.stroke() }
    }
  }

  private words(box: { x: number; y: number; w: number; h: number }, side: boolean): void {
    const { g, palette: p } = this
    const s = this.scene
    const left = box.x + box.w * 0.08
    const width = box.w * 0.84
    const size = Math.round(box.h * (side ? 0.08 : 0.09))
    g.textBaseline = 'top'
    g.fillStyle = s.backdrop === 'paper' ? p.frame : p.ink
    g.font = `600 ${size}px system-ui, sans-serif`
    let y = box.y + box.h * 0.22
    for (const line of wrap(g, s.heading, width).slice(0, 3)) { g.fillText(line, left, y); y += size * 1.2 }
    y += size * 0.5
    const small = Math.round(size * 0.45)
    g.font = `400 ${small}px system-ui, sans-serif`
    g.fillStyle = p.inkSoft
    for (const line of wrap(g, s.text, width).slice(0, 8)) { g.fillText(line, left, y); y += small * 1.45 }
  }

  private camera(W: number, H: number, pad: number, place: CameraPlace): void {
    const { g } = this
    const cam = this.scene.camera!
    const cw = cam.videoWidth
    const ch = cam.videoHeight
    let dw: number
    let dh: number
    let dx: number
    let dy: number
    if (place === 'side') {
      dw = Math.round(W * 0.3) - pad * 1.5
      dh = Math.round(dw * 0.75)
      dx = W - pad - dw
      dy = (H - dh) / 2
    } else if (place === 'centre') {
      dh = Math.round(H * 0.6)
      dw = Math.round(dh * 4 / 3)
      dx = (W - dw) / 2
      dy = H - pad - dh
    } else {
      dw = Math.round(W * 0.2)
      dh = dw
      dx = W - pad - dw
      dy = H - pad - dh
    }
    // Cover: crop the camera to the box's shape.
    const scale = Math.max(dw / cw, dh / ch)
    const sw = dw / scale
    const sh = dh / scale
    g.save()
    roundRect(g, dx, dy, dw, dh, place === 'corner' ? dw / 2 : Math.round(H * 0.02))
    g.clip()
    g.drawImage(cam, (cw - sw) / 2, (ch - sh) / 2, sw, sh, dx, dy, dw, dh)
    g.restore()
  }
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath()
  g.moveTo(x + r, y)
  g.arcTo(x + w, y, x + w, y + h, r)
  g.arcTo(x + w, y + h, x, y + h, r)
  g.arcTo(x, y + h, x, y, r)
  g.arcTo(x, y, x + w, y, r)
  g.closePath()
}

function wrap(g: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (g.measureText(next).width > width && line) { lines.push(line); line = word } else line = next
    }
    lines.push(line)
  }
  return lines
}

/** A video element playing a stream, kept off the page (the compositor reads its frames). */
export function hiddenVideo(stream: MediaStream): HTMLVideoElement {
  const v = document.createElement('video')
  v.muted = true
  v.playsInline = true
  v.autoplay = true
  v.srcObject = stream
  void v.play().catch(() => undefined)
  return v
}

/** The current frame of a video or canvas as a PNG. */
export async function stillOf(source: HTMLVideoElement | HTMLCanvasElement): Promise<{ blob: Blob; width: number; height: number }> {
  const w = source instanceof HTMLVideoElement ? source.videoWidth : source.width
  const h = source instanceof HTMLVideoElement ? source.videoHeight : source.height
  if (!w || !h) throw new Error('there is no picture yet')
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  c.getContext('2d')!.drawImage(source, 0, 0, w, h)
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'))
  if (!blob) throw new Error('the picture could not be saved')
  return { blob, width: w, height: h }
}

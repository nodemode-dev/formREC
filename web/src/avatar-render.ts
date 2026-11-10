/**
 * Drawing the AI avatar in a page (the player, share pages and embeds, the studio). The geometry is avatar-draw.ts, the
 * life is avatar-motion.ts; this file only puts them on screen:
 *
 * - `SvgFace` draws a drawn look as SVG paths whose colours are the --avatar-<role> tokens (web/styles/avatar.css); a
 *   pool of paths is updated in place on every frame, nothing is rebuilt.
 * - `PhotoFace` draws the photo puppet on a canvas: the mesh from `warpMesh`, each triangle of the photo mapped to its
 *   warped place, the dark mouth opening and teeth over it.
 * - `AvatarStage` runs one of them against a clock (a video's time, or a live microphone) with a requestAnimationFrame
 *   loop, reduced motion respected, and keeps the data-avatar-mouth level (0 closed to 3 wide) on the face for tests.
 *
 * Text and attributes are set with the DOM's own setters; nothing here parses HTML, and no inline style attribute is
 * written (a page's CSP forbids them), so everything is attributes and CSS classes.
 */
import { AvatarMotion, NEUTRAL_POSE, type Pose } from './avatar-motion.js'
import { DEFAULT_LANDMARKS, MESH, meshTriangles, PALETTES, photoMouth, scene, triAffine, warpMesh, type Landmarks, type Look, type Role, type Shape } from './avatar-draw.js'

const NS = 'http://www.w3.org/2000/svg'
export const LABEL = 'AI avatar'

/** The mouth's openness as a level for tests and assistive state: 0 closed to 3 wide. */
export function mouthLevel(open: number): number {
  return open < 0.06 ? 0 : open < 0.35 ? 1 : open < 0.7 ? 2 : 3
}

function ellipsePath(cx: number, cy: number, rx: number, ry: number, rot: number): string {
  const a = (rot * Math.PI) / 180
  const dx = Math.cos(a) * rx
  const dy = Math.sin(a) * rx
  const f = (n: number): string => n.toFixed(2)
  return `M${f(cx - dx)} ${f(cy - dy)}A${f(rx)} ${f(ry)} ${f(rot)} 1 0 ${f(cx + dx)} ${f(cy + dy)}A${f(rx)} ${f(ry)} ${f(rot)} 1 0 ${f(cx - dx)} ${f(cy - dy)}Z`
}

export function shapePath(s: Shape): string {
  if (s.t === 'e') return ellipsePath(s.cx, s.cy, s.rx, s.ry, s.rot)
  return `M${s.pts.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join('L')}Z`
}

export interface Face {
  el: HTMLElement | SVGElement
  draw(pose: Pose): void
  destroy(): void
}

export class SvgFace implements Face {
  readonly el: SVGSVGElement
  private readonly paths: SVGPathElement[] = []
  private readonly roles: string[] = []

  constructor(private readonly look: Look) {
    this.el = document.createElementNS(NS, 'svg')
    this.el.setAttribute('viewBox', '0 0 100 100')
    this.el.setAttribute('class', 'avatar-svg')
    this.el.setAttribute('aria-hidden', 'true')
    this.el.setAttribute('preserveAspectRatio', 'xMidYMid slice')
    this.draw(NEUTRAL_POSE)
  }

  draw(pose: Pose): void {
    const shapes = scene(this.look, pose)
    for (let i = 0; i < shapes.length; i++) {
      let p = this.paths[i]
      if (!p) {
        p = document.createElementNS(NS, 'path')
        this.el.append(p)
        this.paths[i] = p
        this.roles[i] = ''
      }
      const s = shapes[i]!
      p.setAttribute('d', shapePath(s))
      if (this.roles[i] !== s.fill) { p.setAttribute('data-role', s.fill); this.roles[i] = s.fill }
      p.removeAttribute('visibility')
    }
    for (let i = shapes.length; i < this.paths.length; i++) this.paths[i]!.setAttribute('visibility', 'hidden')
  }

  destroy(): void {
    this.el.remove()
  }
}

export interface PhotoSource { src: string; landmarks?: Landmarks }

/** Canvas size in pixels: sharp on a retina bubble, small enough to redraw 60 times a second. */
const PHOTO_PX = 384

export class PhotoFace implements Face {
  readonly el: HTMLCanvasElement
  private readonly g: CanvasRenderingContext2D
  private readonly image = new Image()
  private readonly tris = meshTriangles(MESH)
  private ready = false
  private last?: Pose
  private readonly landmarks: Landmarks

  constructor(photo: PhotoSource) {
    this.landmarks = photo.landmarks ?? DEFAULT_LANDMARKS
    this.el = document.createElement('canvas')
    this.el.width = PHOTO_PX
    this.el.height = PHOTO_PX
    this.el.setAttribute('aria-hidden', 'true')
    this.g = this.el.getContext('2d')!
    this.image.addEventListener('load', () => { this.ready = true; this.draw(this.last ?? NEUTRAL_POSE) }, { once: true })
    this.image.src = photo.src
  }

  draw(pose: Pose): void {
    this.last = pose
    const g = this.g
    g.clearRect(0, 0, PHOTO_PX, PHOTO_PX)
    if (!this.ready) return
    const iw = this.image.naturalWidth
    const ih = this.image.naturalHeight
    // A photo that is not square is cropped to its middle, as the server does when it can.
    const side = Math.min(iw, ih)
    const ox = (iw - side) / 2
    const oy = (ih - side) / 2
    const m = warpMesh(this.landmarks, pose)
    const n = MESH + 1
    const pad = 0.6
    for (let t = 0; t < this.tris.length; t += 3) {
      const at = (k: number): { s: [number, number]; d: [number, number] } => {
        const v = this.tris[t + k]!
        return { s: [ox + ((v % n) / MESH) * side, oy + (Math.floor(v / n) / MESH) * side], d: [m[v * 2]! * PHOTO_PX, m[v * 2 + 1]! * PHOTO_PX] }
      }
      const p = [at(0), at(1), at(2)] as const
      const map = triAffine([p[0].s, p[1].s, p[2].s], [p[0].d, p[1].d, p[2].d])
      if (!map) continue
      // Grow the clip a little so neighbouring triangles overlap and no seam shows.
      const cx = (p[0].d[0] + p[1].d[0] + p[2].d[0]) / 3
      const cy = (p[0].d[1] + p[1].d[1] + p[2].d[1]) / 3
      g.save()
      g.beginPath()
      p.forEach(({ d }, i) => {
        const l = Math.hypot(d[0] - cx, d[1] - cy) || 1
        const x = d[0] + ((d[0] - cx) / l) * pad
        const y = d[1] + ((d[1] - cy) / l) * pad
        if (i === 0) g.moveTo(x, y)
        else g.lineTo(x, y)
      })
      g.closePath()
      g.clip()
      g.setTransform(...map)
      g.drawImage(this.image, 0, 0)
      g.restore()
    }
    for (const s of photoMouth(this.landmarks, pose)) paintShape(g, s, PHOTO_PX, PALETTES.classic)
  }

  destroy(): void {
    this.el.remove()
  }
}

/** A shape on a canvas. `scale` maps the shape's units to pixels (the photo's 0..1, or a look's 0..100). */
export function paintShape(g: CanvasRenderingContext2D, s: Shape, size: number, palette: Record<Role, string>, unit = 1): void {
  const k = size / unit
  g.fillStyle = palette[s.fill]
  g.beginPath()
  if (s.t === 'e') g.ellipse(s.cx * k, s.cy * k, s.rx * k, s.ry * k, (s.rot * Math.PI) / 180, 0, Math.PI * 2)
  else s.pts.forEach(([x, y], i) => (i === 0 ? g.moveTo(x * k, y * k) : g.lineTo(x * k, y * k)))
  g.closePath()
  g.fill()
}

/** A drawn look on a canvas with the "AI avatar" label burnt in: what the studio records as the camera track. */
export class CanvasLook implements Face {
  readonly el: HTMLCanvasElement
  private readonly g: CanvasRenderingContext2D

  constructor(private readonly look: Look, private readonly size = 480, private readonly label = true) {
    this.el = document.createElement('canvas')
    this.el.width = size
    this.el.height = size
    this.g = this.el.getContext('2d')!
  }

  draw(pose: Pose): void {
    const p = PALETTES[this.look]
    const g = this.g
    g.fillStyle = p.bg
    g.fillRect(0, 0, this.size, this.size)
    for (const s of scene(this.look, pose)) paintShape(g, s, this.size, p, 100)
    if (this.label) drawLabel(g, this.size)
  }

  destroy(): void {
    this.el.remove()
  }
}

/** The "AI avatar" pill, burnt into a canvas the studio records (the same place and look as the exporter's). */
export function drawLabel(g: CanvasRenderingContext2D, size: number): void {
  const fontPx = Math.round(size * 0.058)
  g.font = `600 ${fontPx}px system-ui, sans-serif`
  const w = g.measureText(LABEL).width + fontPx
  const h = fontPx * 1.6
  const x = (size - w) / 2
  const y = size * 0.84 - h / 2
  g.fillStyle = 'rgba(0,0,0,0.72)'
  g.beginPath()
  g.roundRect(x, y, w, h, h / 2)
  g.fill()
  g.fillStyle = '#ffffff'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(LABEL, size / 2, y + h / 2 + 1)
}

/** The photo puppet on a square canvas with the label, for the studio to record. */
export class CanvasPhoto implements Face {
  readonly el: HTMLCanvasElement
  private readonly g: CanvasRenderingContext2D
  private readonly photo: PhotoFace

  constructor(source: PhotoSource, private readonly size = 480) {
    this.photo = new PhotoFace(source)
    this.el = document.createElement('canvas')
    this.el.width = size
    this.el.height = size
    this.g = this.el.getContext('2d')!
  }

  draw(pose: Pose): void {
    this.photo.draw(pose)
    this.g.fillStyle = PALETTES.classic.bg
    this.g.fillRect(0, 0, this.size, this.size)
    this.g.drawImage(this.photo.el, 0, 0, this.size, this.size)
    drawLabel(this.g, this.size)
  }

  destroy(): void {
    this.photo.destroy()
    this.el.remove()
  }
}

export function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

export interface StageData {
  look: Look | 'photo'
  seed: number
  durationMs: number
  /** The encoded viseme track (avatar-visemes.ts). */
  visemes: string
  photo?: PhotoSource
}

/**
 * One avatar in a layer element: the face goes inside `.avatar-face`, and a loop draws it from a clock. `clock()` is the
 * recording's time in ms and `playing()` whether its voice is sounding; paused, the mouth closes and the idle motion
 * (blinks, breathing, gaze) goes on from a free-running clock.
 */
export class AvatarStage {
  readonly face: Face
  readonly motion: AvatarMotion
  private raf = 0
  private freeFrom = 0
  private wasPlaying = true
  private frozen = 0
  private shown = -1
  private readonly reduced = reducedMotion()

  constructor(private readonly layer: HTMLElement, data: StageData, private readonly clock: () => number, private readonly playing: () => boolean) {
    this.motion = new AvatarMotion(data.visemes, { seed: data.seed, durationMs: data.durationMs, reduced: this.reduced })
    this.face = data.look === 'photo' && data.photo ? new PhotoFace(data.photo) : new SvgFace(data.look === 'photo' ? 'classic' : data.look)
    layer.querySelector('[data-avatar-face]')?.replaceChildren(this.face.el)
    layer.dataset['avatarLook'] = data.look
    this.frame(performance.now())
  }

  /** Draw once and keep drawing while the page shows (the loop stops itself with the page, and with destroy()). */
  start(): void {
    const tick = (now: number): void => {
      this.frame(now)
      this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  frame(now: number): void {
    const playing = this.playing()
    const media = this.clock()
    let at = media
    if (!playing) {
      if (this.wasPlaying) { this.frozen = media; this.freeFrom = now }
      at = this.frozen + (now - this.freeFrom)
    }
    this.wasPlaying = playing
    const pose = this.motion.poseAt(at)
    const out: Pose = playing ? pose : { ...pose, open: 0, wide: 0.5, round: 0, teeth: 0 }
    this.face.draw(out)
    const level = mouthLevel(out.open)
    if (level !== this.shown) { this.shown = level; this.layer.dataset['avatarMouth'] = String(level) }
  }

  destroy(): void {
    cancelAnimationFrame(this.raf)
    this.face.destroy()
  }
}

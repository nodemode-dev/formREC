/**
 * The AI avatar drawn without a browser, for MP4 exports (edit's exporter draws it where the camera bubble would be).
 * The same geometry the page draws (web/src/avatar-draw.ts: a look's shapes, or the photo puppet's mesh), the same pose
 * for the same moment (web/src/avatar-motion.ts), rasterised here with 4x vertical anti-aliasing into raw RGBA frames
 * that FFmpeg encodes to H.264. The "AI avatar" label is drawn into every frame with a built-in 5x7 bitmap font, so
 * the export is labelled whatever FFmpeg's build can do (no drawtext, no fonts). No dependency, no network.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { ffmpegPath } from '../../studio/remux.js'
import { AvatarMotion, type Pose } from '../../../web/src/avatar-motion.js'
import {
  DEFAULT_LANDMARKS, hexOf, MESH, meshTriangles, PALETTES, photoMouth, scene, warpMesh, type Landmarks, type Look, type Role, type Shape,
} from '../../../web/src/avatar-draw.js'

export const TILE = 240
export const FPS = 25
export const LABEL_TEXT = 'AI avatar'

export class Canvas {
  readonly data: Uint8Array
  private readonly cov: Float32Array

  constructor(readonly size: number) {
    this.data = new Uint8Array(size * size * 4)
    this.cov = new Float32Array(size)
  }

  fill(rgb: readonly [number, number, number]): void {
    for (let i = 0; i < this.data.length; i += 4) { this.data[i] = rgb[0]; this.data[i + 1] = rgb[1]; this.data[i + 2] = rgb[2]; this.data[i + 3] = 255 }
  }

  /** A polygon (pixel coordinates) filled with a colour at an opacity, anti-aliased with 4 sub-scanlines a row. */
  polygon(pts: readonly (readonly [number, number])[], rgb: readonly [number, number, number], alpha = 1): void {
    const n = pts.length
    if (n < 3) return
    let minY = Infinity
    let maxY = -Infinity
    for (const p of pts) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]) }
    const SUB = 4
    const W = this.size
    const xs: number[] = []
    for (let y = Math.max(0, Math.floor(minY)); y <= Math.min(W - 1, Math.ceil(maxY)); y++) {
      this.cov.fill(0)
      let lo = W
      let hi = -1
      for (let s = 0; s < SUB; s++) {
        const sy = y + (s + 0.5) / SUB
        xs.length = 0
        for (let i = 0; i < n; i++) {
          const a = pts[i]!
          const b = pts[(i + 1) % n]!
          if ((a[1] <= sy && b[1] > sy) || (b[1] <= sy && a[1] > sy)) xs.push(a[0] + ((sy - a[1]) * (b[0] - a[0])) / (b[1] - a[1]))
        }
        xs.sort((p, q) => p - q)
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const x0 = Math.max(0, Math.min(W, xs[k]!))
          const x1 = Math.max(0, Math.min(W, xs[k + 1]!))
          if (x1 <= x0) continue
          const i0 = Math.floor(x0)
          const i1 = Math.min(W - 1, Math.floor(x1))
          lo = Math.min(lo, i0)
          hi = Math.max(hi, i1)
          if (i0 === i1) { this.cov[i0]! += (x1 - x0) / SUB; continue }
          this.cov[i0]! += (i0 + 1 - x0) / SUB
          for (let i = i0 + 1; i < i1; i++) this.cov[i]! += 1 / SUB
          this.cov[i1]! += (x1 - i1) / SUB
        }
      }
      for (let x = lo; x <= hi; x++) {
        const c = Math.min(1, this.cov[x]!) * alpha
        if (c <= 0) continue
        const o = (y * W + x) * 4
        this.data[o] = this.data[o]! + (rgb[0] - this.data[o]!) * c
        this.data[o + 1] = this.data[o + 1]! + (rgb[1] - this.data[o + 1]!) * c
        this.data[o + 2] = this.data[o + 2]! + (rgb[2] - this.data[o + 2]!) * c
      }
    }
  }
}

/** An ellipse as a polygon in pixel space. */
function ellipsePoints(cx: number, cy: number, rx: number, ry: number, rotDeg: number): [number, number][] {
  const out: [number, number][] = []
  const a = (rotDeg * Math.PI) / 180
  const cos = Math.cos(a)
  const sin = Math.sin(a)
  const steps = Math.max(24, Math.min(96, Math.round(Math.max(rx, ry) * 1.2)))
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2
    const x = Math.cos(t) * rx
    const y = Math.sin(t) * ry
    out.push([cx + x * cos - y * sin, cy + x * sin + y * cos])
  }
  return out
}

export function paintShapes(c: Canvas, shapes: readonly Shape[], palette: Record<Role, string>, unit: number): void {
  const k = c.size / unit
  for (const s of shapes) {
    const rgb = hexOf(palette[s.fill])
    c.polygon(s.t === 'e' ? ellipsePoints(s.cx * k, s.cy * k, s.rx * k, s.ry * k, s.rot) : s.pts.map(([x, y]): [number, number] => [x * k, y * k]), rgb)
  }
}

/** The photo puppet: each triangle of the warped mesh filled from the photo (bilinear), then the mouth's inside over it. */
export function paintPhoto(c: Canvas, photo: { rgba: Uint8Array; side: number }, landmarks: Landmarks, pose: Pose): void {
  const m = warpMesh(landmarks, pose)
  const tris = meshTriangles(MESH)
  const n = MESH + 1
  const S = c.size
  const sample = (u: number, v: number): [number, number, number] => {
    const x = Math.max(0, Math.min(photo.side - 1.001, u * (photo.side - 1)))
    const y = Math.max(0, Math.min(photo.side - 1.001, v * (photo.side - 1)))
    const x0 = Math.floor(x)
    const y0 = Math.floor(y)
    const fx = x - x0
    const fy = y - y0
    const at = (xx: number, yy: number, ch: number): number => photo.rgba[(yy * photo.side + xx) * 4 + ch]!
    const out: [number, number, number] = [0, 0, 0]
    for (let ch = 0; ch < 3; ch++) {
      out[ch] = (at(x0, y0, ch) * (1 - fx) + at(x0 + 1, y0, ch) * fx) * (1 - fy) + (at(x0, y0 + 1, ch) * (1 - fx) + at(x0 + 1, y0 + 1, ch) * fx) * fy
    }
    return out
  }
  for (let t = 0; t < tris.length; t += 3) {
    const ids = [tris[t]!, tris[t + 1]!, tris[t + 2]!]
    const d = ids.map((v) => [m[v * 2]! * S, m[v * 2 + 1]! * S] as const)
    const u = ids.map((v) => [(v % n) / MESH, Math.floor(v / n) / MESH] as const)
    const [d0, d1, d2] = [d[0]!, d[1]!, d[2]!]
    const det = (d1[0] - d0[0]) * (d2[1] - d0[1]) - (d2[0] - d0[0]) * (d1[1] - d0[1])
    if (Math.abs(det) < 1e-9) continue
    const minX = Math.max(0, Math.floor(Math.min(d0[0], d1[0], d2[0])))
    const maxX = Math.min(S - 1, Math.ceil(Math.max(d0[0], d1[0], d2[0])))
    const minY = Math.max(0, Math.floor(Math.min(d0[1], d1[1], d2[1])))
    const maxY = Math.min(S - 1, Math.ceil(Math.max(d0[1], d1[1], d2[1])))
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5
        const py = y + 0.5
        const w1 = ((px - d0[0]) * (d2[1] - d0[1]) - (d2[0] - d0[0]) * (py - d0[1])) / det
        const w2 = ((d1[0] - d0[0]) * (py - d0[1]) - (px - d0[0]) * (d1[1] - d0[1])) / det
        const w0 = 1 - w1 - w2
        const e = -0.02
        if (w0 < e || w1 < e || w2 < e) continue
        const [r, g, b] = sample(w0 * u[0]![0] + w1 * u[1]![0] + w2 * u[2]![0], w0 * u[0]![1] + w1 * u[1]![1] + w2 * u[2]![1])
        const o = (y * S + x) * 4
        c.data[o] = r; c.data[o + 1] = g; c.data[o + 2] = b; c.data[o + 3] = 255
      }
    }
  }
  paintShapes(c, photoMouth(landmarks, pose), PALETTES.classic, 1)
}

// A 5x7 bitmap font for the letters of the label, one string per row.
const GLYPHS: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  v: ['00000', '00000', '10001', '10001', '10001', '01010', '00100'],
  t: ['01000', '01000', '11100', '01000', '01000', '01001', '00110'],
  r: ['00000', '00000', '10110', '11001', '10000', '10000', '10000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}

/** The label: a dark pill in the lower part of the tile with the words in white. The circle mask of a round bubble keeps it whole. */
export function paintLabel(c: Canvas, text = LABEL_TEXT): void {
  const S = c.size
  const cell = S * 0.0095
  const chars = [...text]
  const cells = chars.length * 6 - 1
  const pillW = cells * cell + cell * 5
  const pillH = 7 * cell + cell * 3
  const cx = S / 2
  const cy = S * 0.84
  const r = pillH / 2
  const pill: [number, number][] = []
  for (let i = 0; i <= 24; i++) {
    const a = Math.PI / 2 + (i / 24) * Math.PI
    pill.push([cx - pillW / 2 + r + Math.cos(a) * r, cy + Math.sin(a) * r])
  }
  for (let i = 0; i <= 24; i++) {
    const a = -Math.PI / 2 + (i / 24) * Math.PI
    pill.push([cx + pillW / 2 - r + Math.cos(a) * r, cy + Math.sin(a) * r])
  }
  c.polygon(pill, [0, 0, 0], 0.72)
  let x = cx - (cells * cell) / 2
  const y0 = cy - (7 * cell) / 2
  for (const ch of chars) {
    const rows = GLYPHS[ch] ?? GLYPHS[' ']!
    rows.forEach((row, ry) => {
      for (let rx = 0; rx < 5; rx++) {
        if (row[rx] !== '1') continue
        const px = x + rx * cell
        const py = y0 + ry * cell
        c.polygon([[px, py], [px + cell, py], [px + cell, py + cell], [px, py + cell]], [255, 255, 255])
      }
    })
    x += 6 * cell
  }
}

export interface RasterInput {
  look: Look | 'photo'
  visemes: string
  seed: number
  durationMs: number
  /** For the photo look: the photo as square RGBA pixels, and its landmarks. */
  photo?: { rgba: Uint8Array; side: number; landmarks?: Landmarks }
  size?: number
  fps?: number
}

/** One frame of the avatar at a moment (the pose is the motion's). */
export function drawFrame(c: Canvas, input: RasterInput, motion: AvatarMotion, ms: number): void {
  const pose = motion.poseAt(ms)
  const look: Look = input.look === 'photo' ? 'classic' : input.look
  c.fill(hexOf(PALETTES[look].bg))
  if (input.look === 'photo' && input.photo) paintPhoto(c, input.photo, input.photo.landmarks ?? DEFAULT_LANDMARKS, pose)
  else paintShapes(c, scene(look, pose), PALETTES[look], 100)
  paintLabel(c)
}

/** The photo as square RGBA pixels, decoded by FFmpeg (any format it reads), centre-cropped. */
export async function decodePhoto(file: string, side = 512): Promise<{ rgba: Uint8Array; side: number }> {
  const child = spawn(ffmpegPath(), ['-v', 'error', '-protocol_whitelist', 'file', '-i', file, '-frames:v', '1', '-vf', `crop='min(iw,ih)':'min(iw,ih)',scale=${side}:${side}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const parts: Buffer[] = []
  let err = ''
  child.stdout.on('data', (b: Buffer) => parts.push(b))
  child.stderr.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-2000) })
  const [code] = (await once(child, 'close')) as [number]
  const rgba = Buffer.concat(parts)
  if (code !== 0 || rgba.length !== side * side * 4) throw new Error(`the avatar photo could not be read${err ? `: ${err.trim()}` : ''}`)
  return { rgba: new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.length), side }
}

/** Render the avatar for a whole recording to an H.264 MP4 (square tile, yuv420p), frame by frame. */
export async function renderAvatarVideo(input: RasterInput, out: string): Promise<void> {
  const size = input.size ?? TILE
  const fps = input.fps ?? FPS
  const motion = new AvatarMotion(input.visemes, { seed: input.seed, durationMs: input.durationMs })
  const frames = Math.max(1, Math.ceil((input.durationMs / 1000) * fps))
  const ff = spawn(ffmpegPath(), [
    '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${size}x${size}`, '-r', String(fps), '-i', '-',
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out,
  ], { stdio: ['pipe', 'ignore', 'pipe'] })
  let err = ''
  ff.stderr.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-2000) })
  const closed = once(ff, 'close') as Promise<[number]>
  ff.stdin.on('error', () => undefined)
  const canvas = new Canvas(size)
  for (let f = 0; f < frames; f++) {
    drawFrame(canvas, input, motion, (f * 1000) / fps)
    if (!ff.stdin.write(Buffer.from(canvas.data))) await once(ff.stdin, 'drain')
  }
  ff.stdin.end()
  const [code] = await closed
  if (code !== 0) throw new Error(`FFmpeg could not encode the avatar${err ? `: ${err.trim()}` : ''}`)
}

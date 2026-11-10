/**
 * What the avatar looks like, as plain geometry (Loom R2-45). A look is a function from a pose (avatar-motion.ts) to a
 * list of shapes in a 100 x 100 box: ellipses and polygons with a colour role. Pure, so three renderers draw the same
 * face from it: SVG in the page (web/src/avatar-render.ts), a canvas for the live studio avatar and the photo puppet,
 * and the server's rasteriser that burns the avatar into MP4 exports (src/features/ai/avatar-raster.ts).
 *
 * Colours are roles (bg, skin, ink...), never values in the shapes. The page maps a role to the CSS token
 * --avatar-<role> (web/styles/avatar.css, set per look); the rasteriser uses PALETTES below. A test keeps the two the same.
 *
 * The photo avatar is a 2D puppet: one still photo on a mesh. `warpMesh` moves the mesh's vertices with the pose: the
 * jaw and lips with the mouth, the eyelids with the blink, the whole head a little with the head motion. The border
 * vertices never move and every vertex stays inside the picture, so the warp can never show an edge or leave the image.
 */
import type { Pose } from './avatar-motion.js'

export const LOOKS = ['classic', 'minimal', 'robot'] as const
export type Look = (typeof LOOKS)[number]
export const LOOK_LABEL: Record<Look, string> = { classic: 'Friendly', minimal: 'Minimal', robot: 'Robot' }

export const ROLES = ['bg', 'skin', 'shade', 'ink', 'white', 'cavity', 'lip', 'teeth', 'accent'] as const
export type Role = (typeof ROLES)[number]

export interface Ellipse { t: 'e'; cx: number; cy: number; rx: number; ry: number; rot: number; fill: Role }
export interface Polygon { t: 'p'; pts: [number, number][]; fill: Role }
export type Shape = Ellipse | Polygon

/** The colours of each look, as the same values web/styles/avatar.css gives the tokens. */
export const PALETTES: Record<Look, Record<Role, string>> = {
  classic: { bg: '#1e2a3a', skin: '#f2c9a5', shade: '#d9a982', ink: '#2b2118', white: '#fbfbfb', cavity: '#5a1d27', lip: '#c4574f', teeth: '#fbfbf5', accent: '#f97316' },
  minimal: { bg: '#f4f1ea', skin: '#ffffff', shade: '#d8d3c8', ink: '#22201c', white: '#ffffff', cavity: '#22201c', lip: '#22201c', teeth: '#ffffff', accent: '#f97316' },
  robot: { bg: '#10151c', skin: '#9fb3c8', shade: '#6f869d', ink: '#0b1118', white: '#d9f3ff', cavity: '#0b1118', lip: '#4f6479', teeth: '#d9f3ff', accent: '#37c8ff' },
}

export const hexOf = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]

type Pt = [number, number]

/** The head's motion applied to a point: tilt about the face's centre, then the offset. */
function mover(pose: Pose): (x: number, y: number) => Pt {
  const a = (pose.tilt * Math.PI) / 180
  const cos = Math.cos(a)
  const sin = Math.sin(a)
  return (x, y) => {
    const dx = x - 50
    const dy = y - 54
    return [50 + dx * cos - dy * sin + pose.headX, 54 + dx * sin + dy * cos + pose.headY]
  }
}

/** A thick line along points as one polygon (a ribbon), for brows and smiles. */
export function ribbon(points: readonly Pt[], width: number): Pt[] {
  const left: Pt[] = []
  const right: Pt[] = []
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)]!
    const b = points[Math.min(points.length - 1, i + 1)]!
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    const nx = (-(b[1] - a[1]) / len) * (width / 2)
    const ny = ((b[0] - a[0]) / len) * (width / 2)
    left.push([points[i]![0] + nx, points[i]![1] + ny])
    right.push([points[i]![0] - nx, points[i]![1] - ny])
  }
  return [...left, ...right.reverse()]
}

/** A superellipse as a polygon: n 2 is an ellipse, higher is boxier. */
function superellipse(cx: number, cy: number, rx: number, ry: number, n: number, steps = 24): Pt[] {
  const out: Pt[] = []
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2
    const c = Math.cos(a)
    const s = Math.sin(a)
    out.push([cx + rx * Math.sign(c) * Math.abs(c) ** (2 / n), cy + ry * Math.sign(s) * Math.abs(s) ** (2 / n)])
  }
  return out
}

export interface MouthGeometry { cx: number; cy: number; halfW: number; halfH: number }

/** The mouth's size from the pose: spread widens it, rounding narrows it, the opening sets its height. */
export function mouthGeometry(pose: Pick<Pose, 'open' | 'wide' | 'round'>, cx = 50, cy = 71, base = 12): MouthGeometry {
  return { cx, cy, halfW: base * (0.72 + 0.5 * pose.wide - 0.38 * pose.round), halfH: 0.9 + 7.4 * pose.open + 1.6 * pose.round * pose.open }
}

/** The mouth as shapes, moved with the head: lips, the dark inside, teeth when they show, or a smile when closed. */
function mouth(look: Look, pose: Pose, move: (x: number, y: number) => Pt): Shape[] {
  const g = mouthGeometry(pose)
  const shapes: Shape[] = []
  const poly = (pts: Pt[], fill: Role): Polygon => ({ t: 'p', pts: pts.map(([x, y]) => move(x, y)), fill })
  if (g.halfH < 1.6) {
    const lift = 1.4 + pose.wide * 1.2
    const line: Pt[] = [[g.cx - g.halfW, g.cy - lift * 0.4], [g.cx - g.halfW * 0.5, g.cy + lift * 0.5], [g.cx, g.cy + lift * 0.7], [g.cx + g.halfW * 0.5, g.cy + lift * 0.5], [g.cx + g.halfW, g.cy - lift * 0.4]]
    shapes.push(poly(ribbon(line, look === 'robot' ? 2.4 : 2), look === 'robot' ? 'accent' : 'lip'))
    return shapes
  }
  const n = look === 'robot' ? 4 : 2
  shapes.push(poly(superellipse(g.cx, g.cy, g.halfW + 1.3, g.halfH + 1.3, n), 'lip'))
  shapes.push(poly(superellipse(g.cx, g.cy, g.halfW, g.halfH, n), 'cavity'))
  if (pose.teeth > 0.25) {
    const th = Math.min(g.halfH * 0.9, 1.2 + 2.8 * pose.teeth)
    shapes.push(poly([[g.cx - g.halfW * 0.82, g.cy - g.halfH * 0.86], [g.cx + g.halfW * 0.82, g.cy - g.halfH * 0.86], [g.cx + g.halfW * 0.72, g.cy - g.halfH * 0.86 + th], [g.cx - g.halfW * 0.72, g.cy - g.halfH * 0.86 + th]], 'teeth'))
  }
  return shapes
}

function eye(look: Look, side: -1 | 1, pose: Pose, move: (x: number, y: number) => Pt): Shape[] {
  const cx = 50 + side * 17
  const cy = 45
  const [x, y] = move(cx, cy)
  const open = 1 - pose.blink
  const out: Shape[] = []
  const rot = pose.tilt
  if (look === 'minimal') {
    out.push({ t: 'e', cx: x + pose.gazeX * 1.5, cy: y + pose.gazeY * 1.2, rx: 3.2, ry: Math.max(0.5, 3.6 * open), rot, fill: 'ink' })
    return out
  }
  if (look === 'robot') {
    out.push({ t: 'p', pts: [[cx - 7, cy - 4.5 * open - 0.5], [cx + 7, cy - 4.5 * open - 0.5], [cx + 7, cy + 4.5 * open + 0.5], [cx - 7, cy + 4.5 * open + 0.5]].map(([a, b]) => move(a!, b!)), fill: 'accent' })
    return out
  }
  out.push({ t: 'e', cx: x, cy: y, rx: 6.4, ry: Math.max(0.6, 6.8 * open), rot, fill: 'white' })
  const px = x + pose.gazeX * 2.6
  const py = y + pose.gazeY * 2.2
  out.push({ t: 'e', cx: px, cy: py, rx: 3.1, ry: Math.max(0.5, 3.1 * Math.min(1, open * 1.2)), rot, fill: 'ink' })
  return out
}

function brows(look: Look, pose: Pose, move: (x: number, y: number) => Pt): Shape[] {
  if (look === 'robot') return []
  const lift = pose.brow * 3 + (look === 'minimal' ? 0 : pose.blink * 0.8)
  const out: Shape[] = []
  for (const side of [-1, 1] as const) {
    const cx = 50 + side * 17
    const y = 34 - lift
    const line: Pt[] = [[cx - 7, y + 1 * side * -0.0 + 1], [cx, y - 1.2], [cx + 7, y + 1]]
    out.push({ t: 'p', pts: ribbon(line.map(([a, b]) => move(a, b)), 2.2), fill: 'ink' })
  }
  return out
}

/** One look at one pose, back to front. */
export function scene(look: Look, pose: Pose): Shape[] {
  const move = mover(pose)
  const shapes: Shape[] = []
  const breath = 1 + pose.breath * 0.025
  // Shoulders, rising a little with each breath.
  shapes.push(look === 'robot'
    ? { t: 'p', pts: [[16, 100], [22, 86 - pose.breath * 1.2], [78, 86 - pose.breath * 1.2], [84, 100]], fill: 'shade' }
    : { t: 'e', cx: 50, cy: 104 - pose.breath * 1.2, rx: 38 * breath, ry: 17 * breath, rot: 0, fill: 'shade' })
  // Neck, then the head.
  shapes.push({ t: 'p', pts: [[42, 78], [58, 78], [60, 92], [40, 92]], fill: 'shade' })
  if (look === 'robot') {
    const [ax, ay] = move(50, 14)
    shapes.push({ t: 'p', pts: ribbon([move(50, 24), [ax, ay]], 2), fill: 'shade' })
    shapes.push({ t: 'e', cx: ax, cy: ay - 1, rx: 3, ry: 3, rot: 0, fill: 'accent' })
    shapes.push({ t: 'p', pts: superellipse(50, 53, 33, 29, 6).map(([a, b]) => move(a, b)), fill: 'skin' })
    shapes.push({ t: 'p', pts: superellipse(50, 45, 25, 11, 6).map(([a, b]) => move(a, b)), fill: 'ink' })
  } else if (look === 'minimal') {
    shapes.push({ t: 'p', pts: superellipse(50, 53, 31, 31, 3.2).map(([a, b]) => move(a, b)), fill: 'skin' })
    const [ex, ey] = move(50, 53)
    shapes.push({ t: 'e', cx: ex, cy: ey, rx: 31.8, ry: 31.8, rot: 0, fill: 'shade' })
    shapes.push({ t: 'p', pts: superellipse(50, 53, 30, 30, 3.2).map(([a, b]) => move(a, b)), fill: 'skin' })
  } else {
    const [hx, hy] = move(50, 52)
    for (const side of [-1, 1] as const) {
      const [x, y] = move(50 + side * 33, 52)
      shapes.push({ t: 'e', cx: x, cy: y, rx: 4.5, ry: 7, rot: pose.tilt, fill: 'shade' })
    }
    shapes.push({ t: 'e', cx: hx, cy: hy, rx: 31, ry: 35, rot: pose.tilt, fill: 'skin' })
    // Hair: a cap above the brows.
    shapes.push({ t: 'p', pts: [[19, 44], [20, 28], [30, 17], [50, 13], [70, 17], [80, 28], [81, 44], [74, 34], [62, 28], [50, 27], [38, 28], [26, 34]].map(([a, b]) => move(a!, b!)), fill: 'ink' })
    const [nx, ny] = move(50, 57)
    shapes.push({ t: 'e', cx: nx, cy: ny, rx: 2.2, ry: 3, rot: pose.tilt, fill: 'shade' })
  }
  shapes.push(...brows(look, pose, move), ...eye(look, -1, pose, move), ...eye(look, 1, pose, move), ...mouth(look, pose, move))
  return shapes
}

// ---------------------------------------------------------------------------------------------------------- photo

export interface Landmarks {
  eyeL: { x: number; y: number }
  eyeR: { x: number; y: number }
  mouth: { x: number; y: number; w: number }
}

/** A centred portrait: where the person marks the eyes and the mouth on their photo is saved over this (0 to 1 of the picture). */
export const DEFAULT_LANDMARKS: Landmarks = { eyeL: { x: 0.36, y: 0.4 }, eyeR: { x: 0.64, y: 0.4 }, mouth: { x: 0.5, y: 0.68, w: 0.22 } }

export const MESH = 16

export interface Mesh { cols: number; positions: Float32Array; rest: Float32Array }

function sstep(x: number): number {
  const t = Math.max(0, Math.min(1, x))
  return t * t * (3 - 2 * t)
}

/** The undeformed grid: (cols + 1) squared vertices, x then y, row by row, in 0..1 of the picture. */
export function gridMesh(cols = MESH): Float32Array {
  const n = cols + 1
  const out = new Float32Array(n * n * 2)
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { out[(j * n + i) * 2] = i / cols; out[(j * n + i) * 2 + 1] = j / cols }
  return out
}

/** Two triangles per cell, as vertex indices (counter-clockwise on the grid). */
export function meshTriangles(cols = MESH): number[] {
  const n = cols + 1
  const out: number[] = []
  for (let j = 0; j < cols; j++) for (let i = 0; i < cols; i++) {
    const a = j * n + i
    out.push(a, a + 1, a + n, a + 1, a + n + 1, a + n)
  }
  return out
}

export const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))

export type Tri = [[number, number], [number, number], [number, number]]

/** The affine map [a, b, c, d, e, f] (canvas setTransform order) that takes triangle s onto triangle d, or undefined for a flat one. */
export function triAffine(s: Tri, d: Tri): [number, number, number, number, number, number] | undefined {
  const [[sx0, sy0], [sx1, sy1], [sx2, sy2]] = s
  const [[dx0, dy0], [dx1, dy1], [dx2, dy2]] = d
  const det = (sx1 - sx0) * (sy2 - sy0) - (sx2 - sx0) * (sy1 - sy0)
  if (Math.abs(det) < 1e-12) return undefined
  const a = ((dx1 - dx0) * (sy2 - sy0) - (dx2 - dx0) * (sy1 - sy0)) / det
  const b = ((dy1 - dy0) * (sy2 - sy0) - (dy2 - dy0) * (sy1 - sy0)) / det
  const c = ((dx2 - dx0) * (sx1 - sx0) - (dx1 - dx0) * (sx2 - sx0)) / det
  const e2 = ((dy2 - dy0) * (sx1 - sx0) - (dy1 - dy0) * (sx2 - sx0)) / det
  return [a, b, c, e2, dx0 - a * sx0 - c * sy0, dy0 - b * sx0 - e2 * sy0]
}

/**
 * The mesh warped by a pose. Every displacement is weighted by a smooth falloff around its landmark (zero outside it),
 * the head's motion is weighted by the distance to the picture's edge (zero on it), and the result is clamped into the
 * picture, so the image's bounds hold whatever the pose.
 */
export function warpMesh(lm: Landmarks, pose: Pose, cols = MESH): Float32Array {
  const rest = gridMesh(cols)
  const out = new Float32Array(rest)
  const n = cols + 1
  const mw = Math.max(0.06, lm.mouth.w)
  const reach = mw * 1.25
  const eyeR = Math.max(0.04, Math.abs(lm.eyeR.x - lm.eyeL.x) * 0.3)
  const headShift = { x: pose.headX * 0.0035, y: pose.headY * 0.0035 }
  const tilt = (pose.tilt * Math.PI) / 180 * 0.35
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = (j * n + i) * 2
      let x = rest[k]!
      let y = rest[k + 1]!
      if (i === 0 || j === 0 || i === cols || j === cols) continue
      // The head: a shift and a small turn that fade to nothing at the picture's edge.
      const edge = sstep(Math.min(x, 1 - x, y, 1 - y) / 0.3)
      const rx = x - 0.5
      const ry = y - 0.5
      x += edge * (headShift.x - ry * tilt)
      y += edge * (headShift.y + rx * tilt) + edge * pose.breath * 0.004 * (y > 0.7 ? 1 : 0)
      // The mouth: the jaw and lower lip drop with the opening, the corners spread or pucker.
      const dx = (x - lm.mouth.x) / reach
      const dy = (y - lm.mouth.y) / (reach * 1.15)
      const wm = sstep(1 - Math.hypot(dx, dy))
      if (wm > 0) {
        const below = sstep((y - lm.mouth.y) / (reach * 0.5) + 0.5)
        y += wm * below * pose.open * mw * 0.62
        x = lm.mouth.x + (x - lm.mouth.x) * (1 + wm * (0.34 * (pose.wide - 0.5) - 0.3 * pose.round))
        y -= wm * (1 - below) * pose.open * mw * 0.05
      }
      // The eyelids: squash the eye toward its middle line.
      for (const e of [lm.eyeL, lm.eyeR]) {
        const we = sstep(1 - Math.hypot(x - e.x, (y - e.y) * 1.4) / eyeR)
        if (we > 0) y = e.y + (y - e.y) * (1 - 0.85 * pose.blink * we)
      }
      out[k] = clamp01(x)
      out[k + 1] = clamp01(y)
    }
  }
  return out
}

/** The dark gap and teeth to draw over the warped picture where the mouth opens, in 0..1 of the picture. */
export function photoMouth(lm: Landmarks, pose: Pose): Shape[] {
  const mw = Math.max(0.06, lm.mouth.w)
  const halfW = (mw / 2) * (1 + 0.34 * (pose.wide - 0.5) - 0.3 * pose.round) * 0.92
  const gap = pose.open * mw * 0.62 * 0.5
  if (gap < 0.004) return []
  const cy = lm.mouth.y + gap * 0.9
  const out: Shape[] = [{ t: 'p', pts: superellipse(lm.mouth.x, cy, halfW, gap, 2.4, 20), fill: 'cavity' }]
  if (pose.teeth > 0.3 && gap > 0.012) {
    const th = Math.min(gap * 0.9, 0.012 + 0.018 * pose.teeth)
    out.push({ t: 'p', pts: [[lm.mouth.x - halfW * 0.78, cy - gap * 0.85], [lm.mouth.x + halfW * 0.78, cy - gap * 0.85], [lm.mouth.x + halfW * 0.7, cy - gap * 0.85 + th], [lm.mouth.x - halfW * 0.7, cy - gap * 0.85 + th]], fill: 'teeth' })
  }
  return out
}

/** The photo avatar's palette for the overlays (the mouth's inside is dark whatever the look). */
export const PHOTO_PALETTE = PALETTES.classic

/** The photo puppet (web/src/avatar-draw.ts): the mesh warps the mouth and eyelids and never leaves the picture. */
import { describe, expect, it } from 'vitest'
import { DEFAULT_LANDMARKS, gridMesh, LOOKS, MESH, meshTriangles, PALETTES, photoMouth, ROLES, scene, warpMesh, type Landmarks } from '../web/src/avatar-draw.js'
import { MOUTHS, NEUTRAL_POSE, type Pose } from '../web/src/avatar-motion.js'
import { readFileSync } from 'node:fs'

const pose = (over: Partial<Pose>): Pose => ({ ...NEUTRAL_POSE, ...over })
const area = (m: Float32Array, a: number, b: number, c: number): number =>
  ((m[b * 2]! - m[a * 2]!) * (m[c * 2 + 1]! - m[a * 2 + 1]!) - (m[c * 2]! - m[a * 2]!) * (m[b * 2 + 1]! - m[a * 2 + 1]!)) / 2

const WILD: Pose[] = [
  pose({ ...MOUTHS.ah, blink: 1, headX: 3, headY: 4, tilt: 6, breath: 1 }),
  pose({ ...MOUTHS.oo, blink: 0.5, headX: -3, headY: -4, tilt: -6 }),
  pose({ ...MOUTHS.ee, headX: 3, headY: -4, tilt: 6 }),
  pose({ open: 1.4, wide: 1, round: 1, teeth: 1, blink: 1, headX: 9, headY: 9, tilt: 20, breath: 1 }),
]
const EDGE_LM: Landmarks[] = [
  DEFAULT_LANDMARKS,
  { eyeL: { x: 0.05, y: 0.05 }, eyeR: { x: 0.95, y: 0.05 }, mouth: { x: 0.95, y: 0.95, w: 0.4 } },
  { eyeL: { x: 0.5, y: 0.5 }, eyeR: { x: 0.52, y: 0.5 }, mouth: { x: 0.5, y: 0.5, w: 0.01 } },
]

describe('the photo puppet mesh', () => {
  it('is the plain grid at rest', () => {
    const m = warpMesh(DEFAULT_LANDMARKS, NEUTRAL_POSE)
    expect(Array.from(m)).toEqual(Array.from(gridMesh(MESH)))
  })

  it('keeps every vertex inside the picture and the border where it is, for any pose and any landmarks', () => {
    const n = MESH + 1
    for (const lm of EDGE_LM) {
      for (const p of WILD) {
        const m = warpMesh(lm, p)
        const rest = gridMesh(MESH)
        for (let j = 0; j < n; j++) {
          for (let i = 0; i < n; i++) {
            const k = (j * n + i) * 2
            expect(m[k]!).toBeGreaterThanOrEqual(0)
            expect(m[k]!).toBeLessThanOrEqual(1)
            expect(m[k + 1]!).toBeGreaterThanOrEqual(0)
            expect(m[k + 1]!).toBeLessThanOrEqual(1)
            if (i === 0 || j === 0 || i === MESH || j === MESH) {
              expect(m[k]).toBe(rest[k])
              expect(m[k + 1]).toBe(rest[k + 1])
            }
          }
        }
      }
    }
  })

  it('never folds a triangle over on the poses speech makes', () => {
    const tris = meshTriangles(MESH)
    for (const p of WILD.slice(0, 3)) {
      const m = warpMesh(DEFAULT_LANDMARKS, p)
      for (let t = 0; t < tris.length; t += 3) expect(area(m, tris[t]!, tris[t + 1]!, tris[t + 2]!)).toBeGreaterThan(0)
    }
  })

  it('drops the jaw with the mouth and leaves the forehead alone', () => {
    const m = warpMesh(DEFAULT_LANDMARKS, pose({ ...MOUTHS.ah }))
    const rest = gridMesh(MESH)
    const n = MESH + 1
    const at = (j: number, i: number): number => (j * n + i) * 2 + 1
    const chin = Math.round(0.78 * MESH)
    const mid = Math.round(0.5 * MESH)
    expect(m[at(chin, mid)]! - rest[at(chin, mid)]!).toBeGreaterThan(0.02)
    expect(m[at(Math.round(0.2 * MESH), mid)]).toBeCloseTo(rest[at(Math.round(0.2 * MESH), mid)]!, 6)
  })

  it('puckers and spreads the corners of the mouth', () => {
    const n = MESH + 1
    const row = Math.round(0.68 * MESH)
    const corner = Math.round(0.6 * MESH)
    const x = (p: Pose): number => warpMesh(DEFAULT_LANDMARKS, p)[(row * n + corner) * 2]!
    expect(x(pose({ ...MOUTHS.oo }))).toBeLessThan(x(pose({ ...MOUTHS.ee })))
  })

  it('squashes the eyes shut on a blink', () => {
    const n = MESH + 1
    const j = Math.round(0.36 * MESH)
    const i = Math.round(0.36 * MESH)
    const open = warpMesh(DEFAULT_LANDMARKS, NEUTRAL_POSE)[(j * n + i) * 2 + 1]!
    const shut = warpMesh(DEFAULT_LANDMARKS, pose({ blink: 1 }))[(j * n + i) * 2 + 1]!
    expect(Math.abs(shut - DEFAULT_LANDMARKS.eyeL.y)).toBeLessThan(Math.abs(open - DEFAULT_LANDMARKS.eyeL.y))
  })

  it('shows the inside of the mouth only when it opens, inside the picture', () => {
    expect(photoMouth(DEFAULT_LANDMARKS, NEUTRAL_POSE)).toEqual([])
    const shapes = photoMouth(DEFAULT_LANDMARKS, pose({ ...MOUTHS.ah }))
    expect(shapes.length).toBeGreaterThanOrEqual(1)
    for (const s of shapes) {
      if (s.t !== 'p') continue
      for (const [x, y] of s.pts) { expect(x).toBeGreaterThan(0); expect(x).toBeLessThan(1); expect(y).toBeGreaterThan(0); expect(y).toBeLessThan(1) }
    }
  })
})

describe('the drawn looks', () => {
  it('has three looks, each drawing inside its box at any pose', () => {
    expect(LOOKS.length).toBeGreaterThanOrEqual(3)
    for (const look of LOOKS) {
      for (const p of [NEUTRAL_POSE, ...WILD.slice(0, 3)]) {
        const shapes = scene(look, p)
        expect(shapes.length).toBeGreaterThan(8)
        for (const s of shapes) {
          expect(ROLES).toContain(s.fill)
          const pts = s.t === 'p' ? s.pts : [[s.cx - s.rx, s.cy - s.ry], [s.cx + s.rx, s.cy + s.ry]] as [number, number][]
          for (const [x, y] of pts) { expect(x).toBeGreaterThan(-8); expect(x).toBeLessThan(108); expect(y).toBeGreaterThan(-8); expect(y).toBeLessThan(125) }
        }
      }
    }
  })

  it('draws a different mouth for a closed and an open voice', () => {
    for (const look of LOOKS) {
      expect(scene(look, pose({ ...MOUTHS.ah })).length).toBeGreaterThan(scene(look, NEUTRAL_POSE).length - 3)
      expect(JSON.stringify(scene(look, pose({ ...MOUTHS.ah })))).not.toBe(JSON.stringify(scene(look, NEUTRAL_POSE)))
    }
  })

  it('keeps the page tokens and the exporter palette the same', () => {
    const css = readFileSync(new URL('../web/styles/avatar.css', import.meta.url), 'utf8')
    for (const look of LOOKS) {
      const block = new RegExp(`\\[data-avatar-look="${look}"\\][^{]*\\{([^}]*)\\}`).exec(css)?.[1]
      expect(block, `a token block for ${look}`).toBeTruthy()
      for (const role of ROLES) expect(block).toContain(`--avatar-${role}: ${PALETTES[look][role]};`)
    }
  })
})

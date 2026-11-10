/**
 * What makes the avatar look alive instead of a talking mask (Loom R2-45). Pure, so the player, the share page, the
 * live studio avatar, the server's exporter and the tests all compute the same pose for the same moment.
 *
 * - The mouth: the viseme track (avatar-visemes.ts) gives a target shape per 10 ms; the mouth at a moment is a
 *   weighted average of the targets around it, with the weights leaning 25 ms ahead of the moment (the lips shape for
 *   the next sound before it is heard: anticipatory coarticulation) and a longer tail on the closing side.
 * - Blinks on a randomised schedule: a gap of 2.2 to 5.8 seconds between blinks, now and then a double blink, each
 *   blink 140 ms (60 ms closing, 80 ms opening). The schedule comes from a seed, so a recording blinks the same way
 *   every time it is played or exported.
 * - Head motion and gaze follow speech emphasis: the loudness against its own surroundings nods and tilts the head, lifts
 *   the brows and pulls the eyes to the viewer; between emphasis the eyes drift to a new spot every second or two.
 * - Idle breathing: a slow rise and fall of the shoulders, 4.2 seconds a breath.
 * - Reduced motion: no head motion, no gaze drift, no blinks, no breathing; the mouth still follows the voice, which is
 *   the content, not decoration.
 */
import { decodeFrame, type Viseme } from './avatar-visemes.js'

export interface MouthShape { open: number; wide: number; round: number; teeth: number }

/** The target mouth of each viseme at full loudness: how open, how spread, how rounded, how much teeth show (0 to 1). */
export const MOUTHS: Record<Viseme, MouthShape> = {
  rest: { open: 0, wide: 0.5, round: 0, teeth: 0 },
  mbp: { open: 0, wide: 0.42, round: 0, teeth: 0 },
  ah: { open: 1, wide: 0.55, round: 0.05, teeth: 0.35 },
  eh: { open: 0.55, wide: 0.78, round: 0, teeth: 0.55 },
  ee: { open: 0.24, wide: 1, round: 0, teeth: 0.85 },
  oo: { open: 0.42, wide: 0.12, round: 1, teeth: 0 },
  ss: { open: 0.12, wide: 0.82, round: 0, teeth: 1 },
}

const LEVEL_SCALE = [0, 0.4, 0.7, 1] as const

export interface Pose extends MouthShape {
  /** Eyelids: 0 open, 1 closed. */
  blink: number
  /** Head offset in the 100 x 100 face box, and tilt in degrees. */
  headX: number
  headY: number
  tilt: number
  /** Where the eyes look, -1 to 1 on each axis. */
  gazeX: number
  gazeY: number
  /** Eyebrow lift, 0 to 1 (raised with emphasis). */
  brow: number
  /** Breathing, 0 to 1 and back. */
  breath: number
  /** Speech emphasis, 0 to 1. */
  emphasis: number
}

export const NEUTRAL_POSE: Pose = { ...MOUTHS.rest, blink: 0, headX: 0, headY: 0, tilt: 0, gazeX: 0, gazeY: 0, brow: 0, breath: 0, emphasis: 0 }

/** mulberry32: a small seeded generator, so a seed always gives the same blinks and glances. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const BLINK_GAP_MS = { min: 2200, max: 5800 } as const
export const BLINK_FIRST_MS = { min: 800, max: 2500 } as const
export const BLINK_CLOSE_MS = 60
export const BLINK_OPEN_MS = 80
export const BLINK_MS = BLINK_CLOSE_MS + BLINK_OPEN_MS
const DOUBLE_GAP_MS = { min: 200, max: 280 } as const

/**
 * Start times (ms) of the blinks across a recording. Gaps between blinks are 2.2 to 5.8 s; about one in seven is a
 * double blink (a second one 200 to 280 ms after the first), after which the next gap is counted from the second.
 */
export function blinkSchedule(seed: number, durationMs: number): number[] {
  const next = rng(seed ^ 0x9e3779b9)
  const between = (r: { min: number; max: number }): number => r.min + next() * (r.max - r.min)
  const starts: number[] = []
  let at = between(BLINK_FIRST_MS)
  while (at < durationMs && starts.length < 20_000) {
    starts.push(Math.round(at))
    if (next() < 0.14) {
      at += between(DOUBLE_GAP_MS)
      if (at < durationMs) starts.push(Math.round(at))
    }
    at += between(BLINK_GAP_MS)
  }
  return starts
}

/** The eyelids at a moment given the blink starts: 0 open to 1 closed, closing fast and opening a little slower. */
export function blinkAt(starts: readonly number[], ms: number): number {
  let lo = 0
  let hi = starts.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid]! <= ms) { found = mid; lo = mid + 1 } else hi = mid - 1
  }
  if (found < 0) return 0
  const t = ms - starts[found]!
  if (t < 0 || t >= BLINK_MS) return 0
  return t < BLINK_CLOSE_MS ? t / BLINK_CLOSE_MS : 1 - (t - BLINK_CLOSE_MS) / BLINK_OPEN_MS
}

const smooth = (x: number): number => x * x * (3 - 2 * x)

/** A stable pseudo-random pair for a numbered glance, from the seed. */
function glanceTarget(seed: number, slot: number): { x: number; y: number } {
  const r = rng(seed * 31 + slot * 7919)
  return { x: (r() * 2 - 1) * 0.55, y: (r() * 2 - 1) * 0.3 }
}

const GLANCE_MS = 2300

export interface MotionOptions {
  seed: number
  durationMs: number
  /** The viewer asked for reduced motion. */
  reduced?: boolean
}

export class AvatarMotion {
  private readonly blinks: readonly number[]
  private readonly phase: number[]
  private readonly energy: Float32Array

  /**
   * `track` is the encoded viseme text (avatar-visemes.ts encode), 10 ms a character. `blinks` is a schedule made
   * already (the live avatar keeps one for a whole session while its track is a sliding window).
   */
  constructor(private readonly track: string, private readonly opts: MotionOptions, blinks?: readonly number[]) {
    this.blinks = opts.reduced ? [] : blinks ?? blinkSchedule(opts.seed, opts.durationMs)
    const r = rng(opts.seed + 17)
    this.phase = [r() * 6.28, r() * 6.28, r() * 6.28, r() * 6.28]
    // The loudness of each frame, once, for the emphasis envelope.
    this.energy = new Float32Array(track.length)
    for (let i = 0; i < track.length; i++) {
      const f = decodeFrame(track.charCodeAt(i))
      this.energy[i] = LEVEL_SCALE[f.level] ?? 0
    }
  }

  get blinkStarts(): readonly number[] {
    return this.blinks
  }

  /** The mouth at a moment: targets of the frames around it, weighted ahead of the moment (coarticulation). */
  mouthAt(ms: number): MouthShape {
    const centre = ms / 10 + 2.5
    const first = Math.floor(centre - 7)
    const last = Math.ceil(centre + 7)
    let weight = 0
    let open = 0
    let wide = 0
    let round = 0
    let teeth = 0
    for (let i = first; i <= last; i++) {
      if (i < 0 || i >= this.track.length) {
        const w = this.kernel(i - centre)
        weight += w
        wide += w * MOUTHS.rest.wide
        continue
      }
      const f = decodeFrame(this.track.charCodeAt(i))
      const m = MOUTHS[f.viseme]
      const scale = LEVEL_SCALE[f.level] ?? 0
      const w = this.kernel(i - centre)
      weight += w
      // A viseme with an intensity of 0 (rest, mbp) opens nothing; the others open by their loudness.
      open += w * m.open * (f.viseme === 'rest' || f.viseme === 'mbp' ? 0 : scale)
      wide += w * m.wide
      round += w * m.round * (scale || 0.6)
      teeth += w * m.teeth * (scale ? 1 : 0)
    }
    if (weight === 0) return { ...MOUTHS.rest }
    return { open: open / weight, wide: wide / weight, round: round / weight, teeth: teeth / weight }
  }

  /** Weight of a frame d frames from the moment: a bell, wider on the side the mouth is moving toward. */
  private kernel(d: number): number {
    const s = d < 0 ? 3.2 : 2.2
    return Math.exp(-(d * d) / (2 * s * s))
  }

  /** Loudness against its own surroundings, 0 to 1: the half second around a moment against the three seconds. */
  emphasisAt(ms: number): number {
    const c = Math.round(ms / 10)
    const mean = (from: number, to: number): number => {
      let s = 0
      let n = 0
      for (let i = Math.max(0, from); i < Math.min(this.energy.length, to); i++) { s += this.energy[i]!; n++ }
      return n > 0 ? s / n : 0
    }
    const near = mean(c - 25, c + 25)
    const around = mean(c - 150, c + 150)
    return Math.max(0, Math.min(1, (near - around * 0.9) * 2.2))
  }

  /** The pose at `ms` on the track; the idle motion (blinks, head, gaze, breathing) runs on `idleMs`, which is `ms` unless a live avatar slides its track. */
  poseAt(ms: number, idleMs = ms): Pose {
    const mouth = this.mouthAt(ms)
    if (this.opts.reduced) return { ...NEUTRAL_POSE, ...mouth }
    const t = idleMs / 1000
    const emphasis = this.emphasisAt(ms)
    const speaking = this.mouthEnergy(ms) > 0.05
    const slot = Math.floor(idleMs / GLANCE_MS)
    const into = (idleMs - slot * GLANCE_MS) / 220
    const from = glanceTarget(this.opts.seed, slot - 1)
    const to = glanceTarget(this.opts.seed, slot)
    const k = smooth(Math.max(0, Math.min(1, into)))
    // Emphasis pulls the eyes to the viewer.
    const pull = 1 - emphasis * 0.8
    const sway = speaking ? 1 : 0.55
    return {
      ...mouth,
      blink: blinkAt(this.blinks, idleMs),
      headX: (Math.sin(t * 0.71 + this.phase[0]!) * 0.9 + Math.sin(t * 1.13 + this.phase[1]!) * 0.4) * sway,
      headY: Math.sin(t * 0.53 + this.phase[2]!) * 0.7 * sway + emphasis * 1.6,
      tilt: (Math.sin(t * 0.43 + this.phase[3]!) * 1.6 + Math.sin(t * 0.97 + this.phase[0]!) * 0.6) * sway + emphasis * 1.4,
      gazeX: (from.x + (to.x - from.x) * k) * pull,
      gazeY: (from.y + (to.y - from.y) * k) * pull - emphasis * 0.1,
      brow: emphasis,
      breath: 0.5 - 0.5 * Math.cos((t / 4.2) * Math.PI * 2),
      emphasis,
    }
  }

  private mouthEnergy(ms: number): number {
    const i = Math.max(0, Math.min(this.energy.length - 1, Math.round(ms / 10)))
    return this.energy[i] ?? 0
  }
}

/**
 * The avatar of a live microphone (the studio, R1-05): each 10 ms frame the estimator hears is appended to a sliding
 * window of three seconds, and the pose is that of the newest frame less 30 ms (a little look-ahead for coarticulation
 * costs 30 ms of delay). Blinks, head, gaze and breathing run on the session clock.
 */
export class LiveMotion {
  private track = ''
  private readonly blinks: number[]

  constructor(private readonly seed: number, private readonly reduced = false) {
    this.blinks = blinkSchedule(seed, 4 * 3600_000)
  }

  push(code: string): void {
    this.track = (this.track + code).slice(-320)
  }

  poseAt(sessionMs: number): Pose {
    const rel = Math.max(0, (this.track.length - 4) * 10)
    return new AvatarMotion(this.track, { seed: this.seed, durationMs: 4 * 3600_000, reduced: this.reduced }, this.blinks).poseAt(rel, sessionMs)
  }
}

/** A recording's seed: the same recording always blinks the same way. */
export function seedOf(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return h >>> 0
}

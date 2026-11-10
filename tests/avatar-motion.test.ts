/** The avatar's life (web/src/avatar-motion.ts): blink schedule bounds, coarticulation, head and gaze, breathing, reduced motion. */
import { describe, expect, it } from 'vitest'
import { encode, type VisemeFrame } from '../web/src/avatar-visemes.js'
import { AvatarMotion, blinkAt, blinkSchedule, BLINK_FIRST_MS, BLINK_GAP_MS, BLINK_MS, MOUTHS, rng, seedOf } from '../web/src/avatar-motion.js'

const run = (viseme: VisemeFrame['viseme'], level: number, frames: number): VisemeFrame[] => Array.from({ length: frames }, () => ({ viseme, level }))

describe('blink scheduling', () => {
  it('keeps every gap inside the bounds, for many seeds', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const starts = blinkSchedule(seed, 10 * 60_000)
      expect(starts.length).toBeGreaterThan(100)
      expect(starts[0]!).toBeGreaterThanOrEqual(BLINK_FIRST_MS.min - 1)
      expect(starts[0]!).toBeLessThanOrEqual(BLINK_FIRST_MS.max + 1)
      let doubles = 0
      for (let i = 1; i < starts.length; i++) {
        const gap = starts[i]! - starts[i - 1]!
        if (gap < BLINK_GAP_MS.min - 2) {
          // A double blink: a second one right after the first, never a third in a row.
          expect(gap).toBeGreaterThanOrEqual(199)
          expect(gap).toBeLessThanOrEqual(281)
          doubles++
          if (i + 1 < starts.length) expect(starts[i + 1]! - starts[i]!).toBeGreaterThanOrEqual(BLINK_GAP_MS.min - 2)
        } else {
          expect(gap).toBeLessThanOrEqual(BLINK_GAP_MS.max + 281 + 2)
        }
      }
      expect(doubles).toBeLessThan(starts.length / 4)
    }
  })

  it('is the same for the same seed, different for another, and ends with the recording', () => {
    expect(blinkSchedule(7, 60_000)).toEqual(blinkSchedule(7, 60_000))
    expect(blinkSchedule(7, 60_000)).not.toEqual(blinkSchedule(8, 60_000))
    expect(blinkSchedule(7, 9_000).every((s) => s < 9_000)).toBe(true)
    expect(blinkSchedule(7, 500)).toEqual([])
  })

  it('blinks about fifteen times a minute and a blink closes then opens within 140 ms', () => {
    const perMinute = blinkSchedule(3, 600_000).length / 10
    expect(perMinute).toBeGreaterThan(10)
    expect(perMinute).toBeLessThan(26)
    const starts = [1000]
    expect(blinkAt(starts, 999)).toBe(0)
    expect(blinkAt(starts, 1030)).toBeCloseTo(0.5, 1)
    expect(blinkAt(starts, 1060)).toBe(1)
    expect(blinkAt(starts, 1100)).toBeCloseTo(0.5, 1)
    expect(blinkAt(starts, 1000 + BLINK_MS)).toBe(0)
    expect(blinkAt([], 5)).toBe(0)
  })

  it('has a seed per recording', () => {
    expect(seedOf('shop')).toBe(seedOf('shop'))
    expect(seedOf('shop')).not.toBe(seedOf('tour'))
    const r = rng(1)
    const a = [r(), r(), r()]
    expect(a.every((v) => v >= 0 && v < 1)).toBe(true)
    expect(rng(1)()).toBe(a[0])
  })
})

describe('the pose', () => {
  const track = encode([...run('rest', 0, 100), ...run('ah', 3, 200), ...run('oo', 3, 100), ...run('rest', 0, 100)])
  const motion = new AvatarMotion(track, { seed: 5, durationMs: 5000 })

  it('keeps the mouth closed in silence and opens it on voice', () => {
    expect(motion.mouthAt(300).open).toBeLessThan(0.02)
    expect(motion.mouthAt(1800).open).toBeGreaterThan(0.85)
    expect(motion.mouthAt(4600).open).toBeLessThan(0.02)
  })

  it('rounds the lips for oo and spreads them for ee', () => {
    expect(motion.mouthAt(3500).round).toBeGreaterThan(0.8)
    const ee = new AvatarMotion(encode(run('ee', 3, 100)), { seed: 1, durationMs: 1000 })
    expect(ee.mouthAt(500).wide).toBeGreaterThan(0.9)
    expect(ee.mouthAt(500).teeth).toBeGreaterThan(0.7)
  })

  it('anticipates the next sound: the mouth is already opening before the voice starts', () => {
    const before = motion.mouthAt(1000 - 20).open
    const after = motion.mouthAt(1000 + 20).open
    expect(before).toBeGreaterThan(0.05)
    expect(before).toBeLessThan(after)
    expect(motion.mouthAt(1000 - 120).open).toBeLessThan(before)
  })

  it('moves smoothly: no jump bigger than a quarter between frames', () => {
    let last = motion.mouthAt(0).open
    for (let ms = 10; ms < 4000; ms += 10) {
      const now = motion.mouthAt(ms).open
      expect(Math.abs(now - last)).toBeLessThan(0.25)
      last = now
    }
  })

  it('nods and lifts the brows on emphasis, and relaxes after', () => {
    const t = encode([...run('ah', 1, 300), ...run('ah', 3, 60), ...run('ah', 1, 300)])
    const m = new AvatarMotion(t, { seed: 2, durationMs: 7000 })
    expect(m.emphasisAt(3300)).toBeGreaterThan(0.3)
    expect(m.emphasisAt(1000)).toBeLessThan(0.1)
    expect(m.poseAt(3300).brow).toBeGreaterThan(m.poseAt(1000).brow)
  })

  it('keeps head, gaze and breathing small and inside their ranges', () => {
    for (let ms = 0; ms < 5000; ms += 37) {
      const p = motion.poseAt(ms)
      expect(Math.abs(p.headX)).toBeLessThan(3)
      expect(Math.abs(p.headY)).toBeLessThan(4)
      expect(Math.abs(p.tilt)).toBeLessThan(6)
      expect(Math.abs(p.gazeX)).toBeLessThanOrEqual(0.56)
      expect(Math.abs(p.gazeY)).toBeLessThanOrEqual(0.4)
      expect(p.breath).toBeGreaterThanOrEqual(0)
      expect(p.breath).toBeLessThanOrEqual(1)
    }
    expect(motion.poseAt(0).breath).toBeCloseTo(0, 5)
    expect(motion.poseAt(2100).breath).toBeCloseTo(1, 2)
  })

  it('is a pure function of the moment', () => {
    expect(motion.poseAt(1234)).toEqual(motion.poseAt(1234))
    const again = new AvatarMotion(track, { seed: 5, durationMs: 5000 })
    expect(again.poseAt(2222)).toEqual(motion.poseAt(2222))
  })

  it('gives the mouth of every viseme', () => {
    expect(Object.keys(MOUTHS).sort()).toEqual(['ah', 'ee', 'eh', 'mbp', 'oo', 'rest', 'ss'])
  })
})

describe('reduced motion', () => {
  it('keeps the mouth and stops the head, the eyes, the blinks and the breathing', () => {
    const track = encode(run('ah', 3, 300))
    const m = new AvatarMotion(track, { seed: 9, durationMs: 4000, reduced: true })
    expect(m.blinkStarts).toEqual([])
    for (let ms = 0; ms < 3000; ms += 100) {
      const p = m.poseAt(ms)
      expect([p.blink, p.headX, p.headY, p.tilt, p.gazeX, p.gazeY, p.breath, p.brow]).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
    }
    expect(m.poseAt(1500).open).toBeGreaterThan(0.8)
  })
})

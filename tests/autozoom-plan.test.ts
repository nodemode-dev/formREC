/** Automatic zoom's maths: merging, scale limits, the view staying on the picture, easing and the minimum hold. */
import { describe, expect, it } from 'vitest'
import { MAX_SCALE, centreFor, holds, limits, plan, pointBox, scaleFor, viewOf, type Box, type Target } from '../src/features/autozoom/plan.js'
import { parseClicks } from '../src/features/autozoom/clicks.js'
import { targetsFromChapters, targetsFromClicks } from '../src/features/autozoom/sources.js'
import type { Recording } from '../src/model/recording.js'

const o = limits({ durationMs: 60_000 })
const at = (tMs: number, cx: number, cy: number, w = 0.1, h = 0.06, kind = 'click'): Target => ({ tMs, box: { x: cx - w / 2, y: cy - h / 2, w, h }, kind, source: 'walkthrough', label: kind })

describe('scale', () => {
  it('makes the box fill the set share of the frame', () => {
    const box: Box = { x: 0.4, y: 0.4, w: 0.25, h: 0.1 }
    expect(scaleFor(box, o)).toBeCloseTo(0.5 / 0.25, 3)
  })
  it('never goes above 2.5 however small the target is, and ignores a higher request', () => {
    expect(scaleFor({ x: 0.5, y: 0.5, w: 0.001, h: 0.001 }, o)).toBe(MAX_SCALE)
    expect(limits({ durationMs: 1, maxScale: 6 }).maxScale).toBe(MAX_SCALE)
    expect(plan([at(2000, 0.5, 0.5, 0.01, 0.01)], { durationMs: 60_000, maxScale: 6 })[0]!.scale).toBe(MAX_SCALE)
  })
  it('suggests nothing for a target that already fills most of the frame', () => {
    expect(scaleFor({ x: 0.05, y: 0.05, w: 0.9, h: 0.9 }, o)).toBe(0)
    expect(plan([at(2000, 0.5, 0.5, 0.9, 0.9)], { durationMs: 60_000 })).toEqual([])
  })
})

describe('the view stays on the picture and holds the box', () => {
  it('moves the centre in from every edge and corner, and the whole box is still in view', () => {
    for (const [cx, cy] of [[0.02, 0.02], [0.98, 0.5], [0.5, 0.97], [0.99, 0.99], [0.5, 0.5], [0.1, 0.9]] as const) {
      const [s] = plan([at(3000, cx, cy, 0.06, 0.04)], { durationMs: 60_000 })
      expect(s).toBeDefined()
      const half = 1 / (2 * s!.scale)
      expect(s!.x - half).toBeGreaterThanOrEqual(-1e-9)
      expect(s!.x + half).toBeLessThanOrEqual(1 + 1e-9)
      expect(s!.y - half).toBeGreaterThanOrEqual(-1e-9)
      expect(s!.y + half).toBeLessThanOrEqual(1 + 1e-9)
      expect(holds(s!.box, { x: s!.x, y: s!.y }, s!.scale)).toBe(true)
      const full = viewOf(s!, (s!.startMs + s!.endMs) / 2)
      expect(full.x).toBeGreaterThanOrEqual(-1e-9)
      expect(full.x + full.w).toBeLessThanOrEqual(1 + 1e-9)
    }
  })
  it('centres on the box when there is room', () => {
    expect(centreFor({ x: 0.4, y: 0.3, w: 0.2, h: 0.1 }, 2)).toEqual({ x: 0.5, y: 0.35 })
  })
})

describe('merging', () => {
  it('joins actions close in time and place into one zoom that holds all of them', () => {
    const list = plan([at(3000, 0.45, 0.5), at(4200, 0.55, 0.52), at(5000, 0.5, 0.5)], { durationMs: 60_000 })
    expect(list).toHaveLength(1)
    expect(list[0]!.targets).toBe(3)
    expect(holds(list[0]!.box, { x: list[0]!.x, y: list[0]!.y }, list[0]!.scale)).toBe(true)
  })
  it('keeps actions far apart in time, or in place, as separate zooms', () => {
    expect(plan([at(3000, 0.5, 0.5), at(9000, 0.5, 0.5)], { durationMs: 60_000 })).toHaveLength(2)
    const apart = plan([at(3000, 0.15, 0.2), at(7000, 0.85, 0.8)], { durationMs: 60_000 })
    expect(apart.length).toBe(2)
    expect(apart[1]!.startMs).toBeGreaterThanOrEqual(apart[0]!.endMs)
  })
  it('gives no second zoom to an action that comes while the first is still holding elsewhere', () => {
    expect(plan([at(3000, 0.15, 0.2), at(4000, 0.85, 0.8)], { durationMs: 60_000 })).toHaveLength(1)
  })
  it('does not merge when the merged box would be too big to be worth a zoom', () => {
    const wide = plan([at(3000, 0.3, 0.5, 0.3, 0.1), at(3800, 0.6, 0.5, 0.3, 0.1)], { durationMs: 60_000, mergeReach: 0.5 })
    expect(wide.every((s) => s.targets === 1)).toBe(true)
  })
  it('never lets two zooms overlap in time', () => {
    const list = plan(Array.from({ length: 12 }, (_, i) => at(2000 + i * 3100, 0.2 + (i % 3) * 0.3, 0.5)), { durationMs: 120_000 })
    for (let i = 1; i < list.length; i++) expect(list[i]!.startMs).toBeGreaterThanOrEqual(list[i - 1]!.endMs)
  })
})

describe('timing: ease and hold', () => {
  const [s] = plan([at(5000, 0.5, 0.5)], { durationMs: 60_000, easeMs: 500, minHoldMs: 1500 })!
  it('is full scale when the action happens and eases in before it', () => {
    expect(s!.startMs).toBe(4500)
    expect(viewOf(s!, 4500).w).toBeCloseTo(1, 6)
    expect(viewOf(s!, 4750).w).toBeLessThan(1)
    expect(viewOf(s!, 4750).w).toBeGreaterThan(1 / s!.scale)
    expect(viewOf(s!, 5000).w).toBeCloseTo(1 / s!.scale, 6)
  })
  it('eases with a smoothstep: slow at the ends, fastest in the middle', () => {
    const zoomAt = (ms: number): number => 1 / viewOf(s!, ms).w
    const early = zoomAt(4600) - zoomAt(4500)
    const middle = zoomAt(4800) - zoomAt(4700)
    expect(middle).toBeGreaterThan(early * 2.5)
  })
  it('holds for at least the minimum, then eases out and returns to the whole picture', () => {
    expect(s!.endMs - 500 - 5000).toBeGreaterThanOrEqual(1500)
    expect(viewOf(s!, 6400).w).toBeCloseTo(1 / s!.scale, 6)
    expect(viewOf(s!, 6900).w).toBeGreaterThan(1 / s!.scale)
    expect(viewOf(s!, s!.endMs - 1).w).toBeGreaterThan(0.99)
  })
  it('never holds less than a second, whatever is asked', () => {
    expect(limits({ durationMs: 1, minHoldMs: 10 }).minHoldMs).toBe(1000)
  })
  it('drops a zoom at the very end of the recording that has no room to hold', () => {
    expect(plan([at(59_900, 0.5, 0.5)], { durationMs: 60_000 })).toEqual([])
  })
  it('gives the same id for the same suggestion, so applying twice replaces', () => {
    expect(plan([at(5000, 0.5, 0.5)], { durationMs: 60_000 })[0]!.id).toBe(plan([at(5000, 0.5, 0.5)], { durationMs: 60_000 })[0]!.id)
  })
})

describe('targets', () => {
  const rec = (chapters: Recording['chapters']): Recording => ({
    formrec: 1, id: 'r', title: 't', summary: '', source: 'agent', createdAt: '', mode: 'walkthrough', tracks: [], pauses: [], durationMs: 20_000, viewport: { width: 1000, height: 500 }, chapters,
  })
  const ch = (stepId: string, action: string | undefined, box?: { x: number; y: number; width: number; height: number }): Recording['chapters'][number] =>
    ({ stepId, title: stepId, say: '', startMs: 0, endMs: 1000, code: [], action, actionMs: 1000, box })
  it('takes clicks and typing with a box, in the viewport, and leaves out hovers, scrolls and steps without a box', () => {
    const t = targetsFromChapters(rec([
      ch('a', 'click', { x: 100, y: 50, width: 200, height: 100 }),
      ch('b', 'hover', { x: 100, y: 50, width: 200, height: 100 }),
      ch('c', 'fill', { x: 500, y: 250, width: 100, height: 50 }),
      ch('d', 'goto'),
      ch('e', 'press', undefined),
      ch('f', 'select', { x: 0, y: 0, width: 1000, height: 500 }),
    ]))
    expect(t.map((x) => x.kind)).toEqual(['click', 'fill', 'select'])
    expect(t[0]!.box.x).toBeCloseTo(0.1, 9)
    expect(t[0]!.box.y).toBeCloseTo(0.1, 9)
    expect(t[0]!.box.w).toBeCloseTo(0.2, 9)
    expect(t[0]!.box.h).toBeCloseTo(0.2, 9)
  })
  it('turns click positions in surface pixels into boxes of the point scale and drops clicks off the surface', () => {
    const { clicks, dropped } = parseClicks([
      { t: 1000, x: 640, y: 360, w: 1280, h: 720 },
      { t: 500, x: 2000, y: 10, w: 1280, h: 720 },
      { t: 'x' },
    ])
    expect(dropped).toBe(2)
    const t = targetsFromClicks(clicks, o)
    expect(t).toHaveLength(1)
    const pb = pointBox(0.5, 0.5, o)
    expect(t[0]!.box).toEqual(pb)
    expect(pb.x + pb.w / 2).toBeCloseTo(0.5, 6)
    expect(scaleFor(pb, o)).toBeCloseTo(o.pointScale, 3)
  })
})

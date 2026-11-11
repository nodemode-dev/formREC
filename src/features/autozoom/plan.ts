/**
 * Automatic zoom, the maths: targets (where the action is, as boxes on the picture, 0..1) become zoom suggestions.
 * Pure functions, no files. Targets close in time and place are merged into one zoom; the scale is the one that makes
 * the merged box fill `fill` of the frame, kept between minScale and maxScale (never above 2.5x); the centre is
 * clamped so the view never leaves the picture and still holds the whole box; a zoom eases in so it is full when the
 * first action happens, holds for at least minHoldMs after the last, and eases out (the annotate track's zoom item,
 * eased and drawn by the same code in the player and in exports).
 */
import { viewAt, type Item as MathItem } from '../../../shared/annotate-math.js'

/** The hard ceiling: a zoom is never deeper than this, whatever the options say. */
export const MAX_SCALE = 2.5

export interface Box { x: number; y: number; w: number; h: number }

export interface Target {
  /** When the action happens, ms on the recording's timeline. */
  tMs: number
  /** The target on the picture, 0..1 from the left and the top. */
  box: Box
  kind: string
  source: 'walkthrough' | 'clicks'
  label?: string
  stepId?: string
}

export interface PlanOptions {
  /** The share of the frame (width and height) the merged box should fill once zoomed. */
  fill: number
  minScale: number
  maxScale: number
  /** Ease in before the first action and out after the hold. */
  easeMs: number
  /** How long the zoom stays at full scale after the last action. */
  minHoldMs: number
  /** Targets less than this far apart in time may be one zoom. */
  mergeGapMs: number
  /** ... and their centres less than this far apart (a share of the frame). */
  mergeReach: number
  /** The scale a single click point gets: its box is fill / pointScale of the frame. */
  pointScale: number
  durationMs: number
}

export const DEFAULTS: Omit<PlanOptions, 'durationMs'> = {
  fill: 0.5, minScale: 1.3, maxScale: MAX_SCALE, easeMs: 600, minHoldMs: 1200, mergeGapMs: 2500, mergeReach: 0.3, pointScale: 2,
}

export interface Suggestion {
  id: string
  startMs: number
  endMs: number
  x: number
  y: number
  scale: number
  easeMs: number
  /** The merged box the zoom is about, for the preview. */
  box: Box
  targets: number
  /** The walkthrough steps the zoom is about (empty for clicks). */
  steps: string[]
  source: Target['source']
  label: string
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
const round = (v: number, d = 4): number => Math.round(v * 10 ** d) / 10 ** d

/** The options with their limits enforced: scale never above 2.5, a hold never shorter than one second. */
export function limits(input: Partial<PlanOptions> & { durationMs: number }): PlanOptions {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as PlanOptions
  const maxScale = clamp(o.maxScale, 1.1, MAX_SCALE)
  return {
    ...o,
    maxScale,
    minScale: clamp(o.minScale, 1.05, maxScale),
    fill: clamp(o.fill, 0.15, 0.9),
    easeMs: clamp(Math.round(o.easeMs), 100, 3000),
    minHoldMs: clamp(Math.round(o.minHoldMs), 1000, 30_000),
    mergeGapMs: clamp(o.mergeGapMs, 0, 30_000),
    mergeReach: clamp(o.mergeReach, 0.02, 1),
    pointScale: clamp(o.pointScale, 1.1, maxScale),
  }
}

/** The box a click point stands for: the size that gives it pointScale. */
export function pointBox(x: number, y: number, o: Pick<PlanOptions, 'fill' | 'pointScale'>): Box {
  const side = o.fill / o.pointScale
  return clampBox({ x: x - side / 2, y: y - side / 2, w: side, h: side })
}

/** A box cut to the picture. */
export function clampBox(b: Box): Box {
  const x = clamp(b.x, 0, 1)
  const y = clamp(b.y, 0, 1)
  return { x, y, w: clamp(b.x + b.w, 0, 1) - x, h: clamp(b.y + b.h, 0, 1) - y }
}

export function union(a: Box, b: Box): Box {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y }
}

/** The scale that makes the box fill `fill` of the frame (width or height, whichever is larger), within the limits; 0 when no zoom is worth it. */
export function scaleFor(box: Box, o: Pick<PlanOptions, 'fill' | 'minScale' | 'maxScale'>): number {
  const largest = Math.max(box.w, box.h, 1e-6)
  const wanted = Math.min(o.fill / largest, o.maxScale)
  return wanted < o.minScale ? 0 : round(wanted, 3)
}

/** The centre of a zoom of this scale on this box: the box's middle, moved so the view stays on the picture. */
export function centreFor(box: Box, scale: number): { x: number; y: number } {
  const half = 1 / (2 * scale)
  return { x: round(clamp(box.x + box.w / 2, half, 1 - half)), y: round(clamp(box.y + box.h / 2, half, 1 - half)) }
}

/** Whether a zoom (centre, scale) at full shows the whole box. */
export function holds(box: Box, c: { x: number; y: number }, scale: number): boolean {
  const half = 1 / (2 * scale)
  const eps = 1e-6
  return box.x >= c.x - half - eps && box.x + box.w <= c.x + half + eps && box.y >= c.y - half - eps && box.y + box.h <= c.y + half + eps
}

interface Group { items: Target[]; box: Box }

function group(targets: readonly Target[], o: PlanOptions): Group[] {
  const sorted = targets.map((t) => ({ ...t, box: clampBox(t.box) })).sort((a, b) => a.tMs - b.tMs)
  const out: Group[] = []
  for (const t of sorted) {
    const g = out[out.length - 1]
    const last = g?.items[g.items.length - 1]
    if (g && last && t.tMs - last.tMs <= o.mergeGapMs) {
      const merged = union(g.box, t.box)
      const near = Math.hypot((merged.x + merged.w / 2) - (g.box.x + g.box.w / 2), (merged.y + merged.h / 2) - (g.box.y + g.box.h / 2)) <= o.mergeReach
        && Math.hypot((t.box.x + t.box.w / 2) - (g.box.x + g.box.w / 2), (t.box.y + t.box.h / 2) - (g.box.y + g.box.h / 2)) <= o.mergeReach
      if (near && scaleFor(merged, o) > 0) { g.items.push(t); g.box = merged; continue }
    }
    out.push({ items: [t], box: t.box })
  }
  return out
}

const nameOf = (g: Group): string => {
  const labels = g.items.map((t) => t.label).filter((l): l is string => Boolean(l))
  const first = labels[0] ?? g.items[0]!.kind
  return g.items.length > 1 ? `${first} and ${g.items.length - 1} more` : first
}

/** A stable id: the same suggestion made twice has the same id, so applying it twice replaces rather than doubles. */
export function suggestionId(startMs: number, x: number, y: number): string {
  return `zoom-auto-${Math.round(startMs)}-${Math.round(x * 100)}-${Math.round(y * 100)}`
}

/** Targets to suggestions, in time order, none overlapping the one before, each with its hold and eases. */
export function plan(targets: readonly Target[], input: Partial<PlanOptions> & { durationMs: number }): Suggestion[] {
  const o = limits(input)
  const out: Suggestion[] = []
  for (const g of group(targets, o)) {
    const scale = scaleFor(g.box, o)
    if (scale === 0) continue
    const first = g.items[0]!.tMs
    const last = g.items[g.items.length - 1]!.tMs
    const c = centreFor(g.box, scale)
    const prev = out[out.length - 1]
    let startMs = Math.max(0, first - o.easeMs)
    if (prev && startMs < prev.endMs) startMs = prev.endMs
    const endMs = Math.min(o.durationMs, last + o.minHoldMs + o.easeMs)
    // The hold is the time at full scale from the first action (or the start, if pushed later) to where the ease out begins.
    const hold = endMs - o.easeMs - Math.max(first, startMs + o.easeMs)
    if (hold < o.minHoldMs || last > o.durationMs) continue
    out.push({
      id: suggestionId(startMs, c.x, c.y), startMs: Math.round(startMs), endMs: Math.round(endMs), x: c.x, y: c.y, scale, easeMs: o.easeMs,
      box: { x: round(g.box.x), y: round(g.box.y), w: round(g.box.w), h: round(g.box.h) }, targets: g.items.length, steps: g.items.flatMap((t) => (t.stepId ? [t.stepId] : [])), source: g.items[0]!.source, label: nameOf(g),
    })
  }
  return out
}

/** The annotate zoom item a suggestion stands for. */
export function toItem(s: Suggestion): MathItem {
  return { kind: 'zoom', id: s.id, startMs: s.startMs, endMs: s.endMs, fadeMs: 0, x: s.x, y: s.y, scale: s.scale, easeMs: s.easeMs }
}

/** The view a suggestion gives at ms (the same easing the player and the exporter use). */
export function viewOf(s: Suggestion, ms: number): { x: number; y: number; w: number; h: number } {
  return viewAt([toItem(s)], ms)
}

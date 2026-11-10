/**
 * The annotate track's time and space math, shared by the player layer, the studio's drawing canvas, the editor and
 * the export renderer (src/features/annotate/render.ts imports this file, so what plays is what exports). No DOM here.
 *
 * Coordinates are normalised to the screen picture (0..1); times are ms on the recording's timeline.
 */

export type Color = string
export type Point = [number, number, number]
interface Base { id: string; startMs: number; endMs: number; fadeMs?: number; kind?: string }
export interface Stroke extends Base { kind: 'stroke'; tool: 'pen' | 'highlighter'; color: Color; width: number; points: Point[] }
export interface Box extends Base { kind: 'box'; x: number; y: number; w: number; h: number; color: Color; width?: number; fill?: boolean }
export interface Arrow extends Base { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color: Color; width?: number }
export interface Text extends Base { kind: 'text'; x: number; y: number; text: string; color: Color; size?: number; plate?: boolean }
export interface Highlight extends Base { kind: 'highlight'; x: number; y: number; w: number; h: number; color?: Color }
export interface Click extends Base { kind: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; source?: string; color?: Color }
export interface Confetti extends Base { kind: 'confetti'; x?: number; y?: number; seed?: number }
export interface Blur extends Base { kind: 'blur'; x: number; y: number; w: number; h: number; strength?: number }
export interface Zoom extends Base { kind: 'zoom'; x: number; y: number; scale: number; easeMs?: number }
export type Item = Stroke | Box | Arrow | Text | Highlight | Click | Confetti | Blur | Zoom
export interface Track { formrec: 1; kind: 'annotate'; items: Item[]; updatedAt?: string }

/** The part of the picture in view: x, y, w, h on the picture (the whole picture is 0, 0, 1, 1). */
export interface View { x: number; y: number; w: number; h: number }
export const FULL: View = { x: 0, y: 0, w: 1, h: 1 }

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
/** Smooth start and stop (cubic smoothstep). */
export const ease = (t: number): number => { const k = clamp(t, 0, 1); return k * k * (3 - 2 * k) }

/** Shown at ms: from startMs (inclusive) to endMs (exclusive). */
export function visible(item: Base, ms: number): boolean {
  return ms >= item.startMs && ms < item.endMs
}

/**
 * Opacity at ms: 1 while shown, falling to 0 over the item's fadeMs before its end; 0 when not shown. A text callout
 * also rises from 0 over its fadeMs after its start (the export's drawtext follows the same two lines).
 */
export function alpha(item: Base, ms: number): number {
  if (!visible(item, ms)) return 0
  const fade = item.fadeMs ?? 0
  if (fade <= 0) return 1
  const out = clamp((item.endMs - ms) / fade, 0, 1)
  return item.kind === 'text' ? Math.min(out, clamp((ms - item.startMs) / fade, 0, 1)) : out
}

/** The items drawn at ms, zooms excluded (a zoom moves the view, it is not drawn). */
export function drawnAt(items: readonly Item[], ms: number): Item[] {
  return items.filter((i) => i.kind !== 'zoom' && visible(i, ms))
}

/** How many of a stroke's points are drawn at ms: a stroke draws itself as it was drawn. */
export function strokeCount(stroke: Stroke, ms: number): number {
  const t = ms - stroke.startMs
  let n = 0
  for (const p of stroke.points) {
    if (p[2] <= t) n++
    else break
  }
  return Math.max(n, t >= 0 ? 1 : 0)
}

/**
 * The view at ms. The active zoom with the latest start wins; it eases in over easeMs after its start and out over
 * easeMs before its end, and its centre is clamped so the view never leaves the picture.
 */
export function viewAt(items: readonly Item[], ms: number): View {
  let zoom: Zoom | undefined
  for (const i of items) if (i.kind === 'zoom' && visible(i, ms) && (!zoom || i.startMs >= zoom.startMs)) zoom = i
  if (!zoom) return FULL
  const easeMs = zoom.easeMs ?? 600
  const span = zoom.endMs - zoom.startMs
  const e = easeMs <= 0 ? 1 : Math.min(easeMs, span / 2)
  const k = e <= 0 ? 1 : ease(Math.min((ms - zoom.startMs) / e, (zoom.endMs - ms) / e))
  const scale = 1 + (zoom.scale - 1) * k
  const w = 1 / scale
  const cx = clamp(0.5 + (zoom.x - 0.5) * k, w / 2, 1 - w / 2)
  const cy = clamp(0.5 + (zoom.y - 0.5) * k, w / 2, 1 - w / 2)
  return { x: cx - w / 2, y: cy - w / 2, w, h: w }
}

/** A point on the picture to where it shows inside the view (both normalised; outside the view is outside 0..1). */
export function project(view: View, x: number, y: number): [number, number] {
  return [(x - view.x) / view.w, (y - view.y) / view.h]
}

/** The inverse of project: a point on the shown view back to the picture. */
export function unproject(view: View, x: number, y: number): [number, number] {
  return [view.x + x * view.w, view.y + y * view.h]
}

/** Where a picture of vw x vh sits inside a box of bw x bh when fitted (object-fit: contain), in box pixels. */
export function contentRect(bw: number, bh: number, vw: number, vh: number): { x: number; y: number; w: number; h: number } {
  if (!(vw > 0 && vh > 0 && bw > 0 && bh > 0)) return { x: 0, y: 0, w: bw, h: bh }
  const s = Math.min(bw / vw, bh / vh)
  const w = vw * s
  const h = vh * s
  return { x: (bw - w) / 2, y: (bh - h) / 2, w, h }
}

/** A click ripple at ms: its radius (fraction of the picture's height) and opacity. */
export function ripple(click: Click, ms: number): { r: number; a: number } {
  const span = Math.max(1, click.endMs - click.startMs)
  const t = clamp((ms - click.startMs) / span, 0, 1)
  return { r: 0.012 + 0.05 * ease(t), a: visible(click, ms) ? 1 - t : 0 }
}

/** A small deterministic random sequence (mulberry32), so a confetti burst looks the same every time it plays. */
export function random(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const CONFETTI_COLORS = ['#ff5a36', '#ffd400', '#3ecf8e', '#4aa8ff', '#c06bff', '#ff7ab8']
export const CONFETTI_PIECES = 90

/** The confetti pieces at ms: position on the picture, rotation, colour index, opacity. Thrown up, then falling. */
export function confetti(burst: Confetti, ms: number): { x: number; y: number; rot: number; color: number; a: number }[] {
  if (!visible(burst, ms)) return []
  const rnd = random(burst.seed ?? 1)
  const t = (ms - burst.startMs) / 1000
  const span = (burst.endMs - burst.startMs) / 1000
  const out: { x: number; y: number; rot: number; color: number; a: number }[] = []
  for (let i = 0; i < CONFETTI_PIECES; i++) {
    const angle = -Math.PI / 2 + (rnd() - 0.5) * Math.PI * 0.9
    const speed = 0.35 + rnd() * 0.55
    const spin = (rnd() - 0.5) * 12
    const color = Math.floor(rnd() * CONFETTI_COLORS.length)
    const drag = 1.6
    const travel = (1 - Math.exp(-drag * t)) / drag
    out.push({
      x: (burst.x ?? 0.5) + Math.cos(angle) * speed * travel,
      y: (burst.y ?? 0.35) + Math.sin(angle) * speed * travel + 0.18 * t * t,
      rot: spin * t,
      color,
      a: clamp((span - t) / 0.6, 0, 1),
    })
  }
  return out
}

/**
 * Zoom keyframes from clicks: clicks close in time (gapMs) and place are one zoom, centred on their middle, starting
 * leadMs before the first and holding holdMs after the last. Clicks already inside a zoom are left alone.
 */
export function autoZoom(items: readonly Item[], opts: { scale?: number; gapMs?: number; leadMs?: number; holdMs?: number; reach?: number } = {}): Zoom[] {
  const scale = opts.scale ?? 2
  const gap = opts.gapMs ?? 2500
  const lead = opts.leadMs ?? 500
  const hold = opts.holdMs ?? 1500
  const reach = opts.reach ?? 0.25
  const zooms = items.filter((i): i is Zoom => i.kind === 'zoom')
  const clicks = items.filter((i): i is Click => i.kind === 'click' && !zooms.some((z) => visible(z, i.startMs))).sort((a, b) => a.startMs - b.startMs)
  const groups: Click[][] = []
  for (const c of clicks) {
    const g = groups[groups.length - 1]
    const last = g?.[g.length - 1]
    if (g && last && c.startMs - last.startMs <= gap && Math.hypot(c.x - g[0]!.x, c.y - g[0]!.y) <= reach) g.push(c)
    else groups.push([c])
  }
  const out: Zoom[] = []
  for (const g of groups) {
    const start = Math.max(0, g[0]!.startMs - lead)
    const end = g[g.length - 1]!.startMs + hold
    const prev = out[out.length - 1]
    const s = prev && start < prev.endMs ? prev.endMs : start
    if (end - s < 400) continue
    const x = g.reduce((a, c) => a + c.x, 0) / g.length
    const y = g.reduce((a, c) => a + c.y, 0) / g.length
    out.push({ kind: 'zoom', id: `zoom-auto-${g[0]!.id}`.slice(0, 41), startMs: s, endMs: end, x, y, scale, easeMs: 600, fadeMs: 0 })
  }
  return out
}

/** A click log from the desktop agent (screen pixels, ms since the take) as click items; clicks off the screen are dropped. */
export function clicksFromLog(log: { screen: { width: number; height: number }; origin?: { x: number; y: number }; clicks: { t: number; x: number; y: number; button?: 'left' | 'right' | 'middle' }[] }, rippleMs = 700): Click[] {
  const ox = log.origin?.x ?? 0
  const oy = log.origin?.y ?? 0
  const out: Click[] = []
  log.clicks.forEach((c, n) => {
    const x = (c.x - ox) / log.screen.width
    const y = (c.y - oy) / log.screen.height
    if (x < 0 || x > 1 || y < 0 || y > 1) return
    out.push({ kind: 'click', id: `click-d${n}-${c.t}`.slice(0, 41), startMs: c.t, endMs: c.t + rippleMs, x, y, button: c.button ?? 'left', source: 'desktop', color: '#ffd400', fadeMs: 0 })
  })
  return out
}

/**
 * The take's own clock in the studio: ms of recording, paused time left out, so strokes line up with the recording
 * (FormRec's saved recording starts at the take's start and has no pauses in it).
 */
export class TakeClock {
  private base = 0
  private since: number | undefined
  constructor(private readonly now: () => number = () => performance.now()) {}
  start(): void { this.base = 0; this.since = this.now() }
  pause(): void { if (this.since !== undefined) { this.base += this.now() - this.since; this.since = undefined } }
  resume(): void { if (this.since === undefined) this.since = this.now() }
  get running(): boolean { return this.since !== undefined }
  ms(): number { return Math.round(this.base + (this.since !== undefined ? this.now() - this.since : 0)) }
}

/** The arrow head's two side points for an arrow from (x1, y1) to (x2, y2), in the same units. */
export function arrowHead(x1: number, y1: number, x2: number, y2: number, len: number): [[number, number], [number, number]] {
  const a = Math.atan2(y2 - y1, x2 - x1)
  return [
    [x2 - len * Math.cos(a - Math.PI / 7), y2 - len * Math.sin(a - Math.PI / 7)],
    [x2 - len * Math.cos(a + Math.PI / 7), y2 - len * Math.sin(a + Math.PI / 7)],
  ]
}

/** A short id for a new item, from its kind and a counter or time. */
export function itemId(kind: string, n: number): string {
  return `${kind}-${n.toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`.slice(0, 41)
}

/** "1:05.2" for ms on a timeline. */
export function stamp(ms: number): string {
  const s = Math.max(0, ms) / 1000
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`
}

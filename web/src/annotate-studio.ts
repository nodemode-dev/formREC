/**
 * Drawing while recording (R1-40), click highlights (R1-41), confetti (R1-42) and blur areas (R1-49) in the studio:
 * a toolbar and a canvas over the studio's stage. Everything drawn is kept as timed items on the take's own clock
 * (TakeClock: paused time left out) and saved as the recording's annotate track once the take is saved; nothing is
 * drawn into the recorded pixels, so the drawings can be moved, removed or turned off afterwards.
 *
 * Shortcuts are commands (registry.ts): mod+shift+d pen (Loom's Ctrl+Shift+D), mod+shift+h highlighter,
 * mod+shift+e confetti, mod+shift+x clear; arrow, box, blur and fade are commands without keys; Escape puts the tool down.
 */
import { h } from './dom.js'
import { annotateApi } from './annotate-api.js'
import { autozoomApi, type ClickLine } from './autozoom-api.js'
import { blurBoxes, bounds, capture, paint, pictureRect } from './annotate-draw.js'
import { FULL, TakeClock, clamp, contentRect, itemId, type Item, type Point } from './annotate-math.js'
import type { StudioContext } from './features/registry.js'

export type Tool = 'none' | 'pen' | 'highlighter' | 'arrow' | 'box' | 'text' | 'blur' | 'eraser'
export const COLORS = ['#ff6a1a', '#ffd400', '#3ecf8e', '#4aa8ff', '#ff4d6d', '#ffffff']
/** Loom's drawings fade after 5 s; so do these while Fade is on. */
export const FADE_AFTER_MS = 5000
const FADE_MS = 1000
/** Until the take stops: open items end when it does. */
const OPEN = Number.MAX_SAFE_INTEGER
const SVG = 'http://www.w3.org/2000/svg'

function glyph(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  for (const d of paths) {
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

/** The annotate icons, inline currentColor SVG on a 24 px grid (shared with the editor). */
export const GLYPHS: Record<string, string[]> = {
  none: ['M6 4l12 7-5.5 1.5L10 18z'],
  pen: ['M4 20l1-4L16 5l3 3L8 19z', 'M14 7l3 3'],
  highlighter: ['M5 19h6', 'M8 16l-2-2 9-9 4 4-9 9z'],
  arrow: ['M5 19L19 5', 'M10 5h9v9'],
  box: ['M4 6h16v12H4z'],
  text: ['M5 6h14', 'M12 6v13', 'M9 19h6'],
  blur: ['M4 8h2M9 8h2M14 8h2M19 8h1', 'M4 12h1M7 12h2M12 12h2M17 12h3', 'M4 16h2M9 16h2M14 16h2M19 16h1'],
  eraser: ['M8 20h12', 'M4 15l9-9 6 6-7 7H7z', 'M9 11l6 6'],
  confetti: ['M4 20l4-11 7 7z', 'M14 4v2M18 6l-1.5 1.5M20 10h-2M12 8l1 1'],
  clicks: ['M9 4v3M4 9h3M5.5 5.5l2 2', 'M10 10l9 4-4 1-1 4z'],
  clear: ['M5 7h14M10 11v6M14 11v6M7 7l1 13h8l1-13M9 7V4h6v3'],
  fade: ['M4 12h3M9 12h2M13 12h1M16 12h.01M19 12h.01'],
  zoom: ['M10 10m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0', 'M15 15l5 5', 'M8 10h4M10 8v4'],
  highlight: ['M4 7h16v10H4z', 'M4 7l16 10'],
  select: ['M6 4l12 7-5.5 1.5L10 18z'],
  trash: ['M5 7h14M10 11v6M14 11v6M7 7l1 13h8l1-13M9 7V4h6v3'],
  play: ['M8 5.5v13l10-6.5z'],
  pause: ['M9 6v12M15 6v12'],
  back: ['M15 6l-6 6 6 6'],
  save: ['M5 12.5l4.5 4.5L19 7.5'],
  autozoom: ['M10 10m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0', 'M15 15l5 5', 'M10 7l1 2 2 1-2 1-1 2-1-2-2-1 2-1z'],
}
export const glyphFor = (name: string): SVGSVGElement => glyph(GLYPHS[name] ?? [])

/**
 * The take's clock. With `follow` (the studio's own take clock, made from the server's start, stop and pause times) it
 * reads that: a local clock starts when the start reply arrives and stops when the stop reply does, so a slow reply
 * moved items past the duration the server saves. Without it (or while it has no take) it counts locally.
 */
class StudioClock extends TakeClock {
  constructor(now: (() => number) | undefined, private readonly follow?: () => number | undefined) { super(now) }
  /** Whole ms, as TakeClock gives: the clock offset to the server is fractional and the track's times are integers. */
  override ms(): number {
    const followed = this.follow?.()
    return followed === undefined ? super.ms() : Math.round(followed)
  }
}

/** One studio drawing session: the items of the current take and the clock they are timed on. */
export class TakeDrawing {
  items: Item[] = []
  readonly clock: TakeClock
  fade = true
  color = COLORS[0]!
  private n = 0
  constructor(now?: () => number, follow?: () => number | undefined) {
    this.clock = new StudioClock(now, follow)
  }
  id(kind: string): string { return itemId(kind, ++this.n) }
  /** When a finished drawing ends: 5 s on with Fade, or when the take stops. */
  endFor(at: number): number { return this.fade ? at + FADE_AFTER_MS : OPEN }
  /** Every item shown now ends now (Clear). */
  clear(at: number): void {
    this.items = this.items.map((i) => (i.startMs <= at && i.endMs > at ? { ...i, endMs: Math.max(i.startMs + 1, at), fadeMs: 0 } : i))
  }
  add(item: Item): void { this.items = [...this.items, item] }
  replace(item: Item): void { this.items = this.items.map((i) => (i.id === item.id ? item : i)) }
  /** The take stopped at ms: open items end there, items past it are dropped. */
  close(at: number): Item[] {
    return this.items
      .map((i) => (i.endMs > at ? { ...i, endMs: at } : i))
      .filter((i) => i.endMs > i.startMs)
      .map((i) => (i.fadeMs && i.fadeMs > i.endMs - i.startMs ? { ...i, fadeMs: i.endMs - i.startMs } : i))
  }
}

interface Live { setTool(t: Tool): void; confetti(): void; clear(): void; toggleFade(): void; active(): boolean }
let live: Live | undefined
export const studioCommand = (f: (l: Live) => void): void => { if (live?.active()) f(live) }

/** The overlay for the studio's stage: built when the studio view is built, so it is there in its first frame. */
export function studioOverlay(ctx: StudioContext, stage: HTMLElement): HTMLElement {
  const take = new TakeDrawing(undefined, ctx.takeMs)
  let tool: Tool = 'none'
  let state: 'idle' | 'recording' | 'paused' | 'stopped' = 'idle'
  let clicks = false
  let surface: string | undefined
  const canvas = h('canvas', { class: 'annotate-canvas', 'data-annotate-canvas': 'studio' }) as HTMLCanvasElement
  const blurHost = h('div', { class: 'annotate-blurs' })
  const textInput = h('input', { class: 'annotate-text-input', 'data-annotate-text': '', placeholder: 'Text, then click the picture', maxlength: '280', 'aria-label': 'Text to place' }) as HTMLInputElement
  const toolButtons = (['none', 'pen', 'highlighter', 'arrow', 'box', 'text', 'blur', 'eraser'] as Tool[]).map((t) =>
    h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-tool': t, 'aria-pressed': String(t === tool), title: TOOL_TITLE[t] }, glyphFor(t)) as HTMLButtonElement)
  const swatches = COLORS.map((c, i) => {
    const b = h('button', { type: 'button', class: 'annotate-swatch', 'data-annotate-color': c, 'aria-pressed': String(i === 0), title: `Colour ${c}` }) as HTMLButtonElement
    b.style.setProperty('--annotate-swatch', c)
    return b
  })
  const fadeBtn = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-fade': '', 'aria-pressed': 'true', title: 'Fade drawings after 5 seconds' }, glyphFor('fade')) as HTMLButtonElement
  const clicksBtn = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-clicks': '', 'aria-pressed': 'false', title: 'Highlight clicks on this tab (when you record this tab)' }, glyphFor('clicks')) as HTMLButtonElement
  const confettiBtn = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-confetti': '', title: 'Confetti' }, glyphFor('confetti')) as HTMLButtonElement
  const clearBtn = h('button', { type: 'button', class: 'annotate-tool', 'data-annotate-clear': '', title: 'Clear the drawings' }, glyphFor('clear')) as HTMLButtonElement
  const count = h('span', { class: 'annotate-count', 'data-annotate-count': '' }, '0')
  const bar = h('div', { class: 'annotate-bar', role: 'toolbar', 'aria-label': 'Draw while recording', 'data-annotate-bar': '' },
    ...toolButtons, h('span', { class: 'annotate-sep' }), ...swatches, h('span', { class: 'annotate-sep' }),
    fadeBtn, clicksBtn, confettiBtn, clearBtn, textInput, count)
  const root = h('div', { class: 'annotate-studio', 'data-annotate-studio': '', 'data-tool': tool, 'data-take': state }, canvas, blurHost, bar)

  const picture = (): HTMLVideoElement | null => stage.querySelector<HTMLVideoElement>('video.main')
  const rects = (): { w: number; h: number; pic: ReturnType<typeof pictureRect> } => {
    const w = root.clientWidth, hh = root.clientHeight
    const v = picture()
    return { w, h: hh, pic: v && v.videoWidth ? pictureRect(w, hh, v) : contentRect(w, hh, 16, 9) }
  }
  const at = (e: PointerEvent): [number, number] => {
    const box = root.getBoundingClientRect()
    const { pic } = rects()
    return [clamp((e.clientX - box.left - pic.x) / pic.w, 0, 1), clamp((e.clientY - box.top - pic.y) / pic.h, 0, 1)]
  }
  const drawing = (): boolean => state === 'recording'
  const placeBlur = blurBoxes(blurHost)

  const draw = (): void => {
    const { w, h: hh, pic } = rects()
    const dpr = window.devicePixelRatio || 1
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(hh * dpr)
    }
    const g = canvas.getContext('2d')
    if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, hh)
    const ms = take.clock.ms()
    paint(g, take.items, ms, pic, FULL)
    placeBlur(take.items, ms, pic, FULL)
  }
  let raf = 0
  const loop = (): void => { draw(); raf = requestAnimationFrame(loop) }
  raf = requestAnimationFrame(loop)

  const setTool = (t: Tool): void => {
    tool = t
    root.dataset['tool'] = t
    for (const b of toolButtons) b.setAttribute('aria-pressed', String(b.dataset['annotateTool'] === t))
    if (t === 'text') textInput.focus()
  }
  const setCount = (): void => { count.textContent = String(take.items.length) }

  // Drawing: one item per gesture, timed on the take's clock.
  let current: Item | undefined
  let origin: [number, number] = [0, 0]
  canvas.addEventListener('pointerdown', (e) => {
    if (!drawing() || tool === 'none') return
    const [x, y] = at(e)
    const ms = take.clock.ms()
    origin = [x, y]
    if (tool === 'eraser') {
      const hit = [...take.items].reverse().find((i) => i.startMs <= ms && i.endMs > ms && hits(i, x, y))
      if (hit) { take.replace({ ...hit, endMs: Math.max(hit.startMs + 1, ms), fadeMs: 0 }); setCount() }
      return
    }
    if (tool === 'text') {
      const text = textInput.value.trim()
      if (!text) { textInput.focus(); return }
      take.add({ kind: 'text', id: take.id('text'), startMs: ms, endMs: take.endFor(ms), fadeMs: take.fade ? FADE_MS : 0, x, y, text, color: take.color, size: 0.045, plate: true })
      setCount()
      return
    }
    capture(canvas, e)
    const base = { id: take.id(tool), startMs: ms, endMs: OPEN, fadeMs: take.fade ? FADE_MS : 0 }
    if (tool === 'pen' || tool === 'highlighter') {
      current = { ...base, kind: 'stroke', tool, color: take.color, width: tool === 'pen' ? 0.004 : 0.018, points: [[x, y, 0]] }
    } else if (tool === 'arrow') current = { ...base, kind: 'arrow', x1: x, y1: y, x2: x, y2: y, color: take.color, width: 0.005 }
    else if (tool === 'box') current = { ...base, kind: 'box', x, y, w: 0.001, h: 0.001, color: take.color, width: 0.004, fill: false }
    else if (tool === 'blur') current = { ...base, fadeMs: 0, kind: 'blur', x, y, w: 0.001, h: 0.001, strength: 0.6 }
    if (current) take.add(current)
  })
  canvas.addEventListener('pointermove', (e) => {
    if (!current) return
    const [x, y] = at(e)
    const ms = take.clock.ms()
    let next: Item = current
    if (current.kind === 'stroke') {
      const last = current.points[current.points.length - 1]!
      if (Math.hypot(x - last[0], y - last[1]) < 0.002 || current.points.length >= 3900) return
      next = { ...current, points: [...current.points, [x, y, Math.max(last[2], ms - current.startMs)] as Point] }
    } else if (current.kind === 'arrow') next = { ...current, x2: x, y2: y }
    else if (current.kind === 'box' || current.kind === 'blur') {
      next = { ...current, x: Math.min(origin[0], x), y: Math.min(origin[1], y), w: Math.max(0.001, Math.abs(x - origin[0])), h: Math.max(0.001, Math.abs(y - origin[1])) }
    }
    take.replace(next)
    current = next
  })
  const finish = (): void => {
    if (!current) return
    const ms = take.clock.ms()
    // A blur stays until the take ends: what it hides stays hidden.
    const end = current.kind === 'blur' ? OPEN : take.endFor(ms)
    const tiny = (current.kind === 'box' || current.kind === 'blur') && (current.w < 0.01 || current.h < 0.01)
    if (tiny) take.items = take.items.filter((i) => i.id !== current!.id)
    else take.replace({ ...current, endMs: end })
    current = undefined
    setCount()
  }
  canvas.addEventListener('pointerup', finish)
  canvas.addEventListener('pointercancel', finish)

  const confetti = (): void => {
    if (!drawing()) return
    const ms = take.clock.ms()
    take.add({ kind: 'confetti', id: take.id('confetti'), startMs: ms, endMs: ms + 2500, fadeMs: 0, x: 0.5, y: 0.4, seed: Math.floor(Math.random() * 2 ** 30) })
    setCount()
  }
  const clear = (): void => { take.clear(take.clock.ms()); setCount() }
  const toggleFade = (): void => { take.fade = !take.fade; fadeBtn.setAttribute('aria-pressed', String(take.fade)) }

  // Clicks this page sees: when the take records this tab, a click anywhere on the page is where it shows in the picture.
  const onClick = (e: PointerEvent): void => {
    if (!drawing() || root.contains(e.target as Node)) return
    const ms = take.clock.ms()
    // Where this tab was clicked, kept with the take for automatic zoom (src/features/autozoom), whatever the highlight is set to.
    if (surface === 'browser' && clickLog.length < 5000) clickLog.push({ t: ms, x: e.clientX, y: e.clientY, w: window.innerWidth, h: window.innerHeight, button: e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left', source: 'studio' })
    if (!clicks) return
    const x = clamp(e.clientX / window.innerWidth, 0, 1)
    const y = clamp(e.clientY / window.innerHeight, 0, 1)
    take.add({ kind: 'click', id: take.id('click'), startMs: ms, endMs: ms + 700, fadeMs: 0, x, y, button: e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left', source: 'studio', color: '#ffd400' })
    setCount()
  }
  document.addEventListener('pointerdown', onClick, { capture: true, signal: ctx.signal })
  // Escape puts the pen down, only while a tool is in hand (it is not a global command, so dialogs keep Escape).
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tool !== 'none' && root.isConnected) setTool('none')
  }, { signal: ctx.signal })

  bar.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button')
    if (!b) return
    if (b.dataset['annotateTool']) setTool(b.dataset['annotateTool'] as Tool)
    else if (b.dataset['annotateColor']) {
      take.color = b.dataset['annotateColor']
      for (const s of swatches) s.setAttribute('aria-pressed', String(s === b))
    } else if (b.dataset['annotateFade'] !== undefined) toggleFade()
    else if (b.dataset['annotateClicks'] !== undefined) {
      clicks = !clicks
      clicksBtn.setAttribute('aria-pressed', String(clicks))
      clicksBtn.title = clicks && surface && surface !== 'browser'
        ? 'Clicks on this tab are highlighted; for clicks in other apps, use the desktop app\'s click log'
        : 'Highlight clicks on this tab (when you record this tab)'
    } else if (b.dataset['annotateConfetti'] !== undefined) confetti()
    else if (b.dataset['annotateClear'] !== undefined) clear()
  })

  live = { setTool, confetti, clear, toggleFade, active: () => root.isConnected }
  ctx.signal.addEventListener('abort', () => {
    cancelAnimationFrame(raf)
    if (live?.active() === false || live) live = undefined
  })

  // The take's life, from the studio (onState): the clock follows it, and the drawings are saved with the recording.
  let started = false
  let closed: Item[] = []
  let clickLog: ClickLine[] = []
  const api = {
    state(next: 'recording' | 'paused' | 'stopped' | 'saved', savedId?: string): void {
      if (next === 'recording') {
        if (!started) { take.clock.start(); started = true; take.items = []; clickLog = [] } else take.clock.resume()
        state = 'recording'
      } else if (next === 'paused') { take.clock.pause(); state = 'paused' }
      else if (next === 'stopped') {
        take.clock.pause()
        state = 'stopped'
        closed = take.close(take.clock.ms())
        setTool('none')
      } else if (next === 'saved' && savedId) {
        if (closed.length > 0) void annotateApi.put(savedId, closed).catch(() => undefined)
        if (clickLog.length > 0) void autozoomApi.putClicks(savedId, clickLog).catch(() => undefined)
        state = 'idle'
      }
      root.dataset['take'] = state
    },
    surface(s: string | undefined): void { surface = s },
    take,
  }
  overlays.set(ctx, api)
  latest = api
  return root
}

type OverlayApi = { state(next: 'recording' | 'paused' | 'stopped' | 'saved', savedId?: string): void; surface(s: string | undefined): void; take: TakeDrawing }
let latest: OverlayApi | undefined
/** The overlay a studio context made (or the newest one, if the studio passes a new context object). */
export const overlayFor = (ctx: StudioContext): OverlayApi | undefined => overlays.get(ctx) ?? latest

/** The overlay of each studio view, so onState and screen reach the one stage() made for that view. */
const overlays = new WeakMap<StudioContext, OverlayApi>()

/** Whether a point on the picture is on an item (for the eraser and the editor's selection). */
export function hits(item: Item, x: number, y: number): boolean {
  const b = bounds(item)
  if (!b) return false
  const pad = 0.015
  return x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad
}

const TOOL_TITLE: Record<Tool, string> = {
  // Not "Stop ...": the studio's Stop button is found by that name.
  none: 'Pointer, no tool (Escape)',
  pen: 'Pen (mod+shift+D)',
  highlighter: 'Highlighter (mod+shift+H)',
  arrow: 'Arrow',
  box: 'Box',
  text: 'Text',
  blur: 'Blur an area',
  eraser: 'Eraser',
}

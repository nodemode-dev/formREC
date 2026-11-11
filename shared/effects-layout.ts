/**
 * The camera bubble's layout on the client: the same shape as effects.json (src/features/effects/schema.ts, which the
 * client cannot import) and the same geometry, plus the viewer's remembered choices. Pure, so tests run it in Node.
 */
export type NoiseMode = 'off' | 'gate' | 'ml'
export type Shape = 'circle' | 'rounded' | 'square' | 'portrait' | 'landscape'
export type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
export type FrameStyle = 'none' | 'ring' | 'thick' | 'glow' | 'double'
export type Filter = 'none' | 'vivid' | 'mono' | 'chrome' | 'warm' | 'vibey' | 'rainbow'
export type Background = 'none' | 'blur' | 'color' | 'preset' | 'image'
export type Position = { corner: Corner } | { x: number; y: number }

export interface Bubble { shape: Shape; size: number; position: Position; frame: { style: FrameStyle; color: string } }
export interface Span { startMs: number; endMs: number; mode: 'hidden' | 'fill' }
export type Avatar = { kind: 'initials'; text: string; color: string } | { kind: 'image'; file: 'effects-avatar.png' }
export interface Capture {
  source: 'camera' | 'avatar'; mirror: boolean; filter: Filter; touchUp: number; autoLight: boolean; background: Background
  segmentation: 'none' | 'browser' | 'builtin'; noiseSuppression: boolean; strongNoiseFilter: boolean
  noiseMode?: NoiseMode; noiseStrength?: number
}
export interface Effects { effects: 1; bubble: Bubble; spans: Span[]; avatar?: Avatar; capture?: Capture; updatedAt: string }

export const SHAPES: readonly Shape[] = ['circle', 'rounded', 'square', 'portrait', 'landscape']
export const CORNERS: readonly Corner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']
export const FRAMES: readonly FrameStyle[] = ['none', 'ring', 'thick', 'glow', 'double']
export const FILTERS: readonly Filter[] = ['none', 'vivid', 'mono', 'chrome', 'warm', 'vibey', 'rainbow']
export const SIZE_STEPS = [0.12, 0.16, 0.2, 0.26, 0.34] as const
/** The landscape bubble (16:9) is wider for the same step, so its area is about that of the others. */
export const LANDSCAPE_SIZE_STEPS = [0.16, 0.21, 0.27, 0.34, 0.42] as const
export const MARGIN = 0.025

/** The bubble's width as a fraction of the picture's width, at a size step 1 to 5, for the shape. */
export function sizeStep(shape: Shape, size: number): number {
  const steps = shape === 'landscape' ? LANDSCAPE_SIZE_STEPS : SIZE_STEPS
  return steps[size - 1] ?? steps[2]!
}

export const DEFAULT_BUBBLE: Bubble = { shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } }

export interface Rect { x: number; y: number; width: number; height: number }

/** Where the bubble sits in a picture of width x height (the server's bubbleRect, kept identical). */
export function bubbleRect(bubble: Bubble, width: number, height: number): Rect {
  const w = Math.round(width * sizeStep(bubble.shape, bubble.size))
  const h = Math.round(bubble.shape === 'portrait' ? w * 4 / 3 : bubble.shape === 'landscape' ? w * 9 / 16 : w)
  const m = Math.round(width * MARGIN)
  const p = bubble.position
  let x: number
  let y: number
  if ('corner' in p) {
    x = p.corner.endsWith('left') ? m : width - m - w
    y = p.corner.startsWith('top') ? m : height - m - h
  } else {
    x = Math.round(p.x * width - w / 2)
    y = Math.round(p.y * height - h / 2)
  }
  x = Math.max(0, Math.min(width - w, x))
  y = Math.max(0, Math.min(height - h, y))
  return { x, y, width: w, height: h }
}

export function spanAt(spans: readonly Span[], ms: number): Span | undefined {
  return spans.find((s) => ms >= s.startMs && ms < s.endMs)
}

/**
 * The CSS custom properties that place the bubble in a box of any size: its size in percent of the box, and its
 * place as a translate in percent of its own size. The bubble sits at the box's top left and only its transform
 * moves it, so moving it never counts as a layout shift.
 */
export function bubbleVars(bubble: Bubble, aspect = 16 / 9): Record<string, string> {
  // Lay it out on a 1000-wide box of the stage's aspect, then express the rect in percent.
  const W = 1000
  const H = W / aspect
  const r = bubbleRect(bubble, W, H)
  const pct = (v: number, of: number): string => `${((v / of) * 100).toFixed(3)}%`
  return { '--fx-w': pct(r.width, W), '--fx-h': pct(r.height, H), '--fx-tx': pct(r.x, r.width), '--fx-ty': pct(r.y, r.height) }
}

/** A dragged spot from a pointer position inside a box, snapped to a corner when it lands near one. */
export function dropPosition(px: number, py: number, boxW: number, boxH: number, bubble: Bubble, snap = 0.08): Position {
  const x = Math.max(0, Math.min(1, px / boxW))
  const y = Math.max(0, Math.min(1, py / boxH))
  const r = bubbleRect({ ...bubble, position: { x, y } }, boxW, boxH)
  for (const corner of CORNERS) {
    const c = bubbleRect({ ...bubble, position: { corner } }, boxW, boxH)
    if (Math.hypot((r.x - c.x) / boxW, (r.y - c.y) / boxH) < snap) return { corner }
  }
  return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) }
}

/** Up to three initials from a name: "Ada Lovelace" -> "AL". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? words.slice(0, 3).map((w) => [...w][0] ?? '') : [...(words[0] ?? '')].slice(0, 2)
  return letters.join('').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0, 3)
}

/** The span recorder: the studio's hide and fill toggles become spans on the take's clock (pauses do not count). */
export class SpanClock {
  private startedAt = 0
  private pausedAt = 0
  private pausedMs = 0
  private running = false
  private open = new Map<Span['mode'], number>()
  readonly spans: Span[] = []

  constructor(private readonly now: () => number = () => performance.now()) {}

  ms(): number {
    if (!this.running) return 0
    const end = this.pausedAt || this.now()
    return Math.max(0, end - this.startedAt - this.pausedMs)
  }

  start(): void { this.startedAt = this.now(); this.running = true }
  pause(): void { if (this.running && !this.pausedAt) this.pausedAt = this.now() }
  resume(): void { if (this.pausedAt) { this.pausedMs += this.now() - this.pausedAt; this.pausedAt = 0 } }
  get recording(): boolean { return this.running }

  /** Turn a mode on or off at the take's current time. Only one mode is on at a time. */
  set(mode: Span['mode'], on: boolean): void {
    if (!this.running) return
    const at = this.ms()
    if (on) {
      for (const other of [...this.open.keys()]) if (other !== mode) this.close(other, at)
      if (!this.open.has(mode)) this.open.set(mode, at)
    } else this.close(mode, at)
  }

  /** Close what is open; the spans of the whole take. */
  stop(): Span[] {
    const at = this.ms()
    for (const mode of [...this.open.keys()]) this.close(mode, at)
    this.running = false
    return this.spans
  }

  private close(mode: Span['mode'], at: number): void {
    const from = this.open.get(mode)
    this.open.delete(mode)
    if (from !== undefined && at > from) this.spans.push({ startMs: Math.round(from), endMs: Math.round(at), mode })
  }
}

/** What the viewer chose in the studio, remembered in this browser. */
export interface Prefs {
  bubble: Bubble
  source: 'camera' | 'avatar'
  avatar: { name: string; color: string; image?: string }
  mirror: boolean
  filter: Filter
  touchUp: number
  autoLight: boolean
  background: Background
  backgroundColor: string
  preset: number
  backgroundImage?: string
  noiseSuppression: boolean
  echoCancellation: boolean
  autoGainControl: boolean
  /** True whenever `noiseMode` is not 'off' (the 0.4 field, kept so older readers still see a stronger filter). */
  strongNoiseFilter: boolean
  /** Off, the light gate, or ML suppression for the next take, and how much cleaned voice ML suppression mixes in. */
  noiseMode: NoiseMode
  noiseStrength: number
}

export const NOISE_MODES: readonly NoiseMode[] = ['off', 'gate', 'ml']

export const DEFAULT_PREFS: Prefs = {
  bubble: DEFAULT_BUBBLE,
  source: 'camera',
  avatar: { name: '', color: '#f97316' },
  mirror: false,
  filter: 'none',
  touchUp: 0,
  autoLight: false,
  background: 'none',
  backgroundColor: '#1f2937',
  preset: 0,
  noiseSuppression: false,
  echoCancellation: true,
  autoGainControl: false,
  strongNoiseFilter: false,
  noiseMode: 'off',
  noiseStrength: 1,
}

const HEX = /^#[0-9a-f]{6}$/i
const oneOf = <T extends string>(list: readonly T[], v: unknown, d: T): T => (list.includes(v as T) ? (v as T) : d)
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d)
const color = (v: unknown, d: string): string => (typeof v === 'string' && HEX.test(v) ? v.toLowerCase() : d)

function position(v: unknown): Position {
  const p = v as { corner?: unknown; x?: unknown; y?: unknown } | undefined
  if (p && CORNERS.includes(p.corner as Corner)) return { corner: p.corner as Corner }
  if (p && typeof p.x === 'number' && typeof p.y === 'number' && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) return { x: p.x, y: p.y }
  return DEFAULT_BUBBLE.position
}

/** Read stored preferences defensively: anything unknown or malformed falls back to the default. */
export function parsePrefs(text: string | null): Prefs {
  let raw: Record<string, unknown> = {}
  try { raw = text ? (JSON.parse(text) as Record<string, unknown>) ?? {} : {} } catch { raw = {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) raw = {}
  const b = (raw['bubble'] ?? {}) as Record<string, unknown>
  const f = (b['frame'] ?? {}) as Record<string, unknown>
  const a = (raw['avatar'] ?? {}) as Record<string, unknown>
  const size = typeof b['size'] === 'number' && Number.isInteger(b['size']) && b['size'] >= 1 && b['size'] <= 5 ? b['size'] : DEFAULT_BUBBLE.size
  const image = (v: unknown): string | undefined => (typeof v === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(v) ? v : undefined)
  const prefs: Prefs = {
    bubble: {
      shape: oneOf(SHAPES, b['shape'], DEFAULT_BUBBLE.shape),
      size,
      position: position(b['position']),
      frame: { style: oneOf(FRAMES, f['style'], DEFAULT_BUBBLE.frame.style), color: color(f['color'], DEFAULT_BUBBLE.frame.color) },
    },
    source: oneOf(['camera', 'avatar'] as const, raw['source'], 'camera'),
    avatar: { name: typeof a['name'] === 'string' ? a['name'].slice(0, 80) : '', color: color(a['color'], DEFAULT_PREFS.avatar.color) },
    mirror: bool(raw['mirror'], false),
    filter: oneOf(FILTERS, raw['filter'], 'none'),
    touchUp: typeof raw['touchUp'] === 'number' ? Math.max(0, Math.min(1, raw['touchUp'])) : 0,
    autoLight: bool(raw['autoLight'], false),
    background: oneOf(['none', 'blur', 'color', 'preset', 'image'] as const, raw['background'], 'none'),
    backgroundColor: color(raw['backgroundColor'], DEFAULT_PREFS.backgroundColor),
    preset: typeof raw['preset'] === 'number' && Number.isInteger(raw['preset']) && raw['preset'] >= 0 && raw['preset'] < 4 ? raw['preset'] : 0,
    noiseSuppression: bool(raw['noiseSuppression'], DEFAULT_PREFS.noiseSuppression),
    echoCancellation: bool(raw['echoCancellation'], DEFAULT_PREFS.echoCancellation),
    autoGainControl: bool(raw['autoGainControl'], DEFAULT_PREFS.autoGainControl),
    strongNoiseFilter: false,
    noiseMode: 'off',
    noiseStrength: typeof raw['noiseStrength'] === 'number' && Number.isFinite(raw['noiseStrength']) ? Math.max(0, Math.min(1, raw['noiseStrength'])) : DEFAULT_PREFS.noiseStrength,
  }
  // Choices saved by 0.4 only have the switch: on meant the light gate.
  prefs.noiseMode = oneOf(NOISE_MODES, raw['noiseMode'], bool(raw['strongNoiseFilter'], false) ? 'gate' : 'off')
  prefs.strongNoiseFilter = prefs.noiseMode !== 'off'
  const avatarImage = image(a['image'])
  if (avatarImage) prefs.avatar.image = avatarImage
  const bg = image(raw['backgroundImage'])
  if (bg) prefs.backgroundImage = bg
  return prefs
}

export const PREFS_KEY = 'formrec.effects'

export function loadPrefs(): Prefs {
  try { return parsePrefs(localStorage.getItem(PREFS_KEY)) } catch { return parsePrefs(null) }
}

export function savePrefs(prefs: Prefs): void {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch { /* storage full or blocked: the choice lasts this session */ }
}

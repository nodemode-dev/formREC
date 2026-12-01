/**
 * FormRec's own display picker, the part that needs no DOM (tested in tests/desktop-native-display.test.ts): the list
 * of displays (from the desktop shell's monitor list or the browser's Window Management API), how a display is shown,
 * and how a captured screen is matched back to a listed display.
 *
 * What the web platform allows: getDisplayMedia always shows the system or browser picker and no web engine lets a
 * page preselect a display (Chromium's `monitorTypeSurfaces` and `displaySurface` only keep windows and tabs out of
 * the offer; WKWebView, WebView2 and WebKitGTK offer the picker of their platform). So the picker here chooses which
 * display the person means, the capture is asked for monitors only, and `judgeCapture` compares what came back (its
 * size and aspect ratio) with the chosen display and says when it is not that one.
 */

export interface DisplayInfo {
  /** `x,y,WxH`: stable for as long as the arrangement is, which a name is not. */
  id: string
  index: number
  name: string
  /** Position and size in physical pixels (the shell's) or CSS pixels scaled by the pixel ratio (the browser's). */
  x: number
  y: number
  width: number
  height: number
  scale: number
  primary: boolean
}

export function displayId(x: number, y: number, width: number, height: number): string {
  return `${x},${y},${width}x${height}`
}

const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

/** The shell's `desktop_displays` answer, kept to what is valid. */
export function shellDisplays(raw: unknown): DisplayInfo[] {
  if (!Array.isArray(raw)) return []
  const out: DisplayInfo[] = []
  for (const item of raw.slice(0, 16)) {
    const d = (item ?? {}) as Record<string, unknown>
    const width = Math.round(num(d.width))
    const height = Math.round(num(d.height))
    if (width <= 0 || height <= 0 || typeof d.name !== 'string') continue
    const x = Math.round(num(d.x))
    const y = Math.round(num(d.y))
    out.push({
      id: typeof d.id === 'string' && d.id ? d.id : displayId(x, y, width, height),
      index: out.length,
      name: d.name.slice(0, 120),
      x, y, width, height,
      scale: num(d.scale, 1) > 0 ? num(d.scale, 1) : 1,
      primary: d.primary === true,
    })
  }
  return out
}

/** The parts of the Window Management API's `ScreenDetailed` this reads. */
export interface ScreenLike {
  label?: string
  left?: number
  top?: number
  width?: number
  height?: number
  devicePixelRatio?: number
  isPrimary?: boolean
}

/** `getScreenDetails().screens` as displays: CSS pixels times the pixel ratio, so sizes compare with a capture. */
export function browserDisplays(screens: readonly ScreenLike[]): DisplayInfo[] {
  const out: DisplayInfo[] = []
  for (const s of screens.slice(0, 16)) {
    const scale = num(s.devicePixelRatio, 1) > 0 ? num(s.devicePixelRatio, 1) : 1
    const width = Math.round(num(s.width) * scale)
    const height = Math.round(num(s.height) * scale)
    if (width <= 0 || height <= 0) continue
    const x = Math.round(num(s.left) * scale)
    const y = Math.round(num(s.top) * scale)
    out.push({
      id: displayId(x, y, width, height),
      index: out.length,
      name: (s.label || `Display ${out.length + 1}`).slice(0, 120),
      x, y, width, height, scale,
      primary: s.isPrimary === true,
    })
  }
  return out
}

/** "DP-1, 1920 x 1080 (main)" in the size the person sees on the display (physical size over the scale). */
export function describeDisplay(d: DisplayInfo): string {
  const w = Math.round(d.width / d.scale)
  const h = Math.round(d.height / d.scale)
  return `${d.name}, ${w} x ${h}${d.primary ? ' (main)' : ''}`
}

/** "at 1920, 0": where the display sits among the others, as the picker's second line. */
export function describePlace(d: DisplayInfo): string {
  return `at ${d.x}, ${d.y}${d.scale !== 1 ? `, ${d.scale}x` : ''}`
}

export type VerdictKind = 'match' | 'ambiguous' | 'other' | 'not-a-screen' | 'unknown'

export interface Verdict {
  kind: VerdictKind
  /** The listed displays the captured picture could be. */
  candidates: DisplayInfo[]
  /** One sentence for the person. */
  say: string
}

/** What a captured video track reports (`track.getSettings()`). */
export interface CaptureSettings {
  width?: number
  height?: number
  displaySurface?: string
}

const ASPECT_TOLERANCE = 0.01

function couldBe(captured: { width: number; height: number }, d: DisplayInfo): boolean {
  const aspect = captured.width / captured.height
  const want = d.width / d.height
  if (Math.abs(aspect - want) / want <= ASPECT_TOLERANCE) return true
  const logicalW = d.width / d.scale
  const logicalH = d.height / d.scale
  return Math.abs(captured.width - logicalW) <= 2 && Math.abs(captured.height - logicalH) <= 2
}

/** The listed displays a captured picture could be (by aspect ratio, or exact physical or logical size). */
export function capturedCandidates(got: CaptureSettings, all: readonly DisplayInfo[]): DisplayInfo[] {
  if (!got.width || !got.height) return []
  const size = { width: got.width, height: got.height }
  return all.filter((d) => couldBe(size, d))
}

/**
 * Whether a capture is the display the person chose. A capture may be scaled to the quality preset, so the aspect
 * ratio decides (and exact physical or logical sizes); two displays of the same shape cannot be told apart by size,
 * which is `ambiguous`, not a mismatch.
 */
export function judgeCapture(chosen: DisplayInfo, got: CaptureSettings, all: readonly DisplayInfo[]): Verdict {
  if (got.displaySurface && got.displaySurface !== 'monitor') {
    return { kind: 'not-a-screen', candidates: [], say: `You shared a ${got.displaySurface}, not ${chosen.name}. Stop, and choose the screen ${chosen.name} in the picker.` }
  }
  if (!got.width || !got.height) return { kind: 'unknown', candidates: [], say: `This system did not say which display it captured; check it shows ${chosen.name}.` }
  const candidates = capturedCandidates(got, all)
  if (!candidates.some((d) => d.id === chosen.id)) {
    const other = candidates[0]
    return { kind: 'other', candidates, say: other ? `This looks like ${other.name}, not ${chosen.name}. Stop, and choose ${chosen.name}'s screen in the picker.` : `The captured screen is ${got.width} x ${got.height}, which is none of your displays; stop and choose ${chosen.name}.` }
  }
  if (candidates.length > 1) return { kind: 'ambiguous', candidates, say: `Captured a ${got.width} x ${got.height} screen. ${candidates.length} of your displays are that shape, so FormREC cannot tell which; check it is ${chosen.name}.` }
  return { kind: 'match', candidates, say: `Capturing ${chosen.name}.` }
}

/**
 * getDisplayMedia's options when a display is chosen: monitors only (no windows or tabs in the offer), because a
 * chosen display is a monitor. Other targets (a window, a tab) are left as the studio asked for them.
 */
export function withChosenDisplay(options: Record<string, unknown>, chosen: DisplayInfo | undefined): Record<string, unknown> {
  const video = (options.video ?? {}) as Record<string, unknown>
  if (!chosen || video.displaySurface !== 'monitor') return options
  return { ...options, video: { ...video, displaySurface: 'monitor' }, monitorTypeSurfaces: 'include' }
}

export function findDisplay(all: readonly DisplayInfo[], id: string | null | undefined): DisplayInfo | undefined {
  if (!id) return undefined
  return all.find((d) => d.id === id) ?? all.find((d) => d.name === id)
}

/**
 * The studio's decisions that need no browser: layouts and the session mode each records as, capture options for
 * getDisplayMedia, quality presets, the region crop, the time limit and the two-hour check-in, Live Rewind's trim
 * and playback skip, camera-off ranges. Tested in tests/studio-logic.test.ts.
 */
export type Layout = 'screen-camera' | 'screen' | 'camera' | 'audio' | 'meeting' | 'presentation' | 'canvas'
export type Target = 'monitor' | 'window' | 'browser' | 'current-tab' | 'region' | 'none'
export type Quality = '720p' | '1080p' | '1440p' | '2160p'
export type SessionMode = 'screen' | 'camera' | 'audio'

export interface LayoutInfo {
  layout: Layout
  short: string
  label: string
  /** What the take records: a screen picture (captured or composed), the camera, the microphone, the computer's sound. */
  screen: boolean
  camera: boolean
  mic: boolean
  system: boolean
  /** The picture is drawn in the studio (canvas compositor) rather than taken as captured. */
  composed: boolean
  /** The capture targets this layout offers; the first is the default. */
  targets: Target[]
}

export const LAYOUTS: readonly LayoutInfo[] = [
  { layout: 'screen-camera', short: 'Screen+cam', label: 'Screen, camera and microphone', screen: true, camera: true, mic: true, system: false, composed: false, targets: ['monitor', 'window', 'browser', 'current-tab', 'region'] },
  { layout: 'screen', short: 'Screen', label: 'Screen and microphone, no camera', screen: true, camera: false, mic: true, system: false, composed: false, targets: ['monitor', 'window', 'browser', 'current-tab', 'region'] },
  { layout: 'camera', short: 'Camera', label: 'Camera and microphone (full stage)', screen: false, camera: true, mic: true, system: false, composed: false, targets: ['none'] },
  { layout: 'audio', short: 'Audio', label: 'Audio only (podcast)', screen: false, camera: false, mic: true, system: false, composed: false, targets: ['none'] },
  { layout: 'meeting', short: 'Meeting', label: 'A call on this computer: its window, its sound and your microphone, each its own track', screen: true, camera: false, mic: true, system: true, composed: false, targets: ['window', 'browser', 'monitor'] },
  { layout: 'presentation', short: 'Slides', label: 'Slides or a browser tab with your camera beside it', screen: true, camera: true, mic: true, system: false, composed: true, targets: ['none', 'browser', 'window', 'monitor'] },
  { layout: 'canvas', short: 'Canvas', label: 'A designed backdrop with a heading, text and your camera', screen: true, camera: true, mic: true, system: false, composed: true, targets: ['none'] },
]

export function layoutInfo(layout: Layout): LayoutInfo {
  return LAYOUTS.find((l) => l.layout === layout) ?? LAYOUTS[0]!
}

/** The session (and recording) mode a layout records as; the layout itself is kept in studio.json. */
export function sessionMode(layout: Layout): SessionMode {
  const info = layoutInfo(layout)
  return info.screen ? 'screen' : info.camera ? 'camera' : 'audio'
}

/** The layout a route or default mode opens in. */
export function layoutFor(mode: string | undefined): Layout {
  if (mode === 'camera' || mode === 'audio' || mode === 'screen') return mode === 'screen' ? 'screen-camera' : mode
  return LAYOUTS.some((l) => l.layout === mode) ? (mode as Layout) : 'screen-camera'
}

export const TARGET_LABEL: Record<Target, string> = {
  monitor: 'Entire screen',
  window: 'A window',
  browser: 'A browser tab',
  'current-tab': 'This tab',
  region: 'Part of the screen',
  none: 'Nothing to capture',
}

export interface QualityPreset { width: number; height: number; videoBits: number; label: string }
export const QUALITY: Record<Quality, QualityPreset> = {
  '720p': { width: 1280, height: 720, videoBits: 2_500_000, label: '720p' },
  '1080p': { width: 1920, height: 1080, videoBits: 6_000_000, label: '1080p' },
  '1440p': { width: 2560, height: 1440, videoBits: 12_000_000, label: '1440p' },
  '2160p': { width: 3840, height: 2160, videoBits: 24_000_000, label: '4K (2160p)' },
}

/**
 * getDisplayMedia's options for a target: the surface it should offer first, whether this tab is offered,
 * whether the person may switch surfaces mid-take, and whether the computer's sound is asked for.
 */
export function displayOptions(target: Target, quality: Quality, systemAudio: boolean): Record<string, unknown> {
  const q = QUALITY[quality]
  const surface = target === 'window' ? 'window' : target === 'browser' || target === 'current-tab' ? 'browser' : 'monitor'
  return {
    video: { displaySurface: surface, width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: 30 } },
    audio: systemAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
    preferCurrentTab: target === 'current-tab',
    selfBrowserSurface: target === 'current-tab' ? 'include' : 'exclude',
    surfaceSwitching: 'include',
    systemAudio: systemAudio ? 'include' : 'exclude',
    monitorTypeSurfaces: target === 'monitor' || target === 'region' ? 'include' : 'exclude',
  }
}

/** The camera's constraints at a quality (cameras rarely pass 1080p; the browser picks the nearest). */
export function cameraConstraints(quality: Quality, deviceId?: string): MediaTrackConstraints {
  const q = QUALITY[quality]
  return { width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: 30 }, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) }
}

/** A region of the source as fractions (0..1). */
export interface Region { x: number; y: number; width: number; height: number }
export const MIN_REGION_PX = 251

/** The crop in source pixels: inside the source, at least MIN_REGION_PX a side (or the whole source when it is smaller), even sizes. */
export function regionPixels(region: Region, sourceW: number, sourceH: number): { sx: number; sy: number; sw: number; sh: number } {
  const minW = Math.min(MIN_REGION_PX, sourceW)
  const minH = Math.min(MIN_REGION_PX, sourceH)
  let sw = Math.max(minW, Math.round(clamp01(region.width) * sourceW))
  let sh = Math.max(minH, Math.round(clamp01(region.height) * sourceH))
  sw = Math.min(sourceW, sw - (sw % 2))
  sh = Math.min(sourceH, sh - (sh % 2))
  const sx = Math.min(sourceW - sw, Math.max(0, Math.round(clamp01(region.x) * sourceW)))
  const sy = Math.min(sourceH - sh, Math.max(0, Math.round(clamp01(region.y) * sourceH)))
  return { sx, sy, sw, sh }
}

/** The output size for a crop at a quality: the crop's own size, scaled down to fit the preset. */
export function fitSize(w: number, h: number, quality: Quality): { width: number; height: number } {
  const q = QUALITY[quality]
  const scale = Math.min(1, q.width / w, q.height / h)
  const even = (n: number) => Math.max(2, Math.round(n * scale) & ~1)
  return { width: even(w), height: even(h) }
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/** What the clock asks of the studio at elapsed ms: nothing, a check-in (pause and ask), or a stop at the limit. */
export function timeCheck(elapsedMs: number, limitMs: number, checkInMs: number, lastCheckInMs: number): 'none' | 'check-in' | 'limit' {
  if (limitMs > 0 && elapsedMs >= limitMs) return 'limit'
  if (checkInMs > 0 && elapsedMs - lastCheckInMs >= checkInMs) return 'check-in'
  return 'none'
}

/** The timer's text: counting up, or what is left when there is a limit. */
export function timerText(elapsedMs: number, limitMs: number): string {
  const show = limitMs > 0 ? Math.max(0, limitMs - elapsedMs) : elapsedMs
  const s = Math.floor(show / 1000)
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  const body = hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
  return limitMs > 0 ? `-${body}` : body
}

export interface Range { atMs: number; lengthMs: number }

/** Where playback at ms should jump to when it falls inside a trimmed range, or undefined. */
export function skipTo(ms: number, trims: readonly Range[]): number | undefined {
  for (const t of trims) if (ms >= t.atMs && ms < t.atMs + t.lengthMs - 1) return t.atMs + t.lengthMs
  return undefined
}

export function inRanges(ms: number, ranges: readonly Range[]): boolean {
  return ranges.some((r) => ms >= r.atMs && ms < r.atMs + r.lengthMs)
}

/** Marks that survive a trim of the last lengthMs before nowMs. */
export function keepMarks<T extends { atMs: number }>(marks: readonly T[], nowMs: number, lengthMs: number): T[] {
  const cut = nowMs - Math.max(0, lengthMs)
  return marks.filter((m) => m.atMs < cut)
}

/** The studio's commands and their shortcuts (registered in web/src/features/studio.ts). */
export const SHORTCUTS = [
  { id: 'studio.start', label: 'Studio: get ready, then record', shortcut: 'alt+shift+l' },
  { id: 'studio.toggle-pause', label: 'Studio: pause or resume', shortcut: 'alt+shift+p' },
  { id: 'studio.stop', label: 'Studio: stop the take', shortcut: 'alt+shift+s' },
  { id: 'studio.restart', label: 'Studio: restart the take', shortcut: 'alt+shift+r' },
  { id: 'studio.cancel', label: 'Studio: cancel the take', shortcut: 'alt+shift+c' },
  { id: 'studio.rewind', label: 'Studio: rewind (trim the end)', shortcut: 'alt+shift+b' },
  { id: 'studio.camera', label: 'Studio: camera on or off', shortcut: 'alt+shift+v' },
  { id: 'studio.screenshot', label: 'Studio: take a screenshot', shortcut: 'alt+shift+k' },
  { id: 'studio.notes', label: 'Studio: speaker notes on the stage', shortcut: 'alt+shift+n' },
  { id: 'studio.open', label: 'Open the Studio', shortcut: 'alt+shift+o' },
] as const

/** Commands without a shortcut of their own, for the desktop app's floating controls (the desktop feature's contract). */
export const DESKTOP_COMMANDS = [
  { id: 'studio.start-stop', label: 'Studio: start or stop recording' },
  { id: 'studio.pause', label: 'Studio: pause' },
  { id: 'studio.resume', label: 'Studio: resume' },
] as const

/** The actions of the window event `formrec:desktop-control` (detail.action) and the command each runs. */
export const DESKTOP_ACTIONS: Record<string, StudioCommand> = {
  start: 'studio.start', stop: 'studio.stop', 'start-stop': 'studio.start-stop', pause: 'studio.pause', resume: 'studio.resume',
  'toggle-pause': 'studio.toggle-pause', restart: 'studio.restart', cancel: 'studio.cancel',
}
export type StudioCommand = (typeof SHORTCUTS)[number]['id'] | (typeof DESKTOP_COMMANDS)[number]['id']

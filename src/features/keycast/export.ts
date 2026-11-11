/**
 * Keycaps in an export. Edit owns every render, so this does not run FFmpeg: it gives edit's annotate adapter the filter
 * steps (one drawtext per keycap, from a text file, never the text on the command line) and the files they read, to be
 * chained after annotate's own graph. The keycap is a dark plate with white text at the pref's position and size, shown
 * for the pref's time or until the next key, with a short fade, like the player's.
 */
import type { KeyEvent, KeycastPrefs, KeyWindow } from '../../../shared/keycast-math.js'
import { keyWindows, SIZE_SHARE } from '../../../shared/keycast-math.js'

/** At most this many keycaps are drawn in one export (a longer list is cut, oldest first kept). */
export const MAX_KEYCAPS = 240
const FADE_S = 0.12

const sec = (ms: number): string => (ms / 1000).toFixed(3)

export interface Keycaps {
  /** Filter steps reading label `from` and writing label `to`. */
  steps: string[]
  /** Files the steps read, relative to the render's folder: key-<n>.txt. */
  files: { name: string; text: string }[]
}

/** The keycaps whose window touches a span the export keeps (recording time). */
export function visibleWindows(keys: readonly KeyEvent[], prefs: Pick<KeycastPrefs, 'showMs'>, spans: readonly { startMs: number; endMs: number }[]): KeyWindow[] {
  return keyWindows(keys, prefs.showMs)
    .filter((w) => spans.some((s) => w.startMs < s.endMs && w.endMs > s.startMs))
    .slice(0, MAX_KEYCAPS)
}

/** The x and y expressions for a position, in a picture of W by H (drawtext's tw and th are the plate's text). */
function place(position: KeycastPrefs['position'], W: number, H: number, margin: number): { x: string; y: string } {
  const side = position.endsWith('left') ? String(margin) : position.endsWith('right') ? `w-tw-${margin}` : '(w-tw)/2'
  return { x: side, y: position.startsWith('top') ? String(margin) : `h-th-${margin}` }
}

export function keycapSteps(from: string, to: string, windows: readonly KeyWindow[], prefs: Pick<KeycastPrefs, 'position' | 'size'>, W: number, H: number): Keycaps {
  if (windows.length === 0) return { steps: [`[${from}]null[${to}]`], files: [] }
  const cap = SIZE_SHARE[prefs.size - 1]! * H
  const fontsize = Math.max(10, Math.round(cap * 0.5))
  const border = Math.max(4, Math.round(cap * 0.22))
  const { x, y } = place(prefs.position, W, H, Math.round(H * 0.05))
  const files: Keycaps['files'] = []
  const steps: string[] = []
  let cur = from
  for (const [i, w] of windows.entries()) {
    const name = `key-${i}.txt`
    files.push({ name, text: w.label })
    const next = i === windows.length - 1 ? to : `kc${i}`
    const a = sec(w.startMs)
    const b = sec(w.endMs)
    const alpha = `min(clip((t-${a})/${FADE_S}\\,0\\,1)\\,clip((${b}-t)/${FADE_S}\\,0\\,1))`
    steps.push(`[${cur}]drawtext=textfile=${name}:expansion=none:fontsize=${fontsize}:fontcolor=white:x=${x}:y=${y}:box=1:boxcolor=0x14171c@0.86:boxborderw=${border}:alpha='${alpha}':enable='between(t\\,${a}\\,${b})'[${next}]`)
    cur = next
  }
  return { steps, files }
}

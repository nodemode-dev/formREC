/**
 * The keys and speeds of the app's player and demos (player-controls.ts), the same as the share page's (share-view.ts
 * keeps its own copy, since its pages are served from a fixed set of files; tests/player-controls.test.ts keeps them
 * equal). Pure, so the tests import it.
 */
export const SPEEDS = [0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5]

/** The keyboard map (R3-32): what a key does, or undefined. */
export function keyAction(key: string): string | undefined {
  return ({
    k: 'toggle', ' ': 'toggle', j: 'back', ArrowLeft: 'back', l: 'forward', ArrowRight: 'forward', ',': 'step-back', '.': 'step-forward',
    f: 'fullscreen', m: 'mute', c: 'captions', t: 'theatre', p: 'pip', ArrowUp: 'louder', ArrowDown: 'quieter', '<': 'slower', '>': 'faster',
  } as Record<string, string>)[key.length === 1 ? key.toLowerCase() : key]
}

export function nextSpeed(current: number, dir: 1 | -1): number {
  const i = SPEEDS.findIndex((s) => s >= current - 1e-6)
  const at = i < 0 ? SPEEDS.length - 1 : i
  return SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, at + dir))]!
}

/** m:ss, or h:mm:ss past an hour, for a time in seconds (negative and not-a-number read as 0). */
export function clockOf(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}

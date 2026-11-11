/**
 * Keystrokes on screen: the pure maths the runner, the keycast feature, the edit exporter and the player and share-page
 * layers all use, so they agree. A key event is `{ atMs, label }` on the recording's timeline. A label is a shortcut
 * (`Ctrl+K`), a named key (`Enter`, `Tab x3`) or a count (`typed 12 characters`); it is never a typed character, so
 * nothing here can carry what a person wrote into a field.
 *
 * - pressLabel: a Playwright key name (`Control+K`, `ArrowDown`, `a`) as a label, or a count for a plain character.
 * - typedLabel: the count label for typing.
 * - collapseKeys: the same key pressed again within a short gap becomes `Tab x3`.
 * - keyWindows / activeKey: which keycap shows at which time, one at a time, each for showMs or until the next.
 * - prefs: the choices a person makes (on, position, size, how long each shows) and their bounds.
 */

export interface KeyEvent {
  atMs: number
  label: string
}

export const POSITIONS = ['bottom-left', 'bottom-center', 'bottom-right', 'top-left', 'top-center', 'top-right'] as const
export type KeyPosition = (typeof POSITIONS)[number]

export interface KeycastPrefs {
  on: boolean
  position: KeyPosition
  /** 1 (small) to 5 (large); the keycap's height as a share of the picture's height. */
  size: 1 | 2 | 3 | 4 | 5
  /** How long each keycap shows, at most (the next key replaces it). */
  showMs: number
}

export const DEFAULT_PREFS: KeycastPrefs = { on: true, position: 'bottom-center', size: 3, showMs: 1500 }
export const SHOW_MS_MIN = 400
export const SHOW_MS_MAX = 6000
/** Presses closer than this with the same label are one `x N` keycap. */
export const REPEAT_GAP_MS = 700
/** The share of the picture's height a keycap is tall at each size step. */
export const SIZE_SHARE = [0.045, 0.06, 0.075, 0.095, 0.12] as const

const MODIFIERS = new Map<string, string>([
  ['control', 'Ctrl'], ['controlormeta', 'Ctrl'], ['ctrl', 'Ctrl'],
  ['alt', 'Alt'], ['option', 'Alt'],
  ['shift', 'Shift'],
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'],
])
const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta']

const NAMED = new Map<string, string>([
  ['escape', 'Esc'], ['esc', 'Esc'], ['arrowup', 'Up'], ['arrowdown', 'Down'], ['arrowleft', 'Left'], ['arrowright', 'Right'],
  ['pageup', 'Page Up'], ['pagedown', 'Page Down'], ['enter', 'Enter'], ['return', 'Enter'], ['tab', 'Tab'],
  ['backspace', 'Backspace'], ['delete', 'Delete'], ['home', 'Home'], ['end', 'End'], ['insert', 'Insert'],
  ['space', 'Space'], [' ', 'Space'],
])

export type Pressed = { kind: 'key'; label: string } | { kind: 'typed'; count: number }

const chars = (s: string): number => [...s].length

/** The count label for typing: never the characters. */
export function typedLabel(count: number): string {
  return `typed ${count} ${count === 1 ? 'character' : 'characters'}`
}

/**
 * A Playwright key name as what to show. Modifiers come first in a fixed order (Ctrl, Alt, Shift, Meta). A plain
 * character (with at most Shift), Space included, is content a person typed, so it is a count and never shown.
 */
export function pressLabel(key: string, times = 1): Pressed {
  const plus = key.length > 1 && key.endsWith('+')
  const main = plus ? '+' : key.slice(key.lastIndexOf('+') + 1) || key
  const front = plus ? key.slice(0, -2) : key.lastIndexOf('+') > 0 ? key.slice(0, key.lastIndexOf('+')) : ''
  const mods = new Set<string>()
  for (const part of front.split('+').filter(Boolean)) mods.add(MODIFIERS.get(part.toLowerCase()) ?? part)
  const shown = NAMED.get(main.toLowerCase()) ?? (chars(main) === 1 ? main.toUpperCase() : main)
  const plain = !mods.has('Ctrl') && !mods.has('Alt') && !mods.has('Meta')
  if (plain && (chars(main) === 1 || shown === 'Space')) return { kind: 'typed', count: times }
  const label = [...MOD_ORDER.filter((m) => mods.has(m)), ...[...mods].filter((m) => !MOD_ORDER.includes(m)), shown].join('+')
  return { kind: 'key', label: times > 1 ? `${label} x${times}` : label }
}

/** Presses of the same key within REPEAT_GAP_MS of each other become one keycap, `Tab x3`. Input is not changed. */
export function collapseKeys(events: readonly KeyEvent[], gapMs = REPEAT_GAP_MS): KeyEvent[] {
  const out: { atMs: number; base: string; n: number; lastMs: number }[] = []
  for (const e of [...events].sort((a, b) => a.atMs - b.atMs)) {
    const m = /^(.*?)(?: x(\d+))?$/.exec(e.label)
    const base = m?.[1] ?? e.label
    const n = m?.[2] ? Number(m[2]) : 1
    const prev = out[out.length - 1]
    if (prev && prev.base === base && !base.startsWith('typed ') && e.atMs - prev.lastMs <= gapMs) {
      prev.n += n
      prev.lastMs = e.atMs
    } else out.push({ atMs: e.atMs, base, n, lastMs: e.atMs })
  }
  return out.map((o) => ({ atMs: o.atMs, label: o.n > 1 ? `${o.base} x${o.n}` : o.base }))
}

const KEYNAME = '(?:Esc|Up|Down|Left|Right|Page Up|Page Down|Enter|Tab|Backspace|Delete|Home|End|Insert|Space|F(?:[1-9]|1[0-9]|2[0-4])|[A-Z0-9]|[`\\-=\\[\\]\\\\;\',./])'
const SHORTCUT = new RegExp(`^((?:(?:Ctrl|Alt|Shift|Meta)\\+)*)(${KEYNAME})(?: x\\d{1,3})?$`)
const NAMED_ONLY = /^(?:Esc|Up|Down|Left|Right|Page Up|Page Down|Enter|Tab|Backspace|Delete|Home|End|Insert|F\d{1,2})$/

/**
 * Whether a label is a shortcut or a named key and so may come from a person's browser: a modifier combination with
 * Ctrl, Alt or Meta, or a key with a name of its own. A plain character (or Space, or Shift and a character) is not,
 * and neither is a count: the server keeps nothing the extension should not have sent.
 */
export function isShortcutLabel(label: string): boolean {
  const m = SHORTCUT.exec(label)
  if (!m) return false
  const mods = m[1] ?? ''
  const key = m[2] ?? ''
  return /(?:Ctrl|Alt|Meta)\+/.test(mods) || NAMED_ONLY.test(key)
}

export interface KeyWindow {
  startMs: number
  endMs: number
  label: string
}

/** Each event shows for showMs, or until the next event begins, whichever is first. */
export function keyWindows(events: readonly KeyEvent[], showMs: number): KeyWindow[] {
  const sorted = [...events].sort((a, b) => a.atMs - b.atMs)
  return sorted.map((e, i) => {
    const next = sorted[i + 1]
    const end = Math.min(e.atMs + showMs, next ? next.atMs : Infinity)
    return { startMs: e.atMs, endMs: Math.max(e.atMs + 1, end), label: e.label }
  })
}

/** The window showing at ms (windows sorted, not overlapping), else undefined. Binary search. */
export function activeKey(windows: readonly KeyWindow[], ms: number): KeyWindow | undefined {
  let lo = 0
  let hi = windows.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const w = windows[mid]!
    if (ms < w.startMs) hi = mid - 1
    else if (ms >= w.endMs) lo = mid + 1
    else return w
  }
  return undefined
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))

/** Prefs from anything: unknown or out-of-range values fall back to the default. */
export function cleanPrefs(raw: unknown, base: KeycastPrefs = DEFAULT_PREFS): KeycastPrefs {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const size = typeof o['size'] === 'number' && Number.isInteger(o['size']) && o['size'] >= 1 && o['size'] <= 5 ? (o['size'] as KeycastPrefs['size']) : base.size
  return {
    on: typeof o['on'] === 'boolean' ? o['on'] : base.on,
    position: POSITIONS.includes(o['position'] as KeyPosition) ? (o['position'] as KeyPosition) : base.position,
    size,
    showMs: typeof o['showMs'] === 'number' && Number.isFinite(o['showMs']) ? clamp(Math.round(o['showMs']), SHOW_MS_MIN, SHOW_MS_MAX) : base.showMs,
  }
}

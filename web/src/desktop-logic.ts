/**
 * The desktop feature's client logic that needs no DOM (tested in tests/desktop-feature.test.ts): talking to the
 * Tauri shell, the take's timer, shortcut text, and reading a link resolver's answer.
 *
 * The shell's commands are in src-tauri/src/desktop.rs; a page reaches them through Tauri's IPC, which exists only in
 * the desktop app's windows (window.__TAURI_INTERNALS__). In a browser every call resolves to undefined.
 */

interface TauriInternals { invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> }

function internals(): TauriInternals | undefined {
  const w = globalThis as unknown as { __TAURI_INTERNALS__?: TauriInternals }
  return w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === 'function' ? w.__TAURI_INTERNALS__ : undefined
}

/** Whether this page runs in a FormRec desktop window. */
export function inDesktop(): boolean {
  return internals() !== undefined
}

/** Calls a shell command; undefined outside the desktop app or when the shell refuses. */
export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  const ipc = internals()
  if (!ipc) return undefined
  try {
    return (await ipc.invoke(cmd, args)) as T
  } catch {
    return undefined
  }
}

export type TakeState = 'idle' | 'recording' | 'paused' | 'stopped' | 'saved'

export interface Take {
  state: TakeState
  mode: string
  /** Recorded time so far, without pauses, when the state was sent. */
  elapsedMs: number
}

/** The controls the toolbar, the shortcuts and the tray send (src-tauri/src/desktop.rs ACTIONS). */
export const CONTROL_ACTIONS = ['start', 'stop', 'start-stop', 'pause', 'resume', 'toggle-pause', 'restart', 'cancel', 'draw', 'confetti'] as const
export type ControlAction = (typeof CONTROL_ACTIONS)[number]

export function isControl(value: unknown): value is ControlAction {
  return typeof value === 'string' && (CONTROL_ACTIONS as readonly string[]).includes(value)
}

/** The take's recorded time from the studio's state changes: paused time is left out, a new take starts at zero. */
export class TakeClock {
  private startedAt: number | undefined
  private pausedAt: number | undefined
  private pausedMs = 0
  state: TakeState = 'idle'

  constructor(private readonly now: () => number = () => Date.now()) {}

  set(state: TakeState): void {
    const t = this.now()
    if (state === 'recording') {
      if (this.startedAt === undefined || this.state === 'stopped' || this.state === 'saved' || this.state === 'idle') {
        this.startedAt = t
        this.pausedMs = 0
        this.pausedAt = undefined
      } else if (this.pausedAt !== undefined) {
        this.pausedMs += t - this.pausedAt
        this.pausedAt = undefined
      }
    } else if (state === 'paused') {
      if (this.pausedAt === undefined) this.pausedAt = t
    } else if (state === 'stopped' && this.pausedAt !== undefined) {
      this.pausedMs += t - this.pausedAt
      this.pausedAt = undefined
    }
    this.state = state
  }

  elapsed(): number {
    if (this.startedAt === undefined) return 0
    const end = this.pausedAt ?? this.now()
    return Math.max(0, end - this.startedAt - this.pausedMs)
  }
}

/** A floating page's timer: the elapsed time the shell last sent, running on while recording. */
export function shownElapsed(take: Take | undefined, receivedAt: number, now: number): number {
  if (!take) return 0
  return take.state === 'recording' ? take.elapsedMs + Math.max(0, now - receivedAt) : take.elapsedMs
}

/** "0:05", "12:40", "1:02:05". */
export function timer(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}

const ACCELERATOR = /^(?:(?:CmdOrCtrl|CommandOrControl|Cmd|Command|Super|Ctrl|Control|Alt|Option|Shift)\+){1,3}(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Space)$/

/** A shortcut as typed in Settings, tidied ("alt + shift + l" -> "Alt+Shift+L"), or null when it is not one. */
export function normalizeShortcut(text: string): string | null {
  const parts = text.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return ''
  const names: Record<string, string> = { cmdorctrl: 'CmdOrCtrl', commandorcontrol: 'CmdOrCtrl', cmd: 'Cmd', command: 'Cmd', super: 'Super', ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', option: 'Alt', shift: 'Shift', space: 'Space' }
  const tidy = parts.map((p, i) => names[p.toLowerCase()] ?? (i === parts.length - 1 ? p.toUpperCase() : p)).join('+')
  return ACCELERATOR.test(tidy) ? tidy : null
}

/** A link resolver's answer as a hash route to open, or a path to open, or an error. */
export function readResolved(value: unknown): { hash: string } | { open: string } | { error: string } {
  if (!value || typeof value !== 'object') return { error: 'no answer' }
  const v = value as Record<string, unknown>
  // The documents feature's DeepLink (src/features/documents/deeplink.ts): { action: 'route' | 'open' | 'none', ... }.
  if (v.action === 'open') return typeof v.file === 'string' ? { open: v.file } : { error: 'the link names no file' }
  if (v.action === 'none') return { error: typeof v.error === 'string' ? v.error : 'the link names no FormREC page' }
  const route = typeof v.hash === 'string' ? v.hash : typeof v.route === 'string' ? v.route : undefined
  if (route !== undefined) {
    const hash = route.startsWith('#/') ? route : route.startsWith('/') ? `#${route}` : undefined
    if (hash && hash.length <= 512 && !/[\s<>"']/.test(hash)) return { hash }
    return { error: 'the link names no FormREC page' }
  }
  if (typeof v.open === 'string') return { open: v.open }
  return { error: typeof v.error === 'string' ? v.error : 'the link names no FormREC page' }
}

/** The token of a floating page (it is opened with ?token=, like the main window). */
export function pageToken(search: string): string {
  return new URLSearchParams(search).get('token') ?? ''
}

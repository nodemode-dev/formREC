/**
 * The native display feed's choice in the studio's Display panel (R1-10, Linux X11) and the recorder the studio runs
 * for it. When the server runs on X11 with FFmpeg's x11grab, a take can record one monitor on the server
 * (src/features/desktop/native-feed.ts) instead of asking the browser's screen picker; otherwise the section says the
 * system picker applies and why. The server's own monitor list (RandR) is what is offered, since that is what the
 * grab uses.
 *
 * The section is one switch row, one monitor select and a status of reserved height, all built before anything is
 * known; state arrives as attributes and text changed in place (web/styles/desktop-native.css).
 */
import { token } from './api.js'
import { h } from './dom.js'
import { toggle } from './view-kit.js'

interface Monitor { id: string; name: string; width: number; height: number; x: number; y: number; primary: boolean }
interface View { available: boolean; reason: string; monitors: Monitor[]; enabled: boolean; monitor: string | null; active: string | null }

let view: View | undefined
let loading: Promise<void> | undefined
let failure = ''
const listeners = new Set<() => void>()

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

function changed(): void {
  for (const fn of [...listeners]) fn()
}

/** Reads what the server offers (once; again with `again`). */
export function loadNative(again = false): Promise<void> {
  if (loading && !again) return loading
  loading = call<View>('GET', '/api/desktop/native-feed').then(
    (v) => { view = v; failure = ''; changed() },
    () => { failure = 'FormREC could not ask this computer for its displays.'; changed() },
  )
  return loading
}

/** True when this take should be recorded by the server: offered, switched on. */
export function nativeWanted(): boolean {
  return Boolean(view?.available && view.enabled)
}

async function choose(patch: { enabled?: boolean; monitor?: string | null }): Promise<void> {
  try {
    view = await call<View>('PUT', '/api/desktop/native-feed', patch)
    failure = ''
  } catch (error) {
    failure = (error as Error).message
  }
  changed()
}

/** What the studio runs in place of a browser TrackRecorder: the same start, pause, resume and stop. */
export interface NativeRecorder {
  start(): void
  pause(): void
  resume(): void
  stop(): Promise<number>
}

export function nativeRecorder(sessionId: string, onError: (message: string) => void): NativeRecorder {
  // The calls go one after another so a quick pause cannot overtake the start.
  let tail: Promise<unknown> = Promise.resolve()
  const send = <T>(action: string): Promise<T> => {
    const next = tail.then(() => call<T>('POST', `/api/desktop/native-feed/${action}`, { sessionId }))
    tail = next.catch((error: Error) => onError(`The display feed: ${error.message}`))
    return next
  }
  return {
    start: () => void send('start').catch(() => undefined),
    pause: () => void send('pause').catch(() => undefined),
    resume: () => void send('resume').catch(() => undefined),
    stop: async () => (await send<{ durationMs: number }>('stop')).durationMs,
  }
}

function describe(m: Monitor): string {
  return `${m.name}: ${m.width} x ${m.height} px at ${m.x}, ${m.y}${m.primary ? ' (main)' : ''}`
}

/** The section the Display panel shows under its list. */
export function nativeSection(): HTMLElement {
  const input = h('input', { 'data-desktop-native-switch': '', 'aria-label': 'Record this display directly' }) as HTMLInputElement
  const hint = h('span', { class: 'desktop-native-hint', 'data-desktop-native-hint': '' })
  const select = h('select', { 'data-desktop-native-monitor': '', 'aria-label': 'Display to record directly' }) as HTMLSelectElement
  const status = h('p', { class: 'desktop-native-status', 'data-desktop-native-status': '', 'aria-live': 'polite' })
  const root = h('div', { class: 'desktop-native', 'data-desktop-native': 'unknown' },
    h('div', { class: 'desktop-native-row' }, h('div', { class: 'desktop-native-label' }, h('strong', {}, 'Record this display directly'), hint), toggle(input)),
    select, status)
  input.addEventListener('change', () => void choose({ enabled: input.checked }))
  select.addEventListener('change', () => void choose({ monitor: select.value || null }))
  const draw = (): void => {
    const state = !view ? 'unknown' : view.available ? (view.enabled ? 'on' : 'off') : 'unavailable'
    if (root.dataset['desktopNative'] !== state) root.dataset['desktopNative'] = state
    const on = view?.available && view.enabled
    if (input.checked !== Boolean(on)) input.checked = Boolean(on)
    input.disabled = !view?.available
    select.disabled = !on
    const wanted = (view?.monitors ?? []).map((m) => m.id).join('|')
    if (select.dataset['list'] !== wanted) {
      select.dataset['list'] = wanted
      select.replaceChildren(h('option', { value: '' }, 'Main display'), ...(view?.monitors ?? []).map((m) => h('option', { value: m.id }, describe(m))))
    }
    const picked = view?.monitor ?? ''
    if (select.value !== picked) select.value = picked
    const text = !view ? '' : view.available
      ? 'FormREC records the chosen display itself with FFmpeg, with no screen picker.'
      : view.reason
    if (hint.textContent !== text) hint.textContent = text
    const say = failure || (!view ? '' : view.available && !view.enabled ? 'The browser or system picker is used.' : view.available ? 'Recorded on this computer: other windows on that display are in the picture.' : 'The system picker applies.')
    if (status.textContent !== say) status.textContent = say
  }
  // A panel is built before it is added; it stops listening once it has been in the page and left it.
  let attached = false
  const redraw = (): void => {
    if (root.isConnected) attached = true
    else if (attached) return void listeners.delete(redraw)
    draw()
  }
  listeners.add(redraw)
  draw()
  void loadNative()
  return root
}

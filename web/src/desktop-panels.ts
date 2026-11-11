/**
 * The studio's Display and Distractions panels (R1-10, R1-50, R1-51), drawn by the desktop feature's studio plugins.
 *
 * Display: FormRec's own picker. It lists the displays with their names, sizes and positions (the desktop shell's
 * monitor list, or the browser's Window Management API after the person allows it), the person picks one, and the
 * capture is asked for monitors (desktop-display.ts `withChosenDisplay`). No web engine lets a page preselect a
 * display, so once the system's screen picker has been answered the captured picture is compared with the chosen
 * display and the panel says when it is another one (`judgeCapture`). "Preview" takes one frame of whichever display
 * the person answers with and keeps it as that display's thumbnail.
 *
 * Distractions: switches for hiding desktop icons (and, on macOS, the menu bar and Dock) and for Do not disturb. The
 * desktop app's shell applies them around the take; in a browser tab the server does (POST /api/desktop/distractions).
 *
 * Every row exists from the first frame at a reserved size; text and attributes change in place.
 */
import { h } from './dom.js'
import { icon, toggle } from './view-kit.js'
import { inDesktop, invoke } from './desktop-logic.js'
import { nativeSection } from './desktop-native.js'
import {
  browserDisplays, capturedCandidates, describeDisplay, describePlace, findDisplay, judgeCapture, shellDisplays, withChosenDisplay,
  type DisplayInfo, type ScreenLike, type Verdict,
} from './desktop-display.js'

export interface Prefs { display: string | null; hideSystemUi: boolean; quiet: boolean }

export interface Host {
  prefs(): Prefs | undefined
  update(patch: Partial<Prefs>): Promise<void>
  api<T>(method: string, url: string, body?: unknown): Promise<T | undefined>
}

/** What the system lets FormRec change, from the shell's `desktop_ready` or the server's GET /api/desktop/distractions. */
export interface Capabilities {
  hideChanges: string[]
  hideGuidance: string
  quietChanges: string[]
  quietGuidance: string
  quietSetup?: string
  active: { hide: string[]; quiet: string[] }
}

let host: Host | undefined
let displays: DisplayInfo[] = []
let source: 'shell' | 'browser' | 'none' = 'none'
let verdict: Verdict | undefined
let caps: Capabilities | undefined
let note = ''
const thumbs = new Map<string, string>()
const redraws = new Set<() => void>()

export function setHost(next: Host): void {
  host = next
}

function redraw(): void {
  for (const fn of [...redraws]) fn()
}

/** Draws now and on every redraw, until the panel has been in the page and left it (a panel is built before it is added). */
function live(fn: () => void, root: HTMLElement): void {
  let attached = false
  const run = () => {
    if (root.isConnected) attached = true
    else if (attached) return void redraws.delete(run)
    fn()
  }
  redraws.add(run)
  run()
}

export function chosenDisplay(): DisplayInfo | undefined {
  return findDisplay(displays, host?.prefs()?.display)
}

export function setCapabilities(next: Capabilities | undefined): void {
  caps = next
  redraw()
}

/** The shell says what it has changed right now (empty when the take is over and everything is back). */
export function setActive(active: unknown): void {
  const a = (active ?? {}) as Record<string, unknown>
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string').slice(0, 20) : [])
  if (caps) setCapabilities({ ...caps, active: { hide: names(a.hide), quiet: names(a.quiet) } })
}

// ---------- reading the displays ----------

interface ScreenDetailsLike { screens: ScreenLike[] }

/** `quietly`: only when the person already allowed it, so opening the studio never raises a permission prompt. */
async function fromBrowser(quietly: boolean): Promise<DisplayInfo[] | undefined> {
  const ask = (window as unknown as { getScreenDetails?: () => Promise<ScreenDetailsLike> }).getScreenDetails
  if (typeof ask !== 'function') return undefined
  try {
    if (quietly) {
      const state = await navigator.permissions.query({ name: 'window-management' as PermissionName })
      if (state.state !== 'granted') return undefined
    }
    return browserDisplays((await ask.call(window)).screens)
  } catch {
    return undefined
  }
}

/** Reads the displays now: the shell's list in the app; in a browser the Window Management API, which asks once. */
export async function loadDisplays(quietly = false): Promise<void> {
  if (inDesktop()) {
    displays = shellDisplays(await invoke<unknown>('desktop_displays'))
    source = 'shell'
    note = displays.length ? '' : 'The app could not list the displays.'
  } else {
    const list = await fromBrowser(quietly)
    if (list?.length) {
      displays = list
      source = 'browser'
      note = ''
    } else {
      note = typeof (window as unknown as { getScreenDetails?: unknown }).getScreenDetails === 'function'
        ? 'Allow FormRec to see your displays to list them here.'
        : 'This browser cannot list displays. Pick the screen in the browser\'s own picker when you start; FormRec then tells you which one it captured.'
    }
  }
  if (displays.length && host) {
    await host.api('PUT', '/api/desktop/displays', { formrec: 1, source, displays })
    const prefs = host.prefs()
    if (prefs?.display && !findDisplay(displays, prefs.display)) note = 'The display you picked is not connected; the main display is used.'
  }
  redraw()
}

async function pick(id: string | null): Promise<void> {
  verdict = undefined
  await host?.update({ display: id })
  redraw()
}

// ---------- the studio hooks ----------

/** getDisplayMedia's options with the chosen display's hints (monitors only). */
export function displayOptionsHook(options: Record<string, unknown>): Record<string, unknown> {
  return withChosenDisplay(options, chosenDisplay())
}

/** After the capture: is it the display that was chosen? Says so in the panel and, when it is not, in a notification. */
export function screenHook(stream: MediaStream): MediaStream {
  const chosen = chosenDisplay()
  const track = stream.getVideoTracks()[0]
  if (!chosen || !track) return stream
  const s = track.getSettings() as MediaTrackSettings & { displaySurface?: string }
  verdict = judgeCapture(chosen, { width: s.width, height: s.height, displaySurface: s.displaySurface }, displays)
  if (verdict.kind === 'other' || verdict.kind === 'not-a-screen') {
    window.dispatchEvent(new CustomEvent('formrec:notify', { detail: { title: 'FormRec', body: verdict.say } }))
  }
  redraw()
  return stream
}

/** One frame of whichever display the person answers the picker with, kept as that display's thumbnail. */
async function preview(): Promise<void> {
  note = 'Choose a screen in the picker; FormRec takes one picture and stops.'
  redraw()
  let stream: MediaStream | undefined
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'monitor' }, audio: false, monitorTypeSurfaces: 'include' } as DisplayMediaStreamOptions)
    const video = h('video', { muted: true, playsinline: true }) as HTMLVideoElement
    video.srcObject = stream
    await video.play()
    const canvas = h('canvas', { width: '160', height: '90' }) as HTMLCanvasElement
    const g = canvas.getContext('2d')
    const { videoWidth: w, videoHeight: ht } = video
    if (!g || !w || !ht) throw new Error('no picture')
    const k = Math.min(160 / w, 90 / ht)
    g.fillStyle = '#000'
    g.fillRect(0, 0, 160, 90)
    g.drawImage(video, (160 - w * k) / 2, (90 - ht * k) / 2, w * k, ht * k)
    const found = capturedCandidates({ width: w, height: ht }, displays)
    if (found.length === 1 && found[0]) {
      thumbs.set(found[0].id, canvas.toDataURL('image/jpeg', 0.6))
      note = `That was ${found[0].name}.`
    } else {
      note = found.length > 1 ? `That is one of ${found.length} displays of the same shape; FormRec cannot tell which.` : 'That picture matches none of the listed displays.'
    }
  } catch {
    note = 'No picture was taken.'
  } finally {
    stream?.getTracks().forEach((t) => t.stop())
  }
  redraw()
}

// ---------- the Display panel ----------

function rowFor(d: DisplayInfo): HTMLElement {
  const thumb = h('span', { class: 'desktop-display-thumb', 'data-desktop-thumb': '' })
  const name = h('strong', { 'data-desktop-display-name': '' })
  const where = h('span', { class: 'desktop-display-where', 'data-desktop-display-where': '' })
  const row = h('button', { class: 'desktop-display-row', type: 'button', 'data-desktop-display': d.id, 'aria-pressed': 'false', onclick: () => void pick(d.id) }, thumb, h('span', { class: 'desktop-display-text' }, name, where))
  return row
}

function fillRow(row: HTMLElement, d: DisplayInfo, chosen: boolean): void {
  const set = (sel: string, text: string) => {
    const el = row.querySelector<HTMLElement>(sel)
    if (el && el.textContent !== text) el.textContent = text
  }
  set('[data-desktop-display-name]', describeDisplay(d))
  set('[data-desktop-display-where]', `${d.width} x ${d.height} px ${describePlace(d)}`)
  row.setAttribute('aria-pressed', chosen ? 'true' : 'false')
  const thumb = row.querySelector<HTMLElement>('[data-desktop-thumb]')
  const url = thumbs.get(d.id)
  if (thumb && thumb.dataset.src !== (url ?? '')) {
    thumb.dataset.src = url ?? ''
    thumb.style.backgroundImage = url ? `url("${url}")` : ''
  }
}

export function displayPanel(): HTMLElement {
  const list = h('div', { class: 'desktop-display-list', 'data-desktop-displays': '', role: 'group', 'aria-label': 'Displays' })
  const main = h('button', { class: 'desktop-display-row', type: 'button', 'data-desktop-display': '', 'aria-pressed': 'true', onclick: () => void pick(null) },
    h('span', { class: 'desktop-display-thumb' }),
    h('span', { class: 'desktop-display-text' }, h('strong', {}, 'Main display'), h('span', { class: 'desktop-display-where' }, 'Used when none is picked')))
  const status = h('p', { class: 'desktop-display-status', 'data-desktop-display-status': '', 'aria-live': 'polite' })
  const refresh = h('button', { class: 'btn btn-ghost', type: 'button', 'data-desktop-display-refresh': '', onclick: () => void loadDisplays(false) }, icon('refresh', 14), 'Refresh')
  const prev = h('button', { class: 'btn btn-ghost', type: 'button', 'data-desktop-display-preview': '', onclick: () => void preview() }, icon('screen', 14), 'Preview')
  const rows = new Map<string, HTMLElement>()
  const root = h('section', { class: 'rv-panel', 'data-desktop-panel': 'display' },
    h('header', { class: 'rv-panel-head' }, icon('screen', 14), h('span', { class: 'rv-panel-title' }, 'Display')),
    h('div', { class: 'rv-panel-body' }, list, status, h('div', { class: 'desktop-panel-actions' }, refresh, prev), nativeSection()))
  list.append(main)
  live(() => {
    const chosen = chosenDisplay()
    main.setAttribute('aria-pressed', chosen ? 'false' : 'true')
    for (const [id, row] of rows) if (!displays.some((d) => d.id === id)) { row.remove(); rows.delete(id) }
    for (const d of displays) {
      let row = rows.get(d.id)
      if (!row) { row = rowFor(d); rows.set(d.id, row); list.append(row) }
      fillRow(row, d, chosen?.id === d.id)
    }
    const text = chosen && verdict ? verdict.say : note
    if (status.textContent !== text) status.textContent = text
    status.dataset.verdict = verdict?.kind ?? ''
  }, root)
  if (!displays.length) void loadDisplays(true)
  return root
}

// ---------- the Distractions panel ----------

function switchRow(key: 'hideSystemUi' | 'quiet', label: string, what: string): { el: HTMLElement; sync(): void } {
  const input = h('input', { 'data-desktop-distraction': key, 'aria-label': label }) as HTMLInputElement
  input.addEventListener('change', () => void host?.update({ [key]: input.checked }))
  const hint = h('span', { class: 'desktop-distraction-hint', 'data-desktop-distraction-hint': key })
  const more = h('span', { class: 'desktop-distraction-more', 'data-desktop-distraction-more': key })
  const el = h('div', { class: 'desktop-distraction', 'data-desktop-distraction-row': key },
    h('div', { class: 'desktop-distraction-label' }, h('strong', {}, label), hint, more), toggle(input))
  return {
    el,
    sync() {
      const on = Boolean(host?.prefs()?.[key])
      if (input.checked !== on) input.checked = on
      const changes = key === 'hideSystemUi' ? caps?.hideChanges : caps?.quietChanges
      const guidance = key === 'hideSystemUi' ? caps?.hideGuidance : caps?.quietGuidance
      const text = changes?.length ? `FormRec changes ${changes.join(', ')} for the take and puts it back after.` : caps ? what : ''
      if (hint.textContent !== text) hint.textContent = text
      const more2 = changes?.length ? '' : (guidance ?? '')
      if (more.textContent !== more2) more.textContent = more2
    },
  }
}

export function distractionPanel(): HTMLElement {
  const hide = switchRow('hideSystemUi', 'Hide desktop icons', 'Nothing FormRec may change here; the steps are below.')
  const quiet = switchRow('quiet', 'Do not disturb', 'Nothing FormRec may change here; the steps are below.')
  const setup = h('button', { class: 'btn btn-ghost', type: 'button', 'data-desktop-quiet-setup': '', 'data-empty': '', onclick: () => void openSetup() }, icon('external', 14), '')
  const status = h('p', { class: 'desktop-distraction-status', 'data-desktop-distraction-status': '', 'aria-live': 'polite' })
  const root = h('section', { class: 'rv-panel', 'data-desktop-panel': 'distractions' },
    h('header', { class: 'rv-panel-head' }, icon('shield', 14), h('span', { class: 'rv-panel-title' }, 'Distractions')),
    h('div', { class: 'rv-panel-body' }, hide.el, quiet.el, status, h('div', { class: 'desktop-panel-actions' }, setup)))
  live(() => {
    hide.sync()
    quiet.sync()
    const label = caps?.quietSetup ?? ''
    setup.toggleAttribute('data-empty', !label)
    const span = setup.lastChild
    if (span && span.textContent !== label) span.textContent = label
    const active = [...(caps?.active.hide ?? []), ...(caps?.active.quiet ?? [])]
    const text = active.length ? `Changed now: ${active.join(', ')}.` : ''
    if (status.textContent !== text) status.textContent = text
  }, root)
  return root
}

async function openSetup(): Promise<void> {
  if (inDesktop()) await invoke('desktop_quiet_setup')
  else await host?.api('POST', '/api/desktop/distractions/setup', {})
}

/** In a browser tab the server tidies the desktop: around a take, apply on recording and restore when it ends. */
export async function serverTidy(state: 'recording' | 'paused' | 'stopped' | 'saved'): Promise<void> {
  if (!host || inDesktop()) return
  const prefs = host.prefs()
  if (state === 'recording' && (prefs?.hideSystemUi || prefs?.quiet)) {
    const status = await host.api<{ active: Capabilities['active'] }>('POST', '/api/desktop/distractions/apply', { hide: prefs.hideSystemUi, quiet: prefs.quiet })
    if (status && caps) setCapabilities({ ...caps, active: status.active })
  } else if (state === 'stopped' || state === 'saved') {
    const status = await host.api<{ active: Capabilities['active'] }>('POST', '/api/desktop/distractions/restore', {})
    if (status && caps) setCapabilities({ ...caps, active: status.active })
  }
}

interface ServerView { hide: { changes: string[]; guidance: string }; quiet: { changes: string[]; guidance: string; setup?: string }; active: Capabilities['active'] }

/** Browser tab: what this computer allows, from the server. */
export async function loadServerCapabilities(): Promise<void> {
  const view = await host?.api<ServerView>('GET', '/api/desktop/distractions')
  if (!view) return
  setCapabilities({
    hideChanges: view.hide.changes, hideGuidance: view.hide.guidance,
    quietChanges: view.quiet.changes, quietGuidance: view.quiet.guidance,
    ...(view.quiet.setup ? { quietSetup: view.quiet.setup } : {}),
    active: view.active,
  })
}

export { redraw as redrawPanels }

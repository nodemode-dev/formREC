/**
 * The desktop feature's client side. In the FormRec app's main window it:
 * - reports the studio's take state to the shell (`desktop_state`), which opens the camera bubble, the floating
 *   controls and the overlay over every app, starts the click hook, and tidies and quiets the desktop;
 * - takes controls from the shell (the floating toolbar, global shortcuts, the tray) as
 *   `window.formrecDesktop.control(action)`, and hands each to the studio: the command `studio.<action>` when the
 *   studio registered one (./registry.ts commands), else a `formrec:desktop-control` event on window
 *   ({ detail: { action } }, action one of desktop-logic.ts CONTROL_ACTIONS) for the studio to listen to;
 * - opens formrec:// links and files the shell received (`window.formrecDesktop.link`), resolved by the documents
 *   feature's parser (GET /api/documents/deeplink?url=); a file becomes a `formrec:open-file` event for documents;
 * - shows `formrec:notify` events ({ detail: { title, body } }) as native notifications;
 * - saves the take's click log with the recording once the studio says it is saved;
 * - adds Settings, Desktop app: the floating windows, the display, shortcuts, the desktop tidy and quiet, and the
 *   `formrec` command.
 * In a browser the section still draws (so nothing moves) and says the settings apply in the desktop app.
 */
import { token } from '../api.js'
import { h } from '../dom.js'
import { toggle } from '../view-kit.js'
import { glyph } from '../desktop-icons.js'
import { CONTROL_ACTIONS, inDesktop, invoke, isControl, normalizeShortcut, readResolved, TakeClock, type ControlAction, type TakeState } from '../desktop-logic.js'
import { commands, settingsSections, studioPlugins } from './registry.js'
import { nativeRecorder, nativeWanted } from '../desktop-native.js'
import { libraryDialog } from '../library-dialog.js'
import { unsavedRecording } from '../studio-control.js'
import { displayOptionsHook, displayPanel, distractionPanel, loadServerCapabilities, redrawPanels, screenHook, serverTidy, setActive, setCapabilities, setHost } from '../desktop-panels.js'

interface Settings {
  formrec: 1
  shortcuts: Record<string, string>
  bubble: boolean
  controls: boolean
  highlightClicks: boolean
  logClicks: boolean
  zoomOnClicks: boolean
  display: string | null
  hideSystemUi: boolean
  quiet: boolean
}

interface Ready {
  links: string[]; os: string; clicks: boolean
  hideGuidance: string; quietGuidance: string; hideSteps: string[]; quietSteps: string[]
  quietSetup?: string | null; recovered?: string[]
}

interface Display { id: string; name: string; width: number; height: number; scale: number; primary: boolean }

const SHORTCUT_ROWS: [string, string][] = [
  ['start-stop', 'Start or stop'],
  ['toggle-pause', 'Pause or resume'],
  ['restart', 'Restart'],
  ['cancel', 'Cancel'],
  ['draw', 'Draw'],
  ['confetti', 'Confetti'],
]

async function api<T>(method: string, url: string, body?: unknown): Promise<T | undefined> {
  try {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return res.ok ? ((await res.json()) as T) : undefined
  } catch {
    return undefined
  }
}

let settings: Settings | undefined
const clock = new TakeClock()
let mode = 'screen'

async function configure(): Promise<string[]> {
  if (!settings) return []
  return (await invoke<string[]>('desktop_configure', { config: settings })) ?? []
}

function notify(title: string, body: string): void {
  window.dispatchEvent(new CustomEvent('formrec:notify', { detail: { title, body } }))
}

/** A control from the shell, to the studio: its command when it registered one, else the event it listens to. */
export function control(action: ControlAction): void {
  const command = commands.all().find((c) => c.id === `studio.${action}`)
  if (command) {
    void command.run()
    return
  }
  window.dispatchEvent(new CustomEvent('formrec:desktop-control', { detail: { action } }))
}

/** A link the shell received, read by the one parser there is (the documents feature's, GET /api/documents/deeplink). */
async function openLink(link: string): Promise<void> {
  const result = readResolved(await api<unknown>('GET', `/api/documents/deeplink?url=${encodeURIComponent(link)}`))
  if ('hash' in result) {
    location.hash = result.hash
  } else if ('open' in result) {
    // Importing a package or a video is the documents feature's: web/src/features/documents.ts listens for this,
    // opens the file (POST /api/documents/open) and shows the new recording in the player.
    window.dispatchEvent(new CustomEvent('formrec:open-file', { detail: { path: result.open } }))
  } else {
    notify('FormREC could not open the link', result.error)
  }
}

function quick(next: string): void {
  if (!['screen', 'camera', 'audio'].includes(next)) return
  location.hash = `#/record?mode=${next}`
  // The studio is drawn on hashchange; start once it has been.
  window.addEventListener('hashchange', () => requestAnimationFrame(() => requestAnimationFrame(() => control('start'))), { once: true })
}

async function report(state: TakeState, savedId?: string): Promise<void> {
  clock.set(state)
  await invoke('desktop_state', { take: { state, mode, elapsedMs: clock.elapsed() } })
  if (state === 'saved' && savedId) {
    const log = await invoke<unknown>('desktop_take_clicks')
    if (log) await api('PUT', `/api/desktop/recordings/${encodeURIComponent(savedId)}/clicks`, log)
  }
}

/** The shell holds every close and quit (src-tauri/src/close_guard.rs) until this page answers close or stay. */
function guardClose(): void {
  let asking = false
  const dialog = libraryDialog()
  window.addEventListener('formrec:close-requested', () => {
    if (asking) return
    const unsaved = unsavedRecording()
    if (!unsaved) { void invoke('close_guard', { action: 'close' }); return }
    asking = true
    void invoke('close_guard', { action: 'ask' })
    if (!dialog.el.isConnected) document.body.append(dialog.el)
    void dialog.ask({ title: unsaved.title, intro: unsaved.intro, ok: 'Close', cancel: unsaved.stay, danger: true })
      .then((close) => invoke('close_guard', { action: close ? 'close' : 'stay' }))
      .finally(() => { asking = false })
  })
  void invoke('close_guard', { action: 'ready' })
}

function wireShell(): void {
  ;(window as unknown as { formrecDesktop: unknown }).formrecDesktop = {
    control: (action: unknown) => { if (isControl(action)) control(action) },
    link: (link: unknown) => { if (typeof link === 'string') void openLink(link) },
    quick: (m: unknown) => { if (typeof m === 'string') quick(m) },
    tidy: (active: unknown) => setActive(active),
  }
  window.addEventListener('formrec:notify', (event) => {
    const detail = (event as CustomEvent<{ title?: unknown; body?: unknown }>).detail ?? {}
    const title = typeof detail.title === 'string' ? detail.title : 'FormREC'
    const body = typeof detail.body === 'string' ? detail.body : ''
    if (inDesktop()) void invoke('desktop_notify', { title, body })
    else if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body })
  })
  if (!inDesktop()) return
  guardClose()
  void (async () => {
    const ready = await invoke<Ready>('desktop_ready')
    settings = await api<Settings>('GET', '/api/desktop/settings')
    await configure()
    fillSettings(ready)
    if (ready) {
      setCapabilities({
        hideChanges: ready.hideSteps, hideGuidance: ready.hideGuidance,
        quietChanges: ready.quietSteps, quietGuidance: ready.quietGuidance,
        ...(ready.quietSetup ? { quietSetup: ready.quietSetup } : {}),
        active: { hide: [], quiet: [] },
      })
      if (ready.recovered?.length) notify('FormREC', `A take did not end properly. Put back: ${ready.recovered.join(', ')}.`)
    }
    for (const link of ready?.links ?? []) await openLink(link)
  })()
}

setHost({
  prefs: () => settings,
  async update(patch) {
    settings ??= await api<Settings>('GET', '/api/desktop/settings')
    if (!settings) return
    settings = { ...settings, ...patch }
    await save()
    redrawPanels()
  },
  api,
})

studioPlugins.add({
  id: 'desktop',
  order: 900,
  onState(state, ctx, savedId) {
    mode = ctx.mode
    if (inDesktop()) void report(state, savedId)
    else void serverTidy(state)
  },
})

// The studio's Display picker and Distractions panel (web/src/desktop-panels.ts).
studioPlugins.add({
  id: 'desktop-display',
  order: 890,
  panel: () => displayPanel(),
  nativeScreen: () => nativeWanted(),
  nativeRecorder: (_ctx, sessionId) => nativeRecorder(sessionId, (message) => notify('FormREC', message)),
  displayOptions: (options) => displayOptionsHook(options),
  screen: (stream) => screenHook(stream),
})
studioPlugins.add({ id: 'desktop-distractions', order: 895, panel: () => distractionPanel() })

for (const [action, label] of SHORTCUT_ROWS) {
  if (!(CONTROL_ACTIONS as readonly string[]).includes(action)) continue
  commands.add({ id: `desktop.${action}`, label: `Desktop: ${label}`, run: () => void invoke('desktop_control', { action }) })
}

// Settings, Desktop app. Every row exists from the first frame; values are filled in place.

const rowsRoot = h('div', { class: 'rv', 'data-desktop-settings': '' })

function row(label: string, hint: string, control: HTMLElement, key: string): HTMLElement {
  return h('div', { class: 'settings-row', 'data-desktop-row': key },
    h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', { 'data-desktop-hint': key }, hint)), control)
}

function switchFor(key: keyof Settings): HTMLElement {
  const input = h('input', { 'data-desktop-pref': key, 'aria-label': key }) as HTMLInputElement
  input.addEventListener('change', () => {
    if (!settings) return
    ;(settings as unknown as Record<string, unknown>)[key] = input.checked
    void save()
  })
  return toggle(input)
}

async function save(): Promise<void> {
  if (!settings) return
  const saved = await api<Settings>('PUT', '/api/desktop/settings', settings)
  const status = rowsRoot.querySelector<HTMLElement>('[data-desktop-status]')
  if (!saved) {
    if (status) status.textContent = 'Not saved: check the shortcuts (each different, for example Alt+Shift+L).'
    return
  }
  settings = saved
  redrawPanels()
  const failed = await configure()
  if (status) status.textContent = failed.length ? `Taken by another app: ${failed.join(', ')}.` : 'Saved.'
}

function render(): HTMLElement {
  const display = h('select', { 'data-desktop-pref': 'display', 'aria-label': 'Display' }, h('option', { value: '' }, 'Main display')) as HTMLSelectElement
  display.addEventListener('change', () => {
    if (!settings) return
    settings.display = display.value || null
    void save()
  })
  const shortcutInputs = SHORTCUT_ROWS.map(([action, label]) => {
    const input = h('input', { type: 'text', class: 'mono', spellcheck: 'false', 'data-desktop-shortcut': action, 'aria-label': label, placeholder: 'None' }) as HTMLInputElement
    input.addEventListener('change', () => {
      const tidy = normalizeShortcut(input.value)
      input.setAttribute('aria-invalid', tidy === null ? 'true' : 'false')
      if (tidy === null || !settings) return
      input.value = tidy
      settings.shortcuts = { ...settings.shortcuts, [action]: tidy }
      void save()
    })
    return h('label', { class: 'desktop-shortcut' }, h('span', {}, label), input)
  })
  const install = h('button', { class: 'btn', type: 'button', 'data-desktop-install': '', disabled: !inDesktop() }, glyph('desktop', 14), 'Install the formrec command')
  install.addEventListener('click', () => void (async () => {
    const out = rowsRoot.querySelector<HTMLElement>('[data-desktop-hint="cli"]')
    const done = await invoke<{ path: string; onPath: boolean }>('desktop_install_cli')
    if (out) out.textContent = done ? `Installed at ${done.path}.${done.onPath ? '' : ' Add its folder to PATH to type formrec anywhere.'}` : 'Could not install the command.'
  })())
  const test = h('button', { class: 'btn btn-ghost', type: 'button', 'data-desktop-test-notify': '' }, 'Test')
  test.addEventListener('click', () => notify('FormREC', 'Notifications from FormREC look like this.'))
  rowsRoot.replaceChildren(
    h('p', { class: 'desktop-note', 'data-desktop-where': '' }, inDesktop() ? 'While a screen take records, FormREC floats these over every app.' : 'These apply in the FormREC desktop app; this browser tab cannot float windows over other apps.'),
    h('div', { class: 'settings-group' },
      row('Camera bubble', 'Your camera over every app during screen takes. Drag it anywhere; double-click it to fill the screen.', switchFor('bubble'), 'bubble'),
      row('Recording controls', 'A small toolbar with the timer, pause, stop, restart, cancel and draw. Left out of the video on macOS and Windows.', switchFor('controls'), 'controls'),
      row('Highlight clicks', 'A ripple where each click lands, in any app (macOS and Windows).', switchFor('highlightClicks'), 'highlightClicks'),
      row('Keep a click log', 'Saved with the recording as ripples the editor can show, hide or zoom to later.', switchFor('logClicks'), 'logClicks'),
      row('Zoom to clicks', 'With the click log: the saved recording also zooms in where the clicks are (change it in the editor).', switchFor('zoomOnClicks'), 'zoomOnClicks'),
      row('Display', 'The display the studio\'s Display panel captures, and where the overlay and toolbar go. The system\'s screen picker still asks; FormREC tells you if you answered with another display.', display, 'display'),
    ),
    h('div', { class: 'settings-group', 'data-desktop-group': 'tidy' },
      row('Hide desktop clutter', '', switchFor('hideSystemUi'), 'hide'),
      row('Do not disturb', '', switchFor('quiet'), 'quiet'),
    ),
    h('div', { class: 'settings-group desktop-shortcuts', 'data-desktop-group': 'shortcuts' },
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Shortcuts'), h('span', {}, 'Work in every app while FormREC runs. Modifiers and a key, for example Alt+Shift+L.'))),
      h('div', { class: 'desktop-shortcut-grid' }, ...shortcutInputs),
    ),
    h('div', { class: 'settings-group' },
      row('Command line', 'formrec-desktop mcp and formrec-desktop cli work from the installed app.', install, 'cli'),
      row('Notifications', 'FormREC tells you when a recording is saved or shared.', test, 'notify'),
    ),
    h('p', { class: 'desktop-note', 'data-desktop-status': '', 'aria-live': 'polite' }, ''),
  )
  return rowsRoot
}

function setHint(key: string, text: string): void {
  const el = rowsRoot.querySelector<HTMLElement>(`[data-desktop-hint="${key}"]`)
  if (el && el.textContent !== text) el.textContent = text
}

/** Puts the saved values and what this computer allows into the rows drawn by render(). */
function fillSettings(ready: Ready | undefined): void {
  if (settings) {
    for (const input of rowsRoot.querySelectorAll<HTMLInputElement>('input[data-desktop-pref]')) {
      input.checked = Boolean((settings as unknown as Record<string, unknown>)[input.dataset.desktopPref ?? ''])
    }
    for (const input of rowsRoot.querySelectorAll<HTMLInputElement>('input[data-desktop-shortcut]')) {
      input.value = settings.shortcuts[input.dataset.desktopShortcut ?? ''] ?? ''
    }
  }
  if (ready) {
    const can = (steps: string[]) => (steps.length ? `FormREC changes ${steps.join(', ')} for the take and puts them back after. ` : '')
    setHint('hide', can(ready.hideSteps) + ready.hideGuidance)
    setHint('quiet', can(ready.quietSteps) + ready.quietGuidance)
    if (!ready.clicks) setHint('highlightClicks', 'This system does not let apps see clicks in other apps; the studio page highlights clicks in FormREC only.')
  }
  void invoke<Display[]>('desktop_displays').then((list) => {
    const select = rowsRoot.querySelector<HTMLSelectElement>('select[data-desktop-pref="display"]')
    if (!select || !list) return
    for (const d of list) {
      const label = `${d.name}, ${Math.round(d.width / d.scale)} x ${Math.round(d.height / d.scale)}${d.primary ? ' (main)' : ''}`
      // The picker stores a display's id (position and size): two identical monitors can share a name.
      select.append(h('option', { value: d.id }, label))
    }
    // Settings saved before the picker hold a name.
    select.value = list.find((d) => d.id === settings?.display || d.name === settings?.display)?.id ?? ''
  })
}

settingsSections.add({ id: 'desktop', title: 'Desktop app', order: 800, icon: () => glyph('desktop', 16), render })

wireShell()
if (!inDesktop()) {
  // A browser shows the saved values too, read only in effect: the shell is what uses them.
  void api<Settings>('GET', '/api/desktop/settings').then((s) => {
    settings = s
    fillSettings(undefined)
    redrawPanels()
  })
  void loadServerCapabilities()
}

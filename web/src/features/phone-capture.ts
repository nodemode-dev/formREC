/**
 * Phone capture in the studio (issue #7): the Phone panel picks a phone as the take's picture, in place of this
 * computer's screen, and the studio records it the way it records the desktop feature's native display (the
 * nativeScreen and nativeRecorder slots of ./registry.ts): no screen picker, and the server or the desktop app's
 * shell records the phone. Sources:
 * - an iPhone or iPad on USB (macOS, the FormRec app): the shell records it through AVFoundation after opting in to
 *   CoreMediaIO's screen capture devices (src-tauri/src/phone.rs) into the capture folder the server named;
 * - an Android phone or emulator over adb, on USB or Wi-Fi, with show taps and an optional clean status bar;
 * - a booted iOS Simulator; the AirPlay mirror window on a Mac;
 * - a recording made on the phone, played on the stage while the person narrates.
 * The picture is used when the layout records the screen with Capture set to Entire screen. Also here: "Import a
 * phone recording" (the library's importer) and the Phone layouts action on a recording with a phone picture.
 *
 * The panel's parts exist from its first frame (web/styles/phone-capture.css reserves their room); lists and text
 * change in place.
 */
import { authHeaders, token } from '../api.js'
import { h } from '../dom.js'
import { icon, toggle } from '../view-kit.js'
import { inDesktop, invoke } from '../desktop-logic.js'
import { uploadVideo } from '../library-model.js'
import { clockText, missingNotes, sourceOptions, stillOffered, touchNote, type ServerSources, type ShellView, type SourceOption } from '../phone-capture-logic.js'
import { recordingActions, studioPlugins, type NativeScreenRecorder } from './registry.js'
import { debounce, DEBOUNCE_MS } from '../studio-devices.js'
import { watchUnsaved } from '../studio-control.js'

interface ShellReply<T> { ok: boolean; error?: string; value?: T }
interface FileChoice { id: string; name: string; durationMs?: number }

let server: ServerSources | undefined
let shell: ShellView = { desktop: inDesktop(), mac: /Mac/i.test(navigator.platform || navigator.userAgent), devices: [] }
let options: SourceOption[] = []
let chosen: string | undefined
let showTaps = true
let demoMode = false
let file: FileChoice | undefined
let note = ''
let loading: Promise<void> | undefined
const listeners = new Set<() => void>()
/** The stage's player for a phone recording (one per studio view). */
let stageVideo: HTMLVideoElement | undefined

function changed(): void {
  for (const fn of [...listeners]) fn()
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const raw = body instanceof Blob
  const res = await fetch(url, {
    method,
    headers: { ...authHeaders(), ...(body === undefined || raw ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  })
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? res.statusText)
  return json
}

async function shellCall<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const reply = await invoke<ShellReply<T>>(cmd, args)
  if (!reply) throw new Error('the FormREC app did not answer')
  if (!reply.ok) throw new Error(reply.error ?? 'the FormREC app refused')
  return reply.value as T
}

/**
 * Whether the window's own camera list names each device the shell found (labels are there once the page has camera
 * permission). This answers, on a real phone, whether the web view sees an iPhone after the shell's CoreMediaIO
 * opt-in; the recording itself always goes through the shell.
 */
async function markSeen(devices: ShellView['devices']): Promise<ShellView['devices']> {
  if (!devices.length || !navigator.mediaDevices?.enumerateDevices) return devices
  const labels = new Set((await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[])).filter((d) => d.kind === 'videoinput').map((d) => d.label))
  return devices.map((d) => ({ ...d, seenByWindow: labels.has(d.name) }))
}

/** Ask the server and the shell what is plugged in. */
export function loadSources(again = false): Promise<void> {
  if (loading && !again) return loading
  loading = (async () => {
    const [s, devices] = await Promise.all([
      call<ServerSources>('GET', '/api/phone/sources').catch(() => undefined),
      inDesktop()
        ? invoke<ShellReply<{ mac: boolean; devices: ShellView['devices']; seenByWindow?: boolean }>>('phone_ios_devices').then((r) => r ?? { ok: false, error: 'this FormREC app has no iPhone capture' })
        : Promise.resolve(undefined),
    ])
    server = s
    if (devices) shell = { desktop: true, mac: devices.ok ? Boolean(devices.value?.mac) : shell.mac, devices: await markSeen(devices.value?.devices ?? []), ...(devices.ok ? {} : { error: devices.error }) }
    if (s) shell = { ...shell, mac: s.platform === 'darwin' }
    options = sourceOptions(server, shell)
    chosen = chosen === 'file' ? chosen : stillOffered(options, chosen)
    note = s ? '' : 'FormREC could not ask this computer for phones.'
    changed()
  })()
  return loading
}

const current = (): SourceOption | undefined => options.find((o) => o.key === chosen)

/** True when the take's picture is a phone (and a phone recording has been chosen when that is the source). */
export function phoneWanted(): boolean {
  const o = current()
  return Boolean(o && !o.blocked && (o.kind !== 'file' || file))
}

function sourceBody(o: SourceOption): Record<string, unknown> {
  if (o.kind === 'android') return { ...o.source, showTaps, demoMode }
  if (o.kind === 'file') return { kind: 'file', file: file!.id }
  return o.source
}

const PHONE_UNSAVED = { title: 'Close before the phone is saved?', intro: 'The phone\'s picture is saved once the take has stopped, so closing now loses it. The microphone and the camera so far wait in the Studio, under Takes, Unsaved takes.', stay: 'Go back' }

/** The take's phone recorder: the studio starts, pauses, resumes and stops it with the take. */
export function phoneRecorder(sessionId: string, onError: (message: string) => void): NativeScreenRecorder | undefined {
  const o = current()
  if (!o || !phoneWanted()) return undefined
  const body = { sessionId }
  let tail: Promise<unknown> = Promise.resolve()
  const step = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work)
    tail = next.catch((error: Error) => { onError(`The phone: ${error.message}`) })
    return next
  }
  const video = stageVideo
  let release: (() => void) | undefined
  return {
    start: () => void step(async () => {
      const started = await call<{ captureId: string }>('POST', '/api/phone/feed/start', { sessionId, source: sourceBody(o) })
      if (o.kind !== 'file') release = watchUnsaved(() => PHONE_UNSAVED)
      if (o.kind === 'ios-usb') {
        await shellCall('phone_ios_start', { device: o.key.slice(4), capture: started.captureId })
        await call('POST', '/api/phone/feed/begin', body)
      }
      if (o.kind === 'file' && video) { video.currentTime = 0; video.muted = true; await video.play() }
    }).catch(() => undefined),
    pause: () => void step(async () => {
      if (o.kind === 'ios-usb') await shellCall('phone_ios_pause')
      if (o.kind === 'file') video?.pause()
      await call('POST', '/api/phone/feed/pause', body)
    }).catch(() => undefined),
    resume: () => void step(async () => {
      if (o.kind === 'ios-usb') await shellCall('phone_ios_resume')
      if (o.kind === 'file' && video) await video.play()
      await call('POST', '/api/phone/feed/resume', body)
    }).catch(() => undefined),
    stop: () => step(async () => {
      if (o.kind === 'ios-usb') await shellCall('phone_ios_stop').catch((error: Error) => onError(`The phone: ${error.message}`))
      const played = o.kind === 'file' && video ? Math.round(video.currentTime * 1000) : undefined
      video?.pause()
      const done = await call<{ durationMs: number; notes: string[] }>('POST', '/api/phone/feed/stop', { ...body, ...(played !== undefined ? { durationMs: played } : {}) })
      if (done.notes.length) onError(done.notes.join(' '))
      return done.durationMs
    }).finally(() => release?.()),
  }
}

async function chooseFile(input: HTMLInputElement): Promise<void> {
  const picked = input.files?.[0]
  input.value = ''
  if (!picked) return
  note = `Sending ${picked.name} to FormREC...`
  changed()
  try {
    const got = await call<FileChoice>('POST', `/api/phone/files?name=${encodeURIComponent(picked.name)}`, picked)
    if (file) void call('DELETE', `/api/phone/files/${file.id}`).catch(() => undefined)
    file = { id: got.id, name: picked.name, ...(got.durationMs !== undefined ? { durationMs: got.durationMs } : {}) }
    chosen = 'file'
    note = ''
  } catch (error) {
    note = (error as Error).message
  }
  changed()
}

async function importRecording(input: HTMLInputElement): Promise<void> {
  const picked = input.files?.[0]
  input.value = ''
  if (!picked) return
  try {
    const rec = await uploadVideo(picked, (f) => { note = `Importing ${picked.name}: ${Math.round(f * 100)}%`; changed() })
    note = ''
    location.hash = `#/f/${encodeURIComponent(rec.id)}`
  } catch (error) {
    note = `The import did not work: ${(error as Error).message}`
  }
  changed()
}

/** The studio's Phone panel. */
export function phonePanel(signal?: AbortSignal): HTMLElement {
  const list = h('div', { class: 'phone-cap-list', role: 'radiogroup', 'aria-label': 'Phone to record', 'data-phone-cap-list': '' })
  const none = h('button', { type: 'button', role: 'radio', class: 'phone-cap-row', 'data-phone-cap-source': '', 'aria-checked': 'true' },
    h('strong', {}, 'This computer\'s screen'), h('span', {}, 'No phone: the studio records the screen as usual'))
  none.addEventListener('click', () => { chosen = undefined; changed() })
  const rows = new Map<string, HTMLButtonElement>()
  const tapsInput = h('input', { 'data-phone-cap-taps': '', 'aria-label': 'Show taps' }) as HTMLInputElement
  tapsInput.checked = showTaps
  tapsInput.addEventListener('change', () => { showTaps = tapsInput.checked; changed() })
  const demoInput = h('input', { 'data-phone-cap-demo': '', 'aria-label': 'Clean status bar' }) as HTMLInputElement
  demoInput.addEventListener('change', () => { demoMode = demoInput.checked; changed() })
  const androidOptions = h('div', { class: 'phone-cap-options', 'data-phone-cap-android': '' },
    h('label', { class: 'phone-cap-switch' }, toggle(tapsInput), h('span', {}, 'Show taps during the take')),
    h('label', { class: 'phone-cap-switch' }, toggle(demoInput), h('span', {}, 'Clean status bar (9:41, full battery and signal)')))
  const fileInput = h('input', { type: 'file', accept: 'video/*,.mov,.mp4,.webm', class: 'phone-cap-hidden', 'data-phone-cap-file': '' }) as HTMLInputElement
  fileInput.addEventListener('change', () => void chooseFile(fileInput))
  const importInput = h('input', { type: 'file', accept: 'video/*,.mov,.mp4,.webm', class: 'phone-cap-hidden', 'data-phone-cap-import-file': '' }) as HTMLInputElement
  importInput.addEventListener('change', () => void importRecording(importInput))
  const fileName = h('span', { class: 'phone-cap-file-name', 'data-phone-cap-file-name': '' })
  const fileRow = h('div', { class: 'phone-cap-file', 'data-phone-cap-file-row': '' },
    h('button', { type: 'button', class: 'btn btn-ghost', 'data-phone-cap-pick': '', onclick: () => fileInput.click() }, icon('film', 14), 'Choose the video'), fileName)
  const touches = h('p', { class: 'phone-cap-touch', 'data-phone-cap-touch': '' })
  const status = h('p', { class: 'phone-cap-status', 'data-phone-cap-status': '', 'aria-live': 'polite' })
  const missing = h('ul', { class: 'phone-cap-missing', 'data-phone-cap-missing': '' })
  const refresh = h('button', { type: 'button', class: 'btn btn-ghost', 'data-phone-cap-refresh': '', onclick: () => void loadSources(true) }, icon('refresh', 14), 'Refresh')
  const importButton = h('button', { type: 'button', class: 'btn btn-ghost', 'data-phone-cap-import': '', onclick: () => importInput.click() }, icon('film', 14), 'Import a phone recording')
  const root = h('section', { class: 'rv-panel phone-cap', 'data-phone-cap': 'loading' },
    h('header', { class: 'rv-panel-head' }, icon('screen', 14), h('span', { class: 'rv-panel-title' }, 'Phone')),
    h('div', { class: 'rv-panel-body' }, list, fileRow, androidOptions, touches, status,
      h('div', { class: 'phone-cap-actions' }, refresh, importButton), missing, fileInput, importInput,
      h('p', { class: 'phone-cap-foot' }, 'The phone is the take\'s picture when the layout records the screen and Capture is Entire screen. Its picture keeps its own size and frame rate; its sound is a track of its own. Phone layouts (portrait, device frame) are made on export.')))
  list.append(none)
  const draw = (): void => {
    const o = current()
    root.dataset['phoneCap'] = server ? (o ? o.kind : 'none') : 'loading'
    none.setAttribute('aria-checked', String(!o))
    for (const [key, row] of rows) if (!options.some((x) => x.key === key)) { row.remove(); rows.delete(key) }
    for (const opt of options) {
      let row = rows.get(opt.key)
      if (!row) {
        row = h('button', { type: 'button', role: 'radio', class: 'phone-cap-row', 'data-phone-cap-source': opt.key },
          h('strong', {}), h('span', {})) as HTMLButtonElement
        const key = opt.key
        row.addEventListener('click', () => {
          const pick = options.find((x) => x.key === key)
          if (!pick || pick.blocked) return
          chosen = key
          if (pick.kind === 'file' && !file) fileInput.click()
          changed()
        })
        rows.set(opt.key, row)
        list.append(row)
      }
      const [strong, span] = [row.children[0]!, row.children[1]!]
      if (strong.textContent !== opt.label) strong.textContent = opt.label
      const detail = opt.blocked || opt.detail
      if (span.textContent !== detail) span.textContent = detail
      row.setAttribute('aria-checked', String(opt.key === chosen))
      row.dataset['blocked'] = String(Boolean(opt.blocked))
    }
    fileRow.dataset['shown'] = String(o?.kind === 'file')
    const fileText = file ? `${file.name}${file.durationMs ? ` (${clockText(file.durationMs)})` : ''}` : 'No video chosen yet'
    if (fileName.textContent !== fileText) fileName.textContent = fileText
    androidOptions.dataset['shown'] = String(o?.kind === 'android')
    tapsInput.checked = showTaps
    demoInput.checked = demoMode
    const t = touchNote(o, showTaps)
    if (touches.textContent !== t) touches.textContent = t
    if (status.textContent !== note) status.textContent = note
    const lines = missingNotes(server, shell)
    if (missing.dataset['lines'] !== lines.join('|')) {
      missing.dataset['lines'] = lines.join('|')
      missing.replaceChildren(...lines.map((l) => h('li', {}, l)))
    }
  }
  let attached = false
  const redraw = (): void => {
    if (root.isConnected) attached = true
    else if (attached) return void listeners.delete(redraw)
    draw()
  }
  listeners.add(redraw)
  draw()
  void loadSources()
  // A phone plugged in or out (or permission given, which shows the names markSeen compares) lists the sources again.
  if (signal) {
    const media = navigator.mediaDevices
    const again = debounce(() => void loadSources(true), DEBOUNCE_MS)
    media?.addEventListener('devicechange', again, { signal })
    signal.addEventListener('abort', () => again.cancel())
  }
  return root
}

/** Over the stage: what the phone source records (the phone recording itself plays here). */
function phoneStage(): HTMLElement {
  const video = h('video', { class: 'phone-cap-stage-video', playsinline: true, preload: 'auto', 'data-phone-cap-video': '' }) as HTMLVideoElement
  video.muted = true
  stageVideo = video
  const title = h('strong', { 'data-phone-cap-stage-title': '' })
  const text = h('span', { 'data-phone-cap-stage-text': '' })
  const card = h('div', { class: 'phone-cap-stage-card rv-stage-empty' }, icon('screen', 40), title, text)
  const root = h('div', { class: 'phone-cap-stage', 'data-phone-cap-stage': 'off' }, video, card)
  let src = ''
  const draw = (): void => {
    const o = phoneWanted() ? current() : undefined
    root.dataset['phoneCapStage'] = !o ? 'off' : o.kind === 'file' ? 'file' : 'device'
    const wanted = o?.kind === 'file' && file ? `/api/phone/files/${file.id}?token=${encodeURIComponent(token())}` : ''
    if (wanted !== src) {
      src = wanted
      if (wanted) video.src = wanted
      else video.removeAttribute('src')
    }
    const t = o ? `Recording ${o.label}` : ''
    if (title.textContent !== t) title.textContent = t
    const d = !o ? '' : o.kind === 'ios-usb' ? 'The FormREC app records the phone over USB at its own size; keep it unlocked. QuickTime must not be recording it at the same time.'
      : o.kind === 'android' ? 'Recorded over adb at the phone\'s own size and frame rate; keep the screen on.'
        : o.kind === 'simulator' ? 'Recorded by the Simulator itself.' : 'The mirror window is recorded; keep it where it is during the take.'
    if (text.textContent !== d) text.textContent = d
  }
  listeners.add(draw)
  draw()
  return root
}

studioPlugins.add({
  id: 'phone-capture',
  // Before the desktop feature's display panel, so a chosen phone wins over the native display feed.
  order: 880,
  panel: (ctx) => phonePanel(ctx.signal),
  stage: () => phoneStage(),
  nativeScreen: () => phoneWanted(),
  nativeRecorder: (_ctx, sessionId) => phoneRecorder(sessionId, (message) => { note = message; changed() }),
})

/** Phone layouts on export: a recording whose picture is a phone. */
const LAYOUT_LABELS: [string, string][] = [
  ['portrait-blur', 'Portrait, blurred fill'],
  ['portrait-frame', 'Portrait, device frame'],
  ['landscape-frame', 'Landscape, device frame'],
  ['beside-camera', 'Beside the presenter camera'],
]

function layoutDialog(id: string): void {
  const say = h('p', { class: 'phone-cap-status', 'aria-live': 'polite', 'data-phone-export-status': '' })
  const dialog = h('dialog', { class: 'rv phone-cap-dialog', 'data-phone-export': '' }) as HTMLDialogElement
  const buttons = LAYOUT_LABELS.map(([layout, label]) => {
    const b = h('button', { type: 'button', class: 'btn', 'data-phone-export-layout': layout }, label) as HTMLButtonElement
    b.addEventListener('click', async () => {
      buttons.forEach((x) => { x.disabled = true })
      say.textContent = 'Making it with FFmpeg...'
      try {
        const made = await call<{ url: string }>('POST', `/api/phone/recordings/${encodeURIComponent(id)}/export`, { layout })
        const a = h('a', { href: `${made.url}?token=${encodeURIComponent(token())}`, download: `phone-${layout}.mp4` }) as HTMLAnchorElement
        a.click()
        say.textContent = 'Done: the file is in Downloads.'
      } catch (error) {
        say.textContent = (error as Error).message
      }
      buttons.forEach((x) => { x.disabled = false })
    })
    return b
  })
  dialog.append(h('h3', {}, 'Phone layout'), h('p', {}, 'A copy for sharing; the recording keeps the phone at its own size.'),
    h('div', { class: 'phone-cap-layouts' }, ...buttons), say,
    h('button', { type: 'button', class: 'btn btn-ghost', 'data-phone-export-close': '', onclick: () => dialog.close() }, 'Close'))
  dialog.addEventListener('close', () => dialog.remove())
  document.body.append(dialog)
  dialog.showModal()
}

recordingActions.add({
  id: 'phone-layout',
  label: 'Phone layout',
  order: 64,
  when: (rec) => (rec.tracks ?? []).some((t) => t.kind === 'screen' && t.person === 'Phone'),
  run: (rec) => layoutDialog(rec.id),
})

/**
 * The window inside FormREC's Android app (android/, CONTRACTS.md C5). The shell sets window.__FORM_PLATFORM__ before
 * the first script and prepaint.ts marks html.is-android. Here: the Studio's screen take becomes Android's own
 * (MediaProjection, asked every take, in a foreground service, encoded with MediaCodec into the library), and every
 * save goes through the system's save sheet (ACTION_CREATE_DOCUMENT), never a browser download.
 */
import { api, token } from './api.js'
import { h } from './dom.js'
import { button, field, length, panel, toggle } from './view-kit.js'
import { viewRoutes } from './features/registry.js'

interface Bridge {
  record(mic: boolean, title: string): void
  stopRecording(): void
  save(token: string, path: string, name: string, mime: string): void
  saveRecording(token: string, id: string, file: string, name: string): void
}

interface TakeState { state: 'idle' | 'recording' | 'saving' | 'saved' | 'failed'; id?: string; title?: string; mic?: boolean; startedAt?: number; error?: string; note?: string }

export const onAndroid = (): boolean => document.documentElement.classList.contains('is-android')

const bridge = (): Bridge | undefined => (window as unknown as { FormrecAndroid?: Bridge }).FormrecAndroid

const waiting = new Map<string, (label: string) => void>()
let take: TakeState = { state: 'idle' }
const watchers = new Set<(s: TakeState) => void>()

function ticket(): [string, Promise<string>] {
  const id = Math.random().toString(36).slice(2)
  return [id, new Promise<string>((resolve) => waiting.set(id, resolve))]
}

/** Saves one of the library's files through the save sheet; resolves with the name the person chose, or '' when not saved. */
export function saveRecordingFile(id: string, file: string, name: string): Promise<string> {
  const b = bridge()
  if (!b) return Promise.resolve('')
  const [t, done] = ticket()
  b.saveRecording(t, id, file, name)
  return done
}

/** Saves a file the window made (a blob it would have downloaded) through the save sheet. */
export async function saveBlob(blob: Blob, name: string): Promise<string> {
  const b = bridge()
  if (!b) return ''
  const res = await fetch(`/api/android/stage?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/octet-stream' }, body: blob })
  const got = (await res.json().catch(() => ({}))) as { path?: string; name?: string; error?: string }
  if (!res.ok || !got.path) throw new Error(got.error ?? 'The file could not be prepared for saving.')
  const [t, done] = ticket()
  b.save(t, got.path, got.name ?? name, blob.type)
  return done
}

/** The open recording's picture, saved to the device. */
export async function saveOpenRecording(): Promise<string> {
  const id = /^#\/f\/([a-z0-9-]+)/.exec(location.hash)?.[1]
  if (!id) return ''
  const rec = await api.get(id)
  const file = rec.video ?? rec.tracks?.[0]?.file
  return file ? saveRecordingFile(id, file, `${rec.title}.${file.split('.').pop() ?? 'mp4'}`) : ''
}

function said(text: string, slot: HTMLElement): void {
  if (slot.textContent !== text) slot.textContent = text
}

function recorderView(): HTMLElement {
  const title = h('input', { type: 'text', class: 'rv-input', value: 'Screen recording', maxlength: '120', 'data-android-title': '' }) as HTMLInputElement
  const mic = h('input', { 'data-android-mic': '' }) as HTMLInputElement
  mic.checked = true
  const status = h('p', { class: 'rv-hint', role: 'status', 'aria-live': 'polite', 'data-android-status': '' }, 'Android asks before every take which screen to record. FormREC keeps the take in the library.')
  const timer = h('span', { class: 'mono', 'data-android-timer': '' }, '0:00')
  const start = button('Record the screen', 'record', { class: 'btn btn-primary', 'data-android-record': '' })
  const stop = button('Stop and save', 'stop', { class: 'btn', 'data-android-stop': '', hidden: true })
  let tick = 0
  const paint = (s: TakeState): void => {
    const busy = s.state === 'recording' || s.state === 'saving'
    if (start.hidden !== busy) start.hidden = busy
    if (stop.hidden !== (s.state !== 'recording')) stop.hidden = s.state !== 'recording'
    title.disabled = busy
    mic.disabled = busy
    window.clearInterval(tick)
    if (s.state === 'recording') {
      said(s.mic ? 'Recording the screen and the microphone. Stop here or in the notification.' : 'Recording the screen. Stop here or in the notification.', status)
      const from = s.startedAt ?? Date.now()
      tick = window.setInterval(() => said(length(Date.now() - from), timer), 500)
    } else if (s.state === 'saving') said('Saving the take...', status)
    else if (s.state === 'saved' && s.id) { take = { state: 'idle' }; said('Saved. Opening it...', status); location.hash = `#/f/${s.id}` }
    else if (s.state === 'failed') said(s.error ?? 'The take did not record.', status)
    else if (s.note) said(s.note, status)
  }
  watchers.add(paint)
  window.addEventListener('formrec:leave', () => { watchers.delete(paint); window.clearInterval(tick) }, { once: true })
  start.addEventListener('click', () => {
    const b = bridge()
    if (!b) { said('This window is not inside the FormREC app, so it cannot record the screen here.', status); return }
    b.record(mic.checked, title.value.trim() || 'Screen recording')
  })
  stop.addEventListener('click', () => bridge()?.stopRecording())
  paint(take)
  return h('div', { class: 'rv rv-android-record', 'data-android-recorder': '' },
    panel('Screen recording', 'screen', [
      field('Title', title),
      field('Microphone', toggle(mic), 'Record your voice with the screen. Android asks once for the microphone.'),
      h('div', { class: 'rv-actions' }, start, stop, timer),
      status,
    ]),
    h('p', { class: 'rv-hint' }, 'The camera, guests, the effects and Live record in FormREC\'s desktop app; this device records its screen and microphone, and plays, saves and asks about every recording here.'),
  )
}

function intercept(e: MouseEvent): void {
  const a = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[download]')
  if (!a) return
  const url = new URL(a.href, location.href)
  const name = a.getAttribute('download') || url.pathname.split('/').pop() || 'FormREC export'
  const media = url.origin === location.origin ? /^\/api\/recordings\/([a-z0-9-]+)\/([^/]+)$/.exec(url.pathname) : null
  if (media) {
    e.preventDefault()
    void saveRecordingFile(media[1]!, decodeURIComponent(media[2]!), name)
    return
  }
  if (url.protocol === 'blob:' || url.protocol === 'data:' || url.origin === location.origin) {
    e.preventDefault()
    void fetch(a.href).then((r) => r.blob()).then((blob) => saveBlob(blob, name)).catch(() => undefined)
  }
}

/** Called once at start: on Android, the take, the save sheet and the shell's answers are wired here. */
export function wireAndroid(): void {
  if (!onAndroid()) return
  const w = window as unknown as { __formrecRecord?: (json: string) => void; __formrecAndroidDone?: (id: string, label: string) => void }
  w.__formrecRecord = (json) => {
    try { take = JSON.parse(json) as TakeState } catch { return }
    for (const watch of watchers) watch(take)
  }
  w.__formrecAndroidDone = (id, label) => {
    waiting.get(id)?.(label)
    waiting.delete(id)
  }
  document.addEventListener('click', intercept, { capture: true })
  void fetch('/api/android/record', { headers: { Authorization: `Bearer ${token()}` } }).then((r) => r.json()).then((s: TakeState) => { take = s }, () => undefined)
  viewRoutes.add({ id: 'android-record', pattern: /^\/record(?:\?mode=[a-z]+)?$/, title: 'Studio', view: () => recorderView() })
}

/**
 * "Record from your phone": the page a phone opens from the QR code in FormRec (served by the guest listener at
 * /phone/ over HTTPS on this network). Pair once with the six-digit code, then record on its own: the camera (front
 * or back, flip while recording) with the microphone, audio only, or the screen where the browser allows it, with a
 * three-second countdown, pause, resume and a timer. Each source goes up in chunks as it records and resumes where it
 * stopped after a dropped connection (phone-upload.ts); every chunk is also kept in IndexedDB until the computer has it
 * (phone-queue.ts), so a closed or killed page loses nothing and the queue is replayed in order when the page opens
 * again or the connection returns; then a title, and it is saved in the computer's library. The page is an installable
 * web app (manifest, service worker in phone-sw.ts that caches the shell and replays the queue on a background sync,
 * Add to Home Screen guidance from phone-install.ts). While recording it keeps the screen awake (and takes the wake
 * lock back when the page returns), keeps the orientation it started in where the browser allows, and offers pause and
 * stop through the system media controls (Media Session), which are not part of the recorded screen.
 *
 * Every part of the page exists from the first frame; a step only changes data-phone-step on the root (phone.css
 * shows the matching section) and text is updated in place.
 */
import { h } from './dom.js'
import { codeFromHash, phoneAbilities, ResumableUpload, timer, type ChunkTransport, type SendResult, type UploadProgress } from './phone-upload.js'
import { PhoneQueue, queueSink, replayPending } from './phone-queue.js'
import { featureFlags, installGuide } from './phone-install.js'
import { sendVideo } from './phone-send.js'

type Mode = 'camera' | 'audio' | 'screen'
type Kind = 'camera' | 'screen' | 'mic'
type Step = 'loading' | 'pair' | 'ready' | 'countdown' | 'recording' | 'paused' | 'stopped' | 'saved'
interface Me { device: { id: string; name: string }; now: number; takes: { id: string; title: string; mode: Mode; state: string }[] }

const CHUNK_MS = 2000
const VIDEO_MIME = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=h264', 'video/webm', 'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']
const AUDIO_MIME = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4']
const API = '/phone/api'

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T }
}

/** Keep trying a request that must reach the computer (the network may be gone for a while). */
async function persist<T>(path: string, method: string, body?: unknown): Promise<{ status: number; body: T }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const reply = await call<T>(path, method, body)
      if (reply.status < 500 && reply.status !== 429) return reply
    } catch {
      /* the network: try again */
    }
    await new Promise((r) => setTimeout(r, Math.min(5000, 300 * 2 ** attempt)))
  }
}

const SVG = 'http://www.w3.org/2000/svg'
const GLYPHS: Record<string, string> = {
  mark: 'M12 5.5a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM5 17h5.5M12 17h7',
  camera: 'M3 8a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM16 10l5-3v10l-5-3z',
  mic: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3',
  screen: 'M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM10 18h4',
  flip: 'M4 12a8 8 0 0 1 13.7-5.6M20 12a8 8 0 0 1-13.7 5.6M18 3v4h-4M6 21v-4h4',
  pause: 'M8 5v14M16 5v14',
  play: 'M7 5l12 7-12 7z',
  shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z',
  check: 'M5 12.5l4.5 4.5L19 7',
  install: 'M12 3v12M8 7l4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7',
}
function glyph(name: string, size = 20): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', GLYPHS[name] ?? '')
  svg.append(path)
  return svg
}

function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}

const pick = (list: string[]): string | undefined => list.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m))
/** `webm` here means "records a format FormRec stores": WebM, or fragmented MP4 where that is all the browser writes (Safari). */
const abilities = ((a) => ({ ...a, webm: a.webm || pick(['video/mp4', 'audio/mp4']) !== undefined }))(phoneAbilities(navigator, typeof MediaRecorder === 'undefined' ? undefined : MediaRecorder))
const flags = featureFlags({
  wakeLock: (navigator as { wakeLock?: unknown }).wakeLock,
  orientation: window.screen.orientation as unknown as { lock?: unknown } | undefined,
  mediaSession: (navigator as { mediaSession?: unknown }).mediaSession,
  serviceWorker: 'serviceWorker' in navigator,
  syncManager: typeof (window as { SyncManager?: unknown }).SyncManager !== 'undefined',
})

/** The offline queue; undefined where IndexedDB is not available (the in-memory queue still works). */
let queue: PhoneQueue | undefined
const queueReady: Promise<unknown> = typeof indexedDB === 'undefined' ? Promise.resolve() : PhoneQueue.open().then((q) => { queue = q }, () => undefined)

/* ---------- install as a web app ---------- */

interface InstallPromptEvent extends Event { prompt(): Promise<unknown> }
const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
const guide = installGuide(navigator.userAgent, navigator.maxTouchPoints, standalone)
const installButtons: HTMLButtonElement[] = []
let installPrompt: InstallPromptEvent | undefined

/** Add to Home Screen guidance: a closed disclosure of fixed height, with the steps this phone's browser needs. */
function installBlock(): HTMLElement | null {
  if (guide.installed) return null
  const button = h('button', { type: 'button', class: 'rv-phone-ghost', 'data-phone-install-button': '', hidden: true }, 'Install') as HTMLButtonElement
  button.addEventListener('click', () => {
    const event = installPrompt
    installPrompt = undefined
    for (const b of installButtons) b.hidden = true
    void event?.prompt()
  })
  installButtons.push(button)
  return h('details', { class: 'rv-phone-install', 'data-phone-install': guide.platform },
    h('summary', {}, glyph('install', 16), h('span', {}, guide.title)),
    h('ol', {}, ...guide.steps.map((s) => h('li', {}, s))),
    button)
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  installPrompt = e as InstallPromptEvent
  for (const b of installButtons) b.hidden = false
})
window.addEventListener('appinstalled', () => { document.querySelectorAll('[data-phone-install]').forEach((el) => el.remove()) })

/** The service worker: shell cache and background replay. Not every browser lets a page on a self-signed certificate have one; the page works without. */
if ('serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/phone/sw.js', { scope: '/phone/', type: 'module' }).then(() => { root.dataset['phoneWorker'] = 'on' }, () => { root.dataset['phoneWorker'] = 'off' })
}

/* ---------- the page, built once ---------- */

const portraitQuery = window.matchMedia('(orientation: portrait)')
const root = h('div', { class: 'rv rv-phone', 'data-view': 'phone', 'data-phone-step': 'loading', 'data-phone-mode': 'camera', 'data-phone-orientation': portraitQuery.matches ? 'portrait' : 'landscape' })
const say = (step: Step): void => { root.dataset['phoneStep'] = step }

// Pairing
const codeInput = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '123 456', maxlength: '7', class: 'rv-phone-code', 'data-phone-code': '' }) as HTMLInputElement
const nameInput = h('input', { placeholder: 'This phone', autocomplete: 'off', maxlength: '60', 'data-phone-name': '' }) as HTMLInputElement
const pairNote = h('p', { class: 'rv-phone-line', 'data-phone-pair-note': '', 'aria-live': 'polite' })
const pairButton = h('button', { type: 'button', class: 'primary rv-cta rv-phone-wide', 'data-phone-pair': '' }, 'Pair this phone') as HTMLButtonElement

// Recorder
const preview = h('video', { class: 'rv-phone-video', autoplay: true, playsinline: true, muted: true, 'data-phone-preview': '' }) as HTMLVideoElement
preview.muted = true
const countdown = h('span', { class: 'rv-phone-count', 'data-phone-count': '', 'aria-live': 'assertive' }, '3')
const clock = h('span', { class: 'rv-phone-clock', 'data-phone-clock': '' }, '0:00')
const stage = h('div', { class: 'rv-phone-stage', 'data-phone-stage': '', 'data-facing': 'user' },
  h('div', { class: 'rv-phone-empty', 'data-phone-empty': '' }, glyph('mic', 40), h('span', { 'data-phone-empty-text': '' }, 'Audio only: nothing to see, everything to hear')),
  preview,
  h('div', { class: 'rv-phone-hud' }, h('span', { class: 'rv-phone-dot', 'aria-hidden': 'true' }), clock),
  countdown,
)
const modeButtons = (['camera', 'audio', 'screen'] as Mode[]).map((m) =>
  h('button', { type: 'button', role: 'radio', class: 'rv-phone-mode', 'data-phone-mode-pick': m, 'aria-checked': m === 'camera' ? 'true' : 'false', disabled: m === 'screen' && !abilities.screen },
    glyph(m === 'audio' ? 'mic' : m, 18), h('span', {}, m === 'camera' ? 'Camera' : m === 'audio' ? 'Audio only' : 'Screen')) as HTMLButtonElement)
const modeNote = h('p', { class: 'rv-phone-line', 'data-phone-mode-note': '' })
const flipButton = h('button', { type: 'button', class: 'rv-phone-round', 'data-phone-action': 'flip', 'aria-label': 'Flip camera' }, glyph('flip')) as HTMLButtonElement
const recordButton = h('button', { type: 'button', class: 'rv-phone-rec', 'data-phone-action': 'record', 'aria-label': 'Record' }, h('span', { class: 'rv-phone-rec-core' })) as HTMLButtonElement
const pauseButton = h('button', { type: 'button', class: 'rv-phone-round', 'data-phone-action': 'pause', 'aria-label': 'Pause', disabled: true }, glyph('pause'), glyph('play')) as HTMLButtonElement
const uploadLine = h('p', { class: 'rv-phone-line', 'data-phone-upload': '', 'data-state': 'idle', 'aria-live': 'polite' }, 'Pick what to record, then tap the red button.')
// A screen recording already on this phone, sent to the computer's library (phone-send.ts).
const sendInput = h('input', { type: 'file', accept: 'video/mp4,video/quicktime,.mp4,.mov', hidden: true, 'data-phone-send-file': '' }) as HTMLInputElement
const sendButton = h('button', { type: 'button', class: 'rv-phone-ghost', 'data-phone-send': '' }, 'Send a video from this phone') as HTMLButtonElement
const sendLine = h('p', { class: 'rv-phone-line', 'data-phone-send-note': '', 'data-state': 'idle', 'aria-live': 'polite' }, 'A screen recording you already made (MP4 or MOV) becomes a recording on the computer.')

// Saving
const titleInput = h('input', { placeholder: 'What this recording is', maxlength: '200', 'data-phone-title': '' }) as HTMLInputElement
const saveButton = h('button', { type: 'button', class: 'primary rv-cta rv-phone-wide', 'data-phone-save': '', disabled: true }, 'Save to the library') as HTMLButtonElement
const discardButton = h('button', { type: 'button', class: 'rv-phone-ghost', 'data-phone-discard': '' }, 'Discard this take') as HTMLButtonElement
const saveNote = h('p', { class: 'rv-phone-line', 'data-phone-save-note': '', 'aria-live': 'polite' })

// Saved
const savedTitle = h('strong', { 'data-phone-saved-title': '' }, '')
const againButton = h('button', { type: 'button', class: 'primary rv-cta rv-phone-wide', 'data-phone-again': '' }, 'Record another') as HTMLButtonElement

const field = (label: string, control: HTMLElement): HTMLElement => h('div', { class: 'rv-field' }, h('label', {}, label), control)

root.append(
  h('header', { class: 'rv-phone-brand' }, h('span', { class: 'rv-phone-mark' }, glyph('mark')), h('strong', {}, 'FormREC'), h('span', { class: 'rv-phone-role', 'data-phone-device': '' }, 'Phone')),
  h('section', { class: 'rv-panel rv-phone-card', 'data-phone-section': 'pair' },
    h('div', { class: 'rv-panel-body' },
      h('h1', {}, 'Record from your phone'),
      h('p', { class: 'rv-sub' }, 'Enter the six-digit code FormREC shows on your computer (Home, or Settings, Phone). This phone is remembered afterwards.'),
      field('Code from the computer', codeInput),
      field('Name for this phone', nameInput),
      pairButton,
      pairNote,
      h('p', { class: 'rv-phone-foot' }, glyph('shield', 12), h('span', {}, 'Only on this network: your recordings go straight to your computer, never to a cloud.')),
      installBlock(),
    )),
  h('section', { class: 'rv-phone-recorder', 'data-phone-section': 'record' },
    stage,
    h('div', { class: 'rv-phone-modes', role: 'radiogroup', 'aria-label': 'What to record' }, ...modeButtons),
    modeNote,
    h('div', { class: 'rv-phone-controls', 'data-phone-controls': '' }, flipButton, recordButton, pauseButton),
    uploadLine,
    sendButton,
    sendInput,
    sendLine,
    installBlock(),
  ),
  h('section', { class: 'rv-panel rv-phone-card', 'data-phone-section': 'save' },
    h('div', { class: 'rv-panel-body' },
      h('h1', {}, 'Name and save'),
      field('Title', titleInput),
      saveButton,
      discardButton,
      saveNote,
    )),
  h('section', { class: 'rv-panel rv-phone-card', 'data-phone-section': 'saved' },
    h('div', { class: 'rv-panel-body' },
      h('p', { class: 'rv-phone-saved' }, glyph('check'), h('span', {}, 'Saved in the library on your computer: '), savedTitle),
      againButton,
    )),
)

/* ---------- state ---------- */

let mode: Mode = 'camera'
let facing: 'user' | 'environment' = 'user'
let camera: MediaStream | undefined
let mic: MediaStream | undefined
let screen: MediaStream | undefined
let offset = 0
interface Source { kind: Kind; recorder: MediaRecorder; upload: ResumableUpload; startedAt: number; done?: Promise<void> }
let live: { take: string; sources: Source[]; startedAt: number; pausedMs: number; pausedAt?: number; stopping?: Promise<void> } | undefined
let pendingTake: string | undefined
let ticker: number | undefined
let wakeLock: { release(): Promise<void> } | undefined
let counting: number | undefined

function noteMode(): void {
  const webm = abilities.webm ? '' : ' This browser cannot record WebM or MP4, which FormREC stores; update the phone (iOS 14.3 or later, or a current Chrome) to record here.'
  const text = mode === 'screen'
    ? 'Records this phone\'s screen with your voice. Android Chrome asks which screen to share; keep FormREC open in the background.'
    : abilities.screen
      ? mode === 'camera' ? 'Records the camera and microphone. Flip between front and back at any time.' : 'Records the microphone only.'
      : mode === 'camera'
        ? 'Records the camera and microphone. Screen recording is not offered: Safari on iPhone and iPad does not let a web page record the screen.'
        : 'Records the microphone only. Screen recording is not offered: Safari on iPhone and iPad does not let a web page record the screen.'
  setText(modeNote, text + webm)
  const empty = root.querySelector('[data-phone-empty-text]')
  if (empty) setText(empty, mode === 'screen' ? 'Screen recording: switch to the app you want to show. Pause or stop from the notification, so the controls stay out of the recording.' : 'Audio only: nothing to see, everything to hear')
}

function setMode(next: Mode): void {
  if (live || counting !== undefined) return
  mode = next
  root.dataset['phoneMode'] = next
  for (const b of modeButtons) b.setAttribute('aria-checked', String(b.dataset['phoneModePick'] === next))
  noteMode()
  void openPreview()
}

function stopStream(s: MediaStream | undefined): void {
  s?.getTracks().forEach((t) => t.stop())
}

async function openCamera(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, audio: false })
}

/** Show what will be recorded: the camera in camera mode; nothing (the audio glyph) otherwise. */
async function openPreview(): Promise<void> {
  if (mode !== 'camera') {
    stopStream(camera)
    camera = undefined
    preview.srcObject = null
    return
  }
  if (camera) return
  try {
    camera = await openCamera()
    preview.srcObject = camera
    stage.dataset['facing'] = facing
  } catch (error) {
    setText(uploadLine, `The camera could not be opened: ${(error as Error).message}`)
  }
}

async function flip(): Promise<void> {
  if (mode !== 'camera') return
  flipButton.disabled = true
  facing = facing === 'user' ? 'environment' : 'user'
  // While recording, a recorder cannot change its source: the camera so far is ended as its own track (its rest is
  // sent in the background) and the new camera goes on in a new one (phone-camera-2, ...), placed on the take's
  // timeline where it starts.
  if (live) for (const s of live.sources) if (s.kind === 'camera' && !s.done) s.done = finishSource(s, live.pausedMs)
  // Phones rarely open two cameras at once: close this one first.
  stopStream(camera)
  try {
    camera = await openCamera()
  } catch {
    facing = facing === 'user' ? 'environment' : 'user'
    camera = await openCamera().catch(() => undefined)
  }
  preview.srcObject = camera ?? null
  stage.dataset['facing'] = facing
  if (live && camera) {
    const next = record(live.take, 'camera', camera)
    if (live.pausedAt !== undefined) next.recorder.pause()
    live.sources.push(next)
  }
  flipButton.disabled = false
}

/** Stop one source's recorder and send what is left; resolves when the computer has all of it. */
async function finishSource(s: Source, pausedMs: number): Promise<void> {
  if (s.recorder.state !== 'inactive') {
    const stopped = new Promise<void>((resolve) => s.recorder.addEventListener('stop', () => resolve(), { once: true }))
    s.recorder.stop()
    await stopped
  }
  await s.upload.finish(Math.max(0, Date.now() - s.startedAt - pausedMs))
}

function transport(take: string, register: Promise<string>): ChunkTransport {
  const classify = async (res: Response): Promise<SendResult> => {
    const body = (await res.json().catch(() => ({}))) as { next?: number; error?: string; final?: boolean }
    if (res.ok) return { next: typeof body.next === 'number' ? body.next : -1 }
    const retry = !body.final && (res.status >= 500 || res.status === 429)
    return { failed: body.error ?? res.statusText, retry, ...(typeof body.next === 'number' ? { next: body.next } : {}) }
  }
  return {
    async send(seq, blob) {
      const track = await register
      return classify(await fetch(`${API}/takes/${encodeURIComponent(take)}/tracks/${encodeURIComponent(track)}/chunks?seq=${seq}`, { method: 'POST', body: blob, credentials: 'same-origin' }))
    },
    async stored() {
      const track = await register
      const res = await fetch(`${API}/takes/${encodeURIComponent(take)}`, { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = (await res.json()) as { tracks: { id: string; chunks: number }[] }
      return body.tracks.find((t) => t.id === track)?.chunks ?? 0
    },
    async end(durationMs) {
      const track = await register
      return classify(await fetch(`${API}/takes/${encodeURIComponent(take)}/tracks/${encodeURIComponent(track)}/end`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ durationMs: Math.round(durationMs) }) }))
    },
  }
}

/** Ask the browser to wake the service worker when the connection is back (Chrome on Android), once per lost connection. */
let syncAsked = false
function requestSync(): void {
  if (syncAsked || !flags.backgroundSync) return
  syncAsked = true
  void navigator.serviceWorker.ready.then((r) => (r as unknown as { sync: { register(tag: string): Promise<void> } }).sync.register('formrec-phone-replay')).catch(() => undefined)
}

const progress = new Map<string, UploadProgress>()
let sourceCount = 0
function showUpload(): void {
  if (!live && root.dataset['phoneStep'] !== 'stopped') return
  const all = [...progress.values()]
  const waiting = all.reduce((n, p) => n + p.waiting, 0)
  const offline = all.some((p) => p.offline)
  const failed = all.find((p) => p.error && !p.offline)
  const state = failed ? 'failed' : offline ? 'offline' : waiting > 0 ? 'sending' : 'sent'
  uploadLine.dataset['state'] = state
  if (state === 'offline') requestSync()
  else syncAsked = false
  const mb = (all.reduce((n, p) => n + p.bytes, 0) / 1_048_576).toFixed(1)
  setText(uploadLine,
    state === 'failed' ? `Upload stopped: ${failed!.error}`
      : state === 'offline' ? `Connection lost; ${waiting} part${waiting === 1 ? '' : 's'} kept on this phone, resuming when the computer answers`
        : state === 'sending' ? `Sending: ${mb} MB on the computer, ${waiting} part${waiting === 1 ? '' : 's'} to go`
          : `All sent: ${mb} MB on the computer`)
}

async function begin(): Promise<void> {
  if (!abilities.webm) return
  const sent = Date.now()
  const made = await call<{ id: string; now: number; error?: string }>(`${API}/takes`, 'POST', { mode })
  if (made.status !== 201) {
    say('ready')
    setText(uploadLine, made.body.error ?? 'The computer did not start the take.')
    return
  }
  offset = made.body.now - (sent + Date.now()) / 2
  const take = made.body.id
  try {
    if (mode === 'screen') screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false })
    if (mode === 'camera' && !camera) await openPreview()
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 } })
  } catch (error) {
    await call(`${API}/takes/${encodeURIComponent(take)}/discard`, 'POST')
    stopStream(screen)
    screen = undefined
    say('ready')
    setText(uploadLine, `Could not open what you picked: ${(error as Error).message}`)
    return
  }
  const sources: [Kind, MediaStream][] = []
  if (mode === 'camera' && camera) sources.push(['camera', camera])
  if (mode === 'screen' && screen) sources.push(['screen', screen])
  sources.push(['mic', mic])
  progress.clear()
  live = { take, sources: sources.map(([kind, stream]) => record(take, kind, stream)), startedAt: Date.now(), pausedMs: 0 }
  pendingTake = take
  screen?.getVideoTracks()[0]?.addEventListener('ended', () => void stop(), { once: true })
  say('recording')
  pauseButton.disabled = false
  recordButton.setAttribute('aria-label', 'Stop')
  ticker = window.setInterval(tick, 250)
  tick()
  holdAwake()
  lockOrientation()
  startSystemControls()
}

/** Keep the screen on while recording; the browser drops the lock when the page is hidden, so take it back on return. */
function holdAwake(): void {
  if (!flags.wakeLock || !live) return
  void (navigator as unknown as { wakeLock: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock.request('screen').then((l) => { wakeLock = l; root.dataset['phoneAwake'] = 'on' }, () => { root.dataset['phoneAwake'] = 'off' })
}
function releaseAwake(): void {
  void wakeLock?.release().catch(() => undefined)
  wakeLock = undefined
  delete root.dataset['phoneAwake']
}

/** Keep the orientation the recording started in (a rotation would change the picture's size mid-take), where the browser allows it. */
function lockOrientation(): void {
  if (!flags.orientationLock) return
  const o = window.screen.orientation as unknown as { type: string; lock(t: string): Promise<void> }
  void o.lock(o.type).then(() => { root.dataset['phoneLocked'] = o.type }, () => undefined)
}
function unlockOrientation(): void {
  if (flags.orientationLock) (window.screen.orientation as unknown as { unlock(): void }).unlock()
  delete root.dataset['phoneLocked']
}

/**
 * Pause, resume and stop from outside the page: the system media controls (lock screen and notification shade),
 * which are not part of a screen recording. A silent looping sound makes the browser show them and keeps the page
 * from being suspended while another app is in front.
 */
let keepAlive: HTMLAudioElement | undefined
function silence(): string {
  const rate = 8000
  const view = new DataView(new ArrayBuffer(44 + rate))
  const text = (at: number, s: string): void => { for (let i = 0; i < s.length; i += 1) view.setUint8(at + i, s.charCodeAt(i)) }
  text(0, 'RIFF'); view.setUint32(4, 36 + rate, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true)
  text(36, 'data'); view.setUint32(40, rate, true)
  for (let i = 0; i < rate; i += 1) view.setUint8(44 + i, 128)
  return URL.createObjectURL(new Blob([view], { type: 'audio/wav' }))
}
function startSystemControls(): void {
  if (!flags.mediaSession) return
  const session = (navigator as unknown as { mediaSession: { metadata: unknown; playbackState: string; setActionHandler(a: string, f: (() => void) | null): void } }).mediaSession
  const Meta = (window as unknown as { MediaMetadata?: new (init: unknown) => unknown }).MediaMetadata
  if (Meta) session.metadata = new Meta({ title: 'FormREC is recording', artist: 'Tap pause or stop here, not on the recorded screen', artwork: [{ src: '/phone/icon-192.png', sizes: '192x192', type: 'image/png' }] })
  keepAlive ??= Object.assign(new Audio(), { loop: true, src: silence() })
  void keepAlive.play().catch(() => undefined)
  session.playbackState = 'playing'
  session.setActionHandler('pause', () => { if (live?.pausedAt === undefined) togglePause() })
  session.setActionHandler('play', () => { if (live?.pausedAt !== undefined) togglePause() })
  session.setActionHandler('stop', () => void stop())
}
function setPlayback(state: 'playing' | 'paused'): void {
  if (flags.mediaSession) (navigator as unknown as { mediaSession: { playbackState: string } }).mediaSession.playbackState = state
}
function stopSystemControls(): void {
  keepAlive?.pause()
  if (!flags.mediaSession) return
  const session = (navigator as unknown as { mediaSession: { playbackState: string; setActionHandler(a: string, f: (() => void) | null): void } }).mediaSession
  session.playbackState = 'none'
  for (const action of ['pause', 'play', 'stop']) session.setActionHandler(action, null)
}

function record(take: string, kind: Kind, stream: MediaStream): Source {
  const mime = (kind === 'mic' ? pick(AUDIO_MIME) : pick(VIDEO_MIME)) ?? 'video/webm'
  const recorder = new MediaRecorder(stream, { mimeType: mime, ...(kind === 'mic' ? { audioBitsPerSecond: 128_000 } : { videoBitsPerSecond: 4_000_000 }) })
  let settle: (id: string) => void = () => undefined
  const register = new Promise<string>((resolve) => { settle = resolve })
  const key = `${kind}-${(sourceCount += 1)}`
  const upload = new ResumableUpload(transport(take, register), (p) => { progress.set(key, p); showUpload() }, undefined, queue ? queueSink(queue, take, register) : undefined)
  const source: Source = { kind, recorder, upload, startedAt: 0 }
  recorder.addEventListener('start', () => {
    source.startedAt = Date.now()
    const nonce = crypto.randomUUID().replace(/-/g, '')
    void persist<{ id: string; error?: string }>(`${API}/takes/${encodeURIComponent(take)}/tracks`, 'POST', { kind, mime, startedAt: source.startedAt + offset, nonce })
      .then(async (r) => {
        if (r.status !== 201) return setText(uploadLine, r.body.error ?? 'The computer refused a track.')
        await queue?.register({ take, track: r.body.id, kind, startedAt: source.startedAt }).catch(() => undefined)
        settle(r.body.id)
      })
  }, { once: true })
  recorder.addEventListener('dataavailable', (e) => upload.push(e.data))
  recorder.start(CHUNK_MS)
  return source
}

function elapsed(): number {
  if (!live) return 0
  const now = live.pausedAt ?? Date.now()
  return now - live.startedAt - live.pausedMs
}

function tick(): void {
  setText(clock, timer(elapsed()))
}

function togglePause(): void {
  if (!live) return
  if (live.pausedAt === undefined) {
    live.sources.forEach((s) => s.recorder.state === 'recording' && s.recorder.pause())
    live.pausedAt = Date.now()
    say('paused')
    setPlayback('paused')
    pauseButton.setAttribute('aria-label', 'Resume')
    void persist(`${API}/takes/${encodeURIComponent(live.take)}/control`, 'POST', { action: 'pause' })
  } else {
    live.sources.forEach((s) => s.recorder.state === 'paused' && s.recorder.resume())
    live.pausedMs += Date.now() - live.pausedAt
    live.pausedAt = undefined
    say('recording')
    setPlayback('playing')
    pauseButton.setAttribute('aria-label', 'Pause')
    void persist(`${API}/takes/${encodeURIComponent(live.take)}/control`, 'POST', { action: 'resume' })
  }
  tick()
}

async function stop(): Promise<void> {
  if (!live || live.stopping) return
  const current = live
  if (current.pausedAt !== undefined) {
    current.pausedMs += Date.now() - current.pausedAt
    current.pausedAt = undefined
  }
  current.stopping = (async () => {
    window.clearInterval(ticker)
    pauseButton.disabled = true
    recordButton.setAttribute('aria-label', 'Record')
    say('stopped')
    saveButton.disabled = true
    setText(saveButton, 'Waiting for the upload')
    titleInput.value = ''
    const stopped = current.sources.map((s) => new Promise<void>((resolve) => {
      if (s.recorder.state === 'inactive') return resolve()
      s.recorder.addEventListener('stop', () => resolve(), { once: true })
      s.recorder.stop()
    }))
    await Promise.all(stopped)
    stopStream(mic)
    stopStream(screen)
    mic = screen = undefined
    releaseAwake()
    unlockOrientation()
    stopSystemControls()
    await persist(`${API}/takes/${encodeURIComponent(current.take)}/control`, 'POST', { action: 'stop' })
    const results = await Promise.allSettled(current.sources.map((s) => s.done ?? s.upload.finish(Date.now() - s.startedAt - current.pausedMs)))
    live = undefined
    showUpload()
    saveButton.disabled = false
    setText(saveButton, 'Save to the library')
    setText(saveNote, results.every((r) => r.status === 'fulfilled') ? '' : 'Some of the recording did not arrive; saving keeps what did.')
  })()
  await current.stopping
}

async function save(): Promise<void> {
  if (!pendingTake) return
  saveButton.disabled = true
  const title = titleInput.value.trim() || `Phone recording, ${new Date().toLocaleString()}`
  const reply = await call<{ id: string; title: string; error?: string }>(`${API}/takes/${encodeURIComponent(pendingTake)}/save`, 'POST', { title })
  if (reply.status !== 200) {
    setText(saveNote, reply.body.error ?? 'Saving did not work; try again.')
    saveButton.disabled = false
    return
  }
  pendingTake = undefined
  setText(savedTitle, reply.body.title)
  root.dataset['savedId'] = reply.body.id
  say('saved')
}

async function discard(): Promise<void> {
  if (!pendingTake) return
  discardButton.disabled = true
  await call(`${API}/takes/${encodeURIComponent(pendingTake)}/discard`, 'POST')
  pendingTake = undefined
  discardButton.disabled = false
  ready()
}

function ready(): void {
  say('ready')
  recordButton.disabled = !abilities.webm
  setText(clock, '0:00')
  progress.clear()
  uploadLine.dataset['state'] = 'idle'
  setText(uploadLine, 'Pick what to record, then tap the red button.')
  void openPreview()
}

/** Tap the red button: a three-second countdown (tap again to cancel), then recording; while recording, stop. */
function onRecord(): void {
  if (live) return void stop()
  if (counting !== undefined) {
    window.clearInterval(counting)
    counting = undefined
    return ready()
  }
  if (!abilities.webm) return
  let left = 3
  setText(countdown, String(left))
  say('countdown')
  counting = window.setInterval(() => {
    left -= 1
    if (left > 0) return setText(countdown, String(left))
    window.clearInterval(counting)
    counting = undefined
    void begin()
  }, 1000)
}

async function pair(): Promise<void> {
  pairButton.disabled = true
  const reply = await call<{ error?: string }>('/api/pair', 'POST', { code: codeInput.value.replace(/\D/g, ''), name: nameInput.value.trim() || 'Phone' }).catch(() => ({ status: 0, body: { error: 'The computer is not answering.' } }))
  pairButton.disabled = false
  if (reply.status === 201) {
    history.replaceState(null, '', location.pathname)
    return void load()
  }
  setText(pairNote, reply.body.error ?? 'That did not work; ask for a new code on the computer.')
}

const PAIRED_KEY = 'formrec.phone.paired'
const wasPaired = (): boolean => { try { return localStorage.getItem(PAIRED_KEY) === '1' } catch { return false } }
const rememberPaired = (): void => { try { localStorage.setItem(PAIRED_KEY, '1') } catch { /* private mode */ } }
const forgetPaired = (): void => { try { localStorage.removeItem(PAIRED_KEY) } catch { /* private mode */ } }

/** The app opened (from the cached shell) with the computer out of reach: say so, keep the queue, try again when the network is back. */
function waitForComputer(): void {
  say('ready')
  recordButton.disabled = true
  root.dataset['phoneOffline'] = 'on'
  uploadLine.dataset['state'] = 'offline'
  setText(uploadLine, 'The computer is not answering. Anything recorded earlier stays on this phone and is sent when it does.')
}

/** Send what an earlier visit left in the queue, in order; takes being recorded right now send themselves. */
async function replayQueue(): Promise<void> {
  await queueReady
  if (!queue) return
  const report = await replayPending(queue, { skipTakes: live ? [live.take] : [], endInterrupted: !live })
  if (report.sent.length > 0) setText(uploadLine, `Sent ${report.sent.length} part${report.sent.length === 1 ? '' : 's'} that were waiting on this phone.`)
}

let loading = false
async function load(): Promise<void> {
  if (loading) return
  loading = true
  try {
    await loadOnce()
  } finally {
    loading = false
  }
}

async function loadOnce(): Promise<void> {
  const me = await call<Me>(`${API}/me`).catch(() => ({ status: 0, body: undefined as unknown as Me }))
  if (me.status === 0 && wasPaired()) return waitForComputer()
  if (me.status !== 200) {
    forgetPaired()
    codeInput.value = codeFromHash(location.hash)
    say('pair')
    return
  }
  rememberPaired()
  delete root.dataset['phoneOffline']
  setText(root.querySelector('[data-phone-device]')!, me.body.device.name)
  await replayQueue().catch(() => undefined)
  // A take left from before (the page closed or the phone slept): save what arrived, or discard it.
  const left = me.body.takes[me.body.takes.length - 1]
  if (left) {
    pendingTake = left.id
    if (left.state === 'recording' || left.state === 'paused') await persist(`${API}/takes/${encodeURIComponent(left.id)}/control`, 'POST', { action: 'stop' })
    saveButton.disabled = false
    setText(saveNote, 'This take was interrupted before it was saved; what reached the computer is kept.')
    say('stopped')
    return
  }
  ready()
}

for (const b of modeButtons) b.addEventListener('click', () => setMode(b.dataset['phoneModePick'] as Mode))
flipButton.addEventListener('click', () => void flip())
recordButton.addEventListener('click', onRecord)
pauseButton.addEventListener('click', togglePause)
pairButton.addEventListener('click', () => void pair())
saveButton.addEventListener('click', () => void save())
discardButton.addEventListener('click', () => void discard())
againButton.addEventListener('click', ready)
sendButton.addEventListener('click', () => { if (!live) sendInput.click() })
sendInput.addEventListener('change', () => {
  const picked = sendInput.files?.[0]
  sendInput.value = ''
  if (!picked) return
  sendButton.disabled = true
  sendLine.dataset['state'] = 'idle'
  void sendVideo(picked, (f) => setText(sendLine, `Sending ${picked.name}: ${Math.round(f * 100)}%`)).then(
    (rec) => { sendLine.dataset['state'] = 'sent'; setText(sendLine, `Saved in the library on your computer: ${rec.title}`) },
    (error: Error) => { sendLine.dataset['state'] = 'failed'; setText(sendLine, error.message) },
  ).finally(() => { sendButton.disabled = false })
})
window.addEventListener('online', () => {
  live?.sources.forEach((s) => s.upload.wake())
  if (root.dataset['phoneOffline'] === 'on') void load()
})
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && live) holdAwake() })
portraitQuery.addEventListener('change', () => { root.dataset['phoneOrientation'] = portraitQuery.matches ? 'portrait' : 'landscape' })
if (!abilities.webm) recordButton.disabled = true
noteMode()

document.getElementById('view')!.replaceChildren(root)
void load()

/**
 * The effects feature's client side. It registers:
 * - a studio plugin: `camera()` runs the camera through the pipeline (web/src/effects-pipeline.ts) or replaces it with
 *   an avatar, `mic()` applies noise suppression (web/src/effects-audio.ts), `panel()` chooses all of it with a live
 *   preview, `stage()` draws the draggable bubble over the studio stage (double-click fills the screen), and
 *   `onState('saved')` stores the take's bubble layout as effects.json through /api/effects/<id>;
 * - a player layer that applies a recording's layout to the player's camera bubble (shape, size, place, frame, the
 *   spans where it is hidden or fills the picture), and shows the avatar when the recording has no camera;
 * - two commands: hide or show the bubble, fill the screen with the camera.
 * Choices are remembered per viewer (localStorage `formrec.effects`, effects-layout.ts); the bubble's shape, size,
 * place, frame and mirroring also go to /api/effects/-/prefs for the desktop app's and the extension's bubbles.
 */
import { token } from '../api.js'
import { h } from '../dom.js'
import { peak, toBar } from '../meter.js'
import { button, field, icon, panel, toggle } from '../view-kit.js'
import { commands, playerActions, playerLayers, settingsSections, studioPlugins, viewRoutes, type PlayerContext, type StudioContext } from './registry.js'
import {
  bubbleVars, CORNERS, dropPosition, FILTERS, initials, loadPrefs, NOISE_MODES, savePrefs, SHAPES, SpanClock, spanAt,
  type Avatar, type Bubble, type Capture, type Effects, type NoiseMode, type Prefs, type Span,
} from '../effects-layout.js'
import { avatarStream, Pipeline, PRESETS, type CameraEffects } from '../effects-pipeline.js'
import { loudness, processMic, type ProcessedMic } from '../effects-audio.js'
import { createPlayerFilter } from '../effects-noise-player.js'

let prefs: Prefs = loadPrefs()
/** True when the microphone could not be processed and the take is recorded as the browser gave it. */
let micFailed = false

/** What runs now: at most one pipeline, one avatar, one processed microphone, one take's span clock. */
const live: {
  pipeline?: Pipeline
  avatar?: { stream: MediaStream; stop(): void }
  mic?: ProcessedMic
  preview?: MediaStream
  clock: SpanClock
  mode: 'none' | Span['mode']
  stages: Set<HTMLElement>
  views: Set<{ setStream(s: MediaStream | undefined, mic?: MediaStream): void; refresh(): void }>
  segmentation: Capture['segmentation']
} = { clock: new SpanClock(), mode: 'none', stages: new Set(), views: new Set(), segmentation: 'none' }

const SHAPE_LABEL: Record<Bubble['shape'], string> = { circle: 'Circle', rounded: 'Rounded square', square: 'Square', portrait: 'Portrait', landscape: 'Landscape' }
const CORNER_LABEL: Record<string, string> = { 'top-left': 'Top left', 'top-right': 'Top right', 'bottom-left': 'Bottom left', 'bottom-right': 'Bottom right' }
const FILTER_LABEL: Record<string, string> = { none: 'None', vivid: 'Vivid', mono: 'Mono', chrome: 'Chrome', warm: 'Warm', vibey: 'Vibey', rainbow: 'Rainbow' }
const FRAME_LABEL: Record<string, string> = { none: 'No frame', ring: 'Ring', thick: 'Thick ring', glow: 'Glow', double: 'Double' }
const BG_LABEL: Record<string, string> = { none: 'None', blur: 'Blur', color: 'Colour', preset: 'Preset', image: 'Picture' }

function cameraEffects(p: Prefs): CameraEffects {
  const fx: CameraEffects = { mirror: p.mirror, filter: p.filter, touchUp: p.touchUp, autoLight: p.autoLight, background: p.background, backgroundColor: p.backgroundColor, preset: p.preset }
  if (p.backgroundImage) fx.backgroundImage = p.backgroundImage
  return fx
}

/** Set the bubble's data attributes and custom properties on a stage box (the studio's or the player's). */
export function applyBubble(el: HTMLElement, bubble: Bubble): void {
  if (el.dataset['effectsBubble'] !== bubble.shape) el.dataset['effectsBubble'] = bubble.shape
  if (el.dataset['effectsFrame'] !== bubble.frame.style) el.dataset['effectsFrame'] = bubble.frame.style
  for (const [k, v] of Object.entries(bubbleVars(bubble))) el.style.setProperty(k, v)
  el.style.setProperty('--fx-frame-color', bubble.frame.color)
}

function setSpan(el: HTMLElement, mode: 'none' | Span['mode']): void {
  if ((el.dataset['effectsSpan'] ?? 'none') !== mode) el.dataset['effectsSpan'] = mode
}

let sharePending: ReturnType<typeof setTimeout> | undefined

/**
 * The bubble choices also go to the server (PUT /api/effects/-/prefs), for the camera bubbles outside this page: the
 * desktop app's floating bubble and the browser extension's. Sent once the person stops changing them for a moment.
 */
function shareBubble(): void {
  clearTimeout(sharePending)
  sharePending = setTimeout(() => {
    void fetch('/api/effects/-/prefs', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bubble: prefs.bubble, mirror: prefs.mirror }),
    }).catch(() => undefined)
  }, 400)
}

function update(change: Partial<Prefs>): void {
  prefs = { ...prefs, ...change }
  savePrefs(prefs)
  if ('bubble' in change || 'mirror' in change) shareBubble()
  if (live.pipeline) live.pipeline.effects = cameraEffects(prefs)
  if ('noiseStrength' in change) live.mic?.setStrength(prefs.noiseStrength)
  for (const s of live.stages) applyBubble(s, prefs.bubble)
  for (const v of live.views) v.refresh()
  for (const sync of noiseViews) sync()
}

function setMode(mode: 'none' | Span['mode']): void {
  if (live.mode !== 'none') live.clock.set(live.mode, false)
  live.mode = mode
  if (mode !== 'none') live.clock.set(mode, true)
  for (const s of live.stages) setSpan(s, mode)
  for (const v of live.views) v.refresh()
}

function stopPreview(): void {
  if (!live.preview) return
  live.preview.getTracks().forEach((t) => t.stop())
  live.preview = undefined
}

function stopAll(): void {
  live.pipeline?.stop()
  live.pipeline = undefined
  live.avatar?.stop()
  live.avatar = undefined
  live.mic?.stop()
  live.mic = undefined
  stopPreview()
}

/**
 * The camera stream the studio records: the pipeline's, the avatar's, or (if processing cannot start) the camera's own.
 * Android's window records a camera take with effects through it too (web/src/android.ts).
 */
export async function processCamera(stream: MediaStream, signal: AbortSignal): Promise<MediaStream> {
  stopPreview()
  live.pipeline?.stop()
  live.avatar?.stop()
  if (prefs.source === 'avatar') {
    stream.getVideoTracks().forEach((t) => t.stop())
    live.avatar = avatarStream(prefs.avatar, initials(prefs.avatar.name))
    signal.addEventListener('abort', () => live.avatar?.stop(), { once: true })
    for (const v of live.views) v.setStream(live.avatar.stream, live.mic?.stream)
    return live.avatar.stream
  }
  try {
    const pipeline = new Pipeline(stream, cameraEffects(prefs))
    live.pipeline = pipeline
    signal.addEventListener('abort', () => pipeline.stop(), { once: true })
    for (const v of live.views) v.setStream(pipeline.stream, live.mic?.stream)
    return pipeline.stream
  } catch (error) {
    for (const v of live.views) v.setStream(stream, live.mic?.stream)
    console.warn(`formrec effects: the camera is recorded as it is (${(error as Error).message})`)
    return stream
  }
}

// ---------- the studio panel ----------

function select<T extends string>(attr: string, values: readonly T[], labels: Record<string, string>, current: T, onChange: (v: T) => void): HTMLSelectElement {
  const el = h('select', { [attr]: '' }, ...values.map((v) => h('option', { value: v }, labels[v] ?? v))) as HTMLSelectElement
  el.value = current
  el.addEventListener('change', () => onChange(el.value as T))
  return el
}

function switchRow(label: string, attr: string, on: boolean, onChange: (v: boolean) => void, hint?: string): { el: HTMLElement; input: HTMLInputElement } {
  const input = h('input', { [attr]: '' }) as HTMLInputElement
  input.checked = on
  input.addEventListener('change', () => onChange(input.checked))
  return { el: h('label', { class: 'fx-switch-row' }, h('span', { class: 'fx-switch-text' }, h('span', {}, label), hint ? h('span', { class: 'rv-hint' }, hint) : null), toggle(input)), input }
}

const NOISE_LABEL: Record<NoiseMode, string> = { off: 'Off', gate: 'Light gate', ml: 'ML suppression' }
const NOISE_NOTE: Record<NoiseMode, string> = {
  off: 'The voice is recorded as the microphone gives it.',
  gate: 'Turns the room down between words; steady hiss and hum go.',
  ml: 'A neural network (RNNoise) clears noise from under the voice.',
}

/** Where the noise controls live (the studio panel, Settings): all of them follow `prefs`. */
const noiseViews = new Set<() => void>()

/**
 * Off, Light gate or ML suppression and, for ML, how much cleaned voice is mixed in. The strength slider and the note
 * keep their size in every mode (the slider is dimmed when it does not apply), so choosing a mode moves nothing.
 */
function noiseControls(): { el: HTMLElement; seg: HTMLElement; strength: HTMLInputElement; note: HTMLElement; sync(): void } {
  const seg = h('div', { class: 'rv-seg fx-seg fx-noise-seg', role: 'group', 'aria-label': 'Noise suppression', 'data-effects-noise-mode': '' },
    ...NOISE_MODES.map((m) => h('button', { type: 'button', class: 'rv-seg-item', 'data-value': m, 'aria-pressed': String(prefs.noiseMode === m) }, NOISE_LABEL[m])))
  seg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('[data-value]')?.dataset['value'] as NoiseMode | undefined
    if (v) update({ noiseMode: v, strongNoiseFilter: v !== 'off' })
  })
  const strength = h('input', { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(prefs.noiseStrength * 100)), 'data-effects-noise-strength': '', 'aria-label': 'Noise suppression strength' }) as HTMLInputElement
  strength.addEventListener('input', () => update({ noiseStrength: Number(strength.value) / 100 }))
  const note = h('p', { class: 'rv-hint fx-noise-note', 'data-effects-noise-note': '' }, NOISE_NOTE[prefs.noiseMode])
  const sync = (): void => {
    for (const b of seg.querySelectorAll<HTMLElement>('[data-value]')) b.setAttribute('aria-pressed', String(b.dataset['value'] === prefs.noiseMode))
    strength.classList.toggle('is-off', prefs.noiseMode !== 'ml')
    strength.disabled = prefs.noiseMode !== 'ml'
    const value = String(Math.round(prefs.noiseStrength * 100))
    if (strength.value !== value) strength.value = value
    if (note.textContent !== NOISE_NOTE[prefs.noiseMode]) note.textContent = NOISE_NOTE[prefs.noiseMode]
  }
  noiseViews.add(sync)
  sync()
  return { el: h('div', { class: 'fx-noise', 'data-effects-noise': '' }, field('Noise suppression', seg), field('Strength', strength), note), seg, strength, note, sync }
}

/** A picture file as a data URL, scaled down to fit width x height (cover for avatars, contain for backgrounds). */
async function pictureData(file: File, width: number, height: number, type: 'image/png' | 'image/jpeg', cover: boolean): Promise<string> {
  const bitmap = await createImageBitmap(file)
  const scale = cover ? Math.max(width / bitmap.width, height / bitmap.height) : Math.min(1, width / bitmap.width, height / bitmap.height)
  const w = cover ? width : Math.max(1, Math.round(bitmap.width * scale))
  const hgt = cover ? height : Math.max(1, Math.round(bitmap.height * scale))
  const c = h('canvas', { width: String(w), height: String(hgt) }) as HTMLCanvasElement
  c.getContext('2d')!.drawImage(bitmap, (w - bitmap.width * scale) / 2, (hgt - bitmap.height * scale) / 2, bitmap.width * scale, bitmap.height * scale)
  bitmap.close()
  return c.toDataURL(type, 0.85)
}

function filePicker(attr: string, onFile: (f: File) => void): HTMLInputElement {
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', class: 'fx-file', [attr]: '' }) as HTMLInputElement
  input.addEventListener('change', () => { const f = input.files?.[0]; if (f) onFile(f); input.value = '' })
  return input
}

function effectsPanel(ctx: StudioContext): HTMLElement {
  // The choices this browser remembers are the ones the next take uses: hand them to the bubbles outside the page too.
  shareBubble()
  // The preview: a reserved 16:9 box with the processed picture inside the chosen bubble shape.
  const video = h('video', { class: 'fx-preview-video', autoplay: true, playsinline: true, 'data-effects-preview-video': '' }) as HTMLVideoElement
  video.muted = true
  const empty = h('div', { class: 'fx-preview-empty', 'data-effects-preview-empty': '' }, icon('camera', 20), h('span', {}, 'Preview your camera here'))
  const previewBox = h('div', { class: 'fx-preview', 'data-effects-preview': '' }, empty, h('div', { class: 'fx-preview-bubble', 'data-effects-preview-bubble': '' }, video))
  const tryBtn = h('button', { type: 'button', class: 'rv-btn rv-ghost fx-try', 'data-effects-try': '' }, icon('camera', 14), h('span', { class: 'rv-label' }, 'Preview')) as HTMLButtonElement

  // Meter with the too-loud state (Loom's red waveform).
  const fill = h('span', { class: 'fx-meter-fill' })
  const meter = h('div', { class: 'fx-meter', role: 'meter', 'aria-label': 'Microphone level', 'data-effects-meter': '', 'data-level': 'quiet' }, h('span', { class: 'fx-meter-track' }, fill))
  const meterNote = h('span', { class: 'fx-meter-note', 'data-effects-meter-note': '' }, 'No microphone yet')
  let meterStop = (): void => undefined
  const watchMic = (stream: MediaStream | undefined): void => {
    meterStop()
    if (!stream || stream.getAudioTracks().length === 0) return
    const ac = new AudioContext()
    const analyser = ac.createAnalyser()
    analyser.fftSize = 1024
    ac.createMediaStreamSource(stream).connect(analyser)
    const buf = new Float32Array(analyser.fftSize)
    let shown = 0
    let frame = 0
    let loudUntil = 0
    const draw = (): void => {
      analyser.getFloatTimeDomainData(buf)
      const p = peak(buf)
      shown = Math.max(toBar(p), shown * 0.9)
      fill.style.transform = `scaleX(${shown.toFixed(3)})`
      const now = performance.now()
      let level = loudness(p)
      if (level === 'loud') loudUntil = now + 800
      else if (now < loudUntil) level = 'loud'
      if (meter.dataset['level'] !== level) {
        meter.dataset['level'] = level
        meterNote.textContent = level === 'loud' ? 'Too loud: move back or turn the input down' : level === 'quiet' ? 'Barely picked up' : 'Picking you up'
      }
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    meterStop = () => { cancelAnimationFrame(frame); void ac.close().catch(() => undefined); meterStop = () => undefined }
  }

  const status = h('p', { class: 'fx-status rv-hint', 'data-effects-status': '' }, 'Effects apply to the camera before it is recorded.')

  // Camera source and avatar.
  const sourceSeg = h('div', { class: 'rv-seg fx-seg', role: 'group', 'aria-label': 'Bubble picture', 'data-effects-source': '' },
    ...(['camera', 'avatar'] as const).map((s) => h('button', { type: 'button', class: 'rv-seg-item', 'data-value': s, 'aria-pressed': String(prefs.source === s) }, s === 'camera' ? 'Camera' : 'Avatar')))
  sourceSeg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('[data-value]')?.dataset['value'] as Prefs['source'] | undefined
    if (v) update({ source: v })
  })
  const nameInput = h('input', { placeholder: 'Your name, for initials', value: prefs.avatar.name, 'data-effects-avatar-name': '', maxlength: '80' }) as HTMLInputElement
  nameInput.addEventListener('input', () => update({ avatar: { ...prefs.avatar, name: nameInput.value } }))
  const avatarColor = h('input', { type: 'color', value: prefs.avatar.color, 'data-effects-avatar-color': '', 'aria-label': 'Avatar colour' }) as HTMLInputElement
  avatarColor.addEventListener('input', () => update({ avatar: { ...prefs.avatar, color: avatarColor.value } }))
  const avatarFile = filePicker('data-effects-avatar-file', (f) => void pictureData(f, 256, 256, 'image/png', true).then((image) => update({ avatar: { ...prefs.avatar, image } })))
  const avatarClear = h('button', { type: 'button', class: 'rv-btn rv-ghost', 'data-effects-avatar-clear': '' }, 'Use initials') as HTMLButtonElement
  avatarClear.addEventListener('click', () => { const { image: _drop, ...rest } = prefs.avatar; void _drop; update({ avatar: rest }) })
  const avatarChip = h('span', { class: 'fx-avatar-chip', 'data-effects-avatar-chip': '' })
  const avatarRow = h('div', { class: 'fx-row fx-avatar-row', 'data-effects-avatar-row': '' }, avatarChip, nameInput, avatarColor,
    h('label', { class: 'rv-btn rv-ghost fx-file-btn' }, 'Picture', avatarFile), avatarClear)

  const mirror = switchRow('Mirror', 'data-effects-mirror', prefs.mirror, (v) => update({ mirror: v }), 'Set before recording; text behind you reads backwards when on')
  const filter = select('data-effects-filter', FILTERS, FILTER_LABEL, prefs.filter, (v) => update({ filter: v }))
  const touch = h('input', { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(prefs.touchUp * 100)), 'data-effects-touchup': '', 'aria-label': 'Touch up' }) as HTMLInputElement
  touch.addEventListener('input', () => update({ touchUp: Number(touch.value) / 100 }))
  const autoLight = switchRow('Auto lighting', 'data-effects-autolight', prefs.autoLight, (v) => update({ autoLight: v }), 'Brightens a dim room from each frame\'s levels')
  const background = select('data-effects-background', ['none', 'blur', 'color', 'preset', 'image'] as const, BG_LABEL, prefs.background, (v) => update({ background: v }))
  const bgColor = h('input', { type: 'color', value: prefs.backgroundColor, 'data-effects-bg-color': '', 'aria-label': 'Background colour' }) as HTMLInputElement
  bgColor.addEventListener('input', () => update({ backgroundColor: bgColor.value }))
  const preset = h('select', { 'data-effects-preset': '' }, ...PRESETS.map((p, i) => h('option', { value: String(i) }, p.name))) as HTMLSelectElement
  preset.value = String(prefs.preset)
  preset.addEventListener('change', () => update({ preset: Number(preset.value) }))
  const bgFile = filePicker('data-effects-bg-file', (f) => void pictureData(f, 1280, 720, 'image/jpeg', true).then((backgroundImage) => update({ backgroundImage })))
  const bgRow = h('div', { class: 'fx-row', 'data-effects-bg-row': '' }, background, bgColor, preset, h('label', { class: 'rv-btn rv-ghost fx-file-btn', 'data-effects-bg-pick': '' }, 'Picture', bgFile))

  // The bubble.
  const shapeSeg = h('div', { class: 'rv-seg fx-seg', role: 'group', 'aria-label': 'Bubble shape', 'data-effects-shape': '' },
    ...SHAPES.map((s) => h('button', { type: 'button', class: 'rv-seg-item', 'data-value': s, title: SHAPE_LABEL[s], 'aria-label': SHAPE_LABEL[s], 'aria-pressed': String(prefs.bubble.shape === s) }, h('span', { class: 'fx-shape-icon', 'data-shape': s }))))
  shapeSeg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('[data-value]')?.dataset['value'] as Bubble['shape'] | undefined
    if (v) update({ bubble: { ...prefs.bubble, shape: v } })
  })
  const size = h('input', { type: 'range', min: '1', max: '5', step: '1', value: String(prefs.bubble.size), 'data-effects-size': '', 'aria-label': 'Bubble size' }) as HTMLInputElement
  size.addEventListener('input', () => update({ bubble: { ...prefs.bubble, size: Number(size.value) } }))
  const cornerSeg = h('div', { class: 'fx-corners', role: 'group', 'aria-label': 'Bubble corner', 'data-effects-corner': '' },
    ...CORNERS.map((c) => h('button', { type: 'button', class: 'fx-corner', 'data-value': c, title: CORNER_LABEL[c], 'aria-label': CORNER_LABEL[c], 'aria-pressed': 'false' })))
  cornerSeg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('[data-value]')?.dataset['value'] as (typeof CORNERS)[number] | undefined
    if (v) update({ bubble: { ...prefs.bubble, position: { corner: v } } })
  })
  const frame = select('data-effects-frame', ['none', 'ring', 'thick', 'glow', 'double'] as const, FRAME_LABEL, prefs.bubble.frame.style, (v) => update({ bubble: { ...prefs.bubble, frame: { ...prefs.bubble.frame, style: v } } }))
  const frameColor = h('input', { type: 'color', value: prefs.bubble.frame.color, 'data-effects-frame-color': '', 'aria-label': 'Frame colour' }) as HTMLInputElement
  frameColor.addEventListener('input', () => update({ bubble: { ...prefs.bubble, frame: { ...prefs.bubble.frame, color: frameColor.value } } }))
  const hideBtn = h('button', { type: 'button', class: 'rv-btn rv-ghost', 'data-effects-hide': '', 'aria-pressed': 'false' }, 'Hide bubble') as HTMLButtonElement
  hideBtn.addEventListener('click', () => setMode(live.mode === 'hidden' ? 'none' : 'hidden'))
  const fillBtn = h('button', { type: 'button', class: 'rv-btn rv-ghost', 'data-effects-fill': '', 'aria-pressed': 'false' }, 'Fill the screen') as HTMLButtonElement
  fillBtn.addEventListener('click', () => setMode(live.mode === 'fill' ? 'none' : 'fill'))

  // The microphone.
  const ns = switchRow('Browser noise filter', 'data-effects-ns', prefs.noiseSuppression, (v) => update({ noiseSuppression: v }), 'The browser\'s built-in filter, applied while recording')
  const ec = switchRow('Echo cancellation', 'data-effects-ec', prefs.echoCancellation, (v) => update({ echoCancellation: v }), 'Keep on when a call plays through speakers')
  const agc = switchRow('Automatic gain', 'data-effects-agc', prefs.autoGainControl, (v) => update({ autoGainControl: v }))
  const noise = noiseControls()

  const refresh = (): void => {
    for (const b of sourceSeg.querySelectorAll<HTMLElement>('[data-value]')) b.setAttribute('aria-pressed', String(b.dataset['value'] === prefs.source))
    for (const b of shapeSeg.querySelectorAll<HTMLElement>('[data-value]')) b.setAttribute('aria-pressed', String(b.dataset['value'] === prefs.bubble.shape))
    const corner = 'corner' in prefs.bubble.position ? prefs.bubble.position.corner : ''
    for (const b of cornerSeg.querySelectorAll<HTMLElement>('[data-value]')) b.setAttribute('aria-pressed', String(b.dataset['value'] === corner))
    avatarRow.classList.toggle('is-off', prefs.source !== 'avatar')
    const text = initials(prefs.avatar.name) || '?'
    if (avatarChip.textContent !== text) avatarChip.textContent = text
    avatarChip.style.setProperty('--fx-avatar-color', prefs.avatar.color)
    avatarClear.disabled = !prefs.avatar.image
    bgColor.classList.toggle('is-off', prefs.background !== 'color')
    preset.classList.toggle('is-off', prefs.background !== 'preset')
    bgRow.querySelector('[data-effects-bg-pick]')?.classList.toggle('is-off', prefs.background !== 'image')
    hideBtn.setAttribute('aria-pressed', String(live.mode === 'hidden'))
    fillBtn.setAttribute('aria-pressed', String(live.mode === 'fill'))
    applyBubble(previewBox, prefs.bubble)
    setSpan(previewBox, live.mode)
    tryBtn.disabled = Boolean(live.pipeline || live.avatar)
    noise.sync()
  }

  const view = {
    setStream(s: MediaStream | undefined, mic?: MediaStream) {
      if (video.srcObject !== (s ?? null)) video.srcObject = s ?? null
      empty.hidden = Boolean(s)
      watchMic(mic)
      refresh()
    },
    refresh,
  }
  live.views.add(view)

  tryBtn.addEventListener('click', () => void (async () => {
    tryBtn.disabled = true
    try {
      const cam = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } })
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: prefs.echoCancellation, noiseSuppression: prefs.noiseSuppression, autoGainControl: prefs.autoGainControl } }).catch(() => undefined)
      const ac = new AbortController()
      ctx.signal.addEventListener('abort', () => ac.abort(), { once: true })
      const out = await processCamera(cam, ac.signal)
      live.preview = new MediaStream([...out.getTracks(), ...(mic?.getTracks() ?? [])])
      view.setStream(out, mic)
    } catch (error) {
      status.textContent = `The camera could not be opened: ${(error as Error).message}`
      tryBtn.disabled = false
    }
  })())

  const tick = setInterval(() => {
    const p = live.pipeline
    let text = 'Effects apply to the camera before it is recorded.'
    if (p?.running) {
      const t = p.stats()
      const seg = p.segmentation === 'browser' ? ', background by the camera' : p.segmentation === 'builtin' ? ', built-in segmentation' : ''
      text = t.frames === 0 ? 'Starting the camera effects...' : `${p.width}x${p.height}, ${t.meanMs.toFixed(1)} ms a frame (p95 ${t.p95Ms.toFixed(1)})${p.webgl ? '' : ', no WebGL: filters and mirror only'}${seg}`
      live.segmentation = p.segmentation
    } else if (live.avatar) text = 'Recording your avatar in place of the camera.'
    if (status.textContent !== text) status.textContent = text
  }, 1000)
  ctx.signal.addEventListener('abort', () => {
    clearInterval(tick)
    meterStop()
    noiseViews.delete(noise.sync)
    live.views.delete(view)
    stopAll()
  }, { once: true })
  refresh()

  return panel('Camera and effects', 'camera', [
    previewBox,
    h('div', { class: 'fx-row fx-row-split' }, tryBtn, status),
    field('Bubble picture', sourceSeg),
    avatarRow,
    h('div', { class: 'fx-grid' },
      field('Filter', filter),
      field('Touch up', touch),
    ),
    mirror.el,
    autoLight.el,
    field('Background', bgRow),
    h('h4', { class: 'fx-subhead' }, 'Bubble'),
    field('Shape', shapeSeg),
    h('div', { class: 'fx-grid' },
      field('Size', size),
      field('Corner', cornerSeg, 'Or drag the bubble on the stage'),
    ),
    field('Frame', h('div', { class: 'fx-row' }, frame, frameColor)),
    h('div', { class: 'fx-row', 'data-effects-spans': '' }, hideBtn, fillBtn),
    h('h4', { class: 'fx-subhead' }, 'Microphone'),
    h('div', { class: 'fx-row fx-meter-row' }, icon('mic', 14), meter, meterNote),
    ns.el, ec.el, agc.el, noise.el,
  ], { 'data-effects-panel': '' })
}

// ---------- the studio stage: the draggable bubble ----------

function studioStage(ctx: StudioContext, stage: HTMLElement): HTMLElement | null {
  live.stages.add(stage)
  applyBubble(stage, prefs.bubble)
  setSpan(stage, live.mode)
  const handle = h('div', { class: 'fx-handle', 'data-effects-handle': '', title: 'Drag to move the bubble; double-click to fill the screen' })
  const layer = h('div', { class: 'fx-stage-layer', 'data-effects-stage': '' }, handle)
  let drag: { id: number } | undefined
  handle.addEventListener('pointerdown', (e) => {
    drag = { id: e.pointerId }
    handle.setPointerCapture(e.pointerId)
    layer.dataset['dragging'] = ''
  })
  handle.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return
    const box = layer.getBoundingClientRect()
    const position = dropPosition(e.clientX - box.left, e.clientY - box.top, box.width, box.height, prefs.bubble)
    prefs = { ...prefs, bubble: { ...prefs.bubble, position } }
    for (const s of live.stages) applyBubble(s, prefs.bubble)
  })
  const end = (): void => {
    if (!drag) return
    drag = undefined
    delete layer.dataset['dragging']
    update({ bubble: prefs.bubble })
  }
  handle.addEventListener('pointerup', end)
  handle.addEventListener('pointercancel', end)
  handle.addEventListener('dblclick', () => setMode(live.mode === 'fill' ? 'none' : 'fill'))
  ctx.signal.addEventListener('abort', () => live.stages.delete(stage), { once: true })
  return layer
}

// ---------- saving the layout with the recording ----------

async function call(path: string, method: string, body?: BodyInit, type = 'application/json'): Promise<unknown> {
  const res = await fetch(path, { method, headers: { Authorization: `Bearer ${token()}`, ...(body ? { 'Content-Type': type } : {}) }, ...(body ? { body } : {}) })
  const reply = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(reply.error ?? res.statusText)
  return reply
}

async function dataUrlToPng(url: string): Promise<Blob> {
  const img = new Image()
  img.src = url
  await img.decode()
  const c = h('canvas', { width: '256', height: '256' }) as HTMLCanvasElement
  c.getContext('2d')!.drawImage(img, 0, 0, 256, 256)
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('no picture'))), 'image/png'))
}

/** The take's layout, as the PUT /api/effects/<id> body. */
export function layoutPatch(p: Prefs, spans: Span[], segmentation: Capture['segmentation'], avatar: Avatar | undefined, noiseMode: NoiseMode = p.noiseMode): Partial<Effects> {
  const capture: Capture = {
    source: p.source, mirror: p.mirror, filter: p.filter, touchUp: p.touchUp, autoLight: p.autoLight, background: p.background,
    segmentation, noiseSuppression: p.noiseSuppression, strongNoiseFilter: noiseMode !== 'off', noiseMode, noiseStrength: p.noiseStrength,
  }
  return { bubble: p.bubble, spans, capture, ...(avatar ? { avatar } : {}) }
}

async function saveLayout(id: string): Promise<void> {
  const spans = live.clock.stop()
  const base = `/api/effects/${encodeURIComponent(id)}`
  let avatar: Avatar | undefined
  if (prefs.source === 'avatar') {
    if (prefs.avatar.image) {
      await call(`${base}/avatar`, 'PUT', await dataUrlToPng(prefs.avatar.image), 'image/png')
      avatar = { kind: 'image', file: 'effects-avatar.png' }
    } else {
      const text = initials(prefs.avatar.name)
      if (text) avatar = { kind: 'initials', text, color: prefs.avatar.color }
    }
  }
  // What actually ran: ML suppression that fell back to the gate is stored as the gate.
  await call(base, 'PUT', JSON.stringify(layoutPatch(prefs, spans, live.segmentation, avatar, live.mic?.applied.noiseMode ?? (micFailed ? 'off' : prefs.noiseMode))))
}

function onState(state: 'recording' | 'paused' | 'stopped' | 'saved', _ctx: StudioContext, savedId?: string): void {
  if (state === 'recording') {
    if (!live.clock.recording) {
      live.clock = new SpanClock()
      live.clock.start()
      if (live.mode !== 'none') live.clock.set(live.mode, true)
    } else live.clock.resume()
  } else if (state === 'paused' || state === 'stopped') live.clock.pause()
  else if (state === 'saved' && savedId) {
    void saveLayout(savedId).catch((error: Error) => console.warn(`formrec effects: the bubble layout was not saved (${error.message})`))
  }
}

studioPlugins.add({
  id: 'effects',
  order: 20,
  panel: effectsPanel,
  camera: (stream, ctx) => processCamera(stream, ctx.signal),
  mic: async (stream, ctx) => {
    live.mic?.stop()
    micFailed = false
    try {
      const mic = await processMic(stream, prefs)
      live.mic = mic
      ctx.signal.addEventListener('abort', () => mic.stop(), { once: true })
      const shown = live.pipeline?.stream ?? live.avatar?.stream
      for (const v of live.views) v.setStream(shown, mic.stream)
      return mic.stream
    } catch {
      micFailed = true
      return stream
    }
  },
  stage: studioStage,
  onState,
})

// ---------- the player: the recording's layout on its bubble ----------

function avatarEl(ctx: PlayerContext, avatar: Avatar): HTMLElement {
  if (avatar.kind === 'image') {
    return h('img', { class: 'bubble fx-avatar', src: ctx.src(avatar.file), alt: '', width: '256', height: '256', 'data-effects-avatar': 'image' })
  }
  const el = h('div', { class: 'bubble fx-avatar fx-avatar-initials', 'data-effects-avatar': 'initials' }, avatar.text)
  el.style.setProperty('--fx-avatar-color', avatar.color)
  return el
}

playerLayers.add({
  id: 'effects-bubble',
  order: 10,
  place: 'stage',
  render(ctx) {
    const box = ctx.stage
    const composed = box.querySelector<HTMLElement>('.composed')
    const bubble = composed?.querySelector<HTMLVideoElement>('video.bubble')
    const screenMain = ctx.rec.tracks?.find((t) => t.file === ctx.rec.video)?.kind === 'screen'
    if (!composed || (!bubble && !screenMain)) return null
    // Until the layout arrives the bubble is held invisible (not moved), so it never jumps from one place to another.
    box.dataset['effectsBubble'] = 'loading'
    let spans: Span[] = []
    const show = (fx: Effects): void => {
      applyBubble(box, fx.bubble)
      spans = fx.spans
      setSpan(box, spanAt(spans, ctx.now())?.mode ?? 'none')
      if (!bubble && fx.avatar) composed.append(avatarEl(ctx, fx.avatar))
    }
    const fallback = setTimeout(() => { if (box.dataset['effectsBubble'] === 'loading') applyBubble(box, prefsDefault()) }, 2500)
    void call(`/api/effects/${encodeURIComponent(ctx.rec.id)}`, 'GET')
      .then((reply) => show((reply as { effects: Effects }).effects))
      .catch(() => applyBubble(box, prefsDefault()))
      .finally(() => clearTimeout(fallback))
    ctx.onTime((ms) => setSpan(box, spanAt(spans, ms)?.mode ?? 'none'))
    return null
  },
})

function prefsDefault(): Bubble {
  return { shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } }
}

// ---------- #/effects: try the camera and the bubble before recording ----------

/** A camera check outside the studio: the panel beside a stage that shows the bubble over a stand-in screen. */
function effectsView(): HTMLElement {
  const life = new AbortController()
  window.addEventListener('formrec:leave', () => life.abort(), { once: true })
  const ctx: StudioContext = { mode: 'screen', signal: life.signal }
  const bubble = h('video', { class: 'bubble', autoplay: true, playsinline: true, 'data-effects-check-bubble': '' }) as HTMLVideoElement
  bubble.muted = true
  const screen = h('div', { class: 'main fx-check-screen', 'data-effects-check-screen': '' },
    h('span', { class: 'fx-check-bar' }), h('span', { class: 'fx-check-line' }), h('span', { class: 'fx-check-line is-short' }), h('span', { class: 'fx-check-line' }))
  const box = h('div', { class: 'rv-stage-screen' }, h('div', { class: 'composed' }, screen, bubble))
  const stage = h('div', { class: 'stage rv-stage', 'data-effects-check-stage': '' }, box)
  const overlay = studioStage(ctx, stage)
  if (overlay) stage.append(overlay)
  const mirror = { setStream: (s: MediaStream | undefined) => { if (bubble.srcObject !== (s ?? null)) bubble.srcObject = s ?? null }, refresh: () => undefined }
  live.views.add(mirror)
  life.signal.addEventListener('abort', () => live.views.delete(mirror), { once: true })
  return h('section', { class: 'rv studio', 'data-view': 'effects' },
    h('header', { class: 'rv-viewhead' },
      h('div', {}, h('h1', {}, 'Camera and effects'), h('p', { class: 'rv-sub' }, 'Choose how your camera looks and where its bubble sits; the studio records with these choices.'))),
    h('div', { class: 'studio-grid rv-studio' },
      h('div', { class: 'rv-studio-main' }, stage),
      h('aside', { class: 'rv-studio-side' }, effectsPanel(ctx)),
    ),
  )
}

viewRoutes.add({ id: 'effects', pattern: /^\/effects$/, title: 'Camera and effects', view: () => effectsView() })

commands.add({ id: 'effects.hide-bubble', label: 'Hide or show the camera bubble', run: () => setMode(live.mode === 'hidden' ? 'none' : 'hidden') })
commands.add({ id: 'effects.fill-bubble', label: 'Fill the screen with the camera', run: () => setMode(live.mode === 'fill' ? 'none' : 'fill') })

// ---------- the player's Noise filter (Loom's R2-15): this recording, played through the suppressor ----------

interface NoiseFilterState { enabled: boolean; setting: boolean | null; default: boolean }

/**
 * A button in the player's header. The recording's own setting (or the workspace default) decides whether the filter is
 * on when the player opens; the button changes it for this recording, and the sound changes at once without pausing,
 * seeking or rebuilding anything (effects-noise-player.ts). The button is the same size in every state.
 */
playerActions.add({
  id: 'effects-noise-filter',
  order: 40,
  render(ctx) {
    const el = button('Noise filter', 'wave', { class: 'rv-ghost fx-noise-filter', 'data-effects-noise-filter': '', 'aria-pressed': 'false', disabled: true, title: 'Play this recording through the noise filter. Downloads keep the original sound.' })
    el.dataset['state'] = 'loading'
    const filter = createPlayerFilter(ctx.stage, {
      elements: () => ctx.media().filter((m) => !m.muted),
      signal: ctx.signal,
      onChange: () => { el.dataset['state'] = filter.state() + (filter.fellBack() ? '-gate' : '') },
    })
    // Not an attribute (it changes fifteen times a second): tests and the console read the live levels from the element.
    Object.defineProperty(el, 'noiseLevels', { value: () => filter.levels() })
    const show = (on: boolean): void => {
      el.setAttribute('aria-pressed', String(on))
      filter.setEnabled(on)
    }
    const base = `/api/effects/${encodeURIComponent(ctx.rec.id)}/noise-filter`
    void call(base, 'GET').then((r) => {
      show((r as NoiseFilterState).enabled)
      el.disabled = false
    }).catch(() => { el.dataset['state'] = 'unavailable' })
    el.addEventListener('click', () => {
      const next = el.getAttribute('aria-pressed') !== 'true'
      show(next)
      void call(base, 'PUT', JSON.stringify({ enabled: next })).catch((error: Error) => {
        show(!next)
        console.warn(`formrec effects: the noise filter setting was not saved (${error.message})`)
      })
    })
    return el
  },
})

// ---------- Settings, Effects: microphone noise suppression and the playback default ----------

/** Peak level of a stream as a bar, drawn into `fill` once a frame until `stop`. */
function drawLevel(stream: MediaStream, fill: HTMLElement, ac: AudioContext): () => void {
  const analyser = ac.createAnalyser()
  analyser.fftSize = 1024
  ac.createMediaStreamSource(stream).connect(analyser)
  const buf = new Float32Array(analyser.fftSize)
  let shown = 0
  let frame = 0
  const draw = (): void => {
    analyser.getFloatTimeDomainData(buf)
    shown = Math.max(toBar(peak(buf)), shown * 0.9)
    fill.style.transform = `scaleX(${shown.toFixed(3)})`
    frame = requestAnimationFrame(draw)
  }
  frame = requestAnimationFrame(draw)
  return () => { cancelAnimationFrame(frame); fill.style.transform = 'scaleX(0)' }
}

function effectsSettings(): HTMLElement {
  const noise = noiseControls()
  const row = (label: string, detail: HTMLElement | string, control: HTMLElement): HTMLElement =>
    h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, label), typeof detail === 'string' ? h('span', {}, detail) : detail), control)

  const defaultInput = h('input', { 'data-effects-noise-default': '', disabled: true }) as HTMLInputElement
  defaultInput.addEventListener('change', () => {
    defaultInput.disabled = true
    void call('/api/effects/-/noise', 'PUT', JSON.stringify({ playerNoiseFilterDefault: defaultInput.checked }))
      .catch(() => { defaultInput.checked = !defaultInput.checked })
      .finally(() => { defaultInput.disabled = false })
  })
  void call('/api/effects/-/noise', 'GET').then((r) => {
    defaultInput.checked = (r as { settings: { playerNoiseFilterDefault: boolean } }).settings.playerNoiseFilterDefault
    defaultInput.disabled = false
  }).catch(() => undefined)

  // The preview: the microphone before and after, in two bars of fixed size.
  const fillIn = h('span', { class: 'fx-meter-fill' })
  const fillOut = h('span', { class: 'fx-meter-fill' })
  const bar = (name: string, fill: HTMLElement, attr: string): HTMLElement =>
    h('div', { class: 'fx-prev-row' }, h('span', { class: 'fx-prev-name' }, name), h('div', { class: 'fx-meter', role: 'meter', 'aria-label': `Microphone level ${name.toLowerCase()}`, [attr]: '' }, h('span', { class: 'fx-meter-track' }, fill)))
  const status = h('span', { class: 'fx-prev-status', 'data-effects-noise-status': '' }, 'Speak to see what the filter takes out.')
  const test = h('button', { type: 'button', class: 'fx-prev-btn', 'data-effects-noise-test': '', 'aria-pressed': 'false' }, 'Test microphone') as HTMLButtonElement
  let stopTest: (() => void) | undefined
  const finish = (): void => {
    stopTest?.()
    stopTest = undefined
    test.setAttribute('aria-pressed', 'false')
    test.textContent = 'Test microphone'
  }
  test.addEventListener('click', () => {
    if (stopTest) { finish(); status.textContent = 'Speak to see what the filter takes out.'; return }
    test.disabled = true
    void (async () => {
      let raw: MediaStream | undefined
      let mic: ProcessedMic | undefined
      let ac: AudioContext | undefined
      try {
        raw = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: prefs.echoCancellation, noiseSuppression: prefs.noiseSuppression, autoGainControl: prefs.autoGainControl } })
        mic = await processMic(raw, prefs)
        const m = mic
        ac = new AudioContext()
        const context = ac
        const stopIn = drawLevel(new MediaStream(raw.getAudioTracks().map((t) => t.clone())), fillIn, context)
        const stopOut = drawLevel(m.stream, fillOut, context)
        m.onFallback(() => { status.textContent = 'This computer could not keep up, so the light gate took over.' })
        status.textContent = m.applied.noiseMode === 'ml' ? 'ML suppression is running.' : m.applied.noiseMode === 'gate' ? 'The light gate is running.' : 'No filter: both bars show the same sound.'
        const auto = setTimeout(() => { if (stopTest) { finish(); status.textContent = 'Test stopped after a minute.' } }, 60_000)
        const watch = setInterval(() => { if (!test.isConnected && stopTest) finish() }, 1000)
        stopTest = () => {
          clearTimeout(auto)
          clearInterval(watch)
          stopIn()
          stopOut()
          m.stop()
          raw?.getTracks().forEach((t) => t.stop())
          void context.close().catch(() => undefined)
        }
        test.setAttribute('aria-pressed', 'true')
        test.textContent = 'Stop test'
      } catch (error) {
        mic?.stop()
        raw?.getTracks().forEach((t) => t.stop())
        void ac?.close().catch(() => undefined)
        status.textContent = `The microphone could not be opened: ${(error as Error).message}`
      } finally {
        test.disabled = false
      }
    })()
  })
  const preview = h('div', { class: 'fx-prev', 'data-effects-noise-preview': '' }, bar('Before', fillIn, 'data-effects-level-in'), bar('After', fillOut, 'data-effects-level-out'), status)

  return h('div', { class: 'settings-group fx-settings', 'data-effects-settings': '' },
    row('Noise suppression', 'Applied while recording, so the file carries the cleaned voice. Off, Light gate or ML suppression.', noise.seg),
    row('Strength', noise.note, noise.strength),
    row('Noise filter on playback', 'The default for a recording that has not chosen: play it through the noise filter in the player and on share pages. Downloads keep the original sound.', toggle(defaultInput)),
    row('Try it', preview, test),
  )
}

settingsSections.add({ id: 'effects', title: 'Effects', order: 15, icon: () => icon('wave', 18), render: effectsSettings })

/**
 * The studio: pick what to record, get ready, record. Every source is its own
 * track, uploaded in chunks while it records. Guests on this network join the
 * call and record themselves the same way. Editing happens in FormCut.
 */
import { api, authHeaders, type Kind, type Session } from './api.js'
import { clockOffset, openDisplay, openSources, stopSources, TrackRecorder, type Sources } from './capture.js'
import { MAX_TAKE_MS } from './uploader.js'
import { token } from './api.js'
import { clock, h } from './dom.js'
import { HostCall } from './rtc.js'
import { marksPanel } from './marks.js'
import { guestsPanel } from './studio-guests.js'
import { studioSound } from './studio-sound.js'
import { studioScript } from './studio-script.js'
import { loadPrefs } from './effects-layout.js'
import { button, field, icon, panel, relabel, toggle, type IconName } from './view-kit.js'
import { studioPlugins, type NativeScreenRecorder, type StudioContext } from './features/registry.js'
import {
  cameraConstraints, displayOptions, fitSize, layoutFor, layoutInfo, LAYOUTS, QUALITY, regionPixels, sessionMode, TARGET_LABEL, timeCheck, timerText,
  type Layout, type Quality, type Target,
} from './studio-logic.js'
import { Compositor, hiddenVideo, readPalette, stillOf, type Backdrop, type CameraPlace } from './studio-compose.js'
import { checkIn, countdown, notesPanel, recoverPanel, rewindSheet, shotsPanel, studioApi } from './studio-panels.js'
import { loadSettings, saveSettings } from './studio-settings.js'
import { sicon, type StudioIcon } from './studio-icons.js'
import { setActiveStudio, setStudioMic, watchUnsaved } from './studio-control.js'
import { studioDevices } from './studio-devices-ui.js'
import { createInspector, type InspectorTab } from './inspector.js'

const LEAVE = 'formrec:leave'
const POLL_MS = 1000
export type Mode = Session['mode']

/** The layout picker's buttons: data-mode keeps the 0.3.0 values (screen, camera, audio) for the three first modes. */
const MODES: { layout: Layout; dataMode: string; icon: IconName | StudioIcon }[] = [
  { layout: 'screen-camera', dataMode: 'screen', icon: 'screen' },
  { layout: 'screen', dataMode: 'screen-only', icon: 'region' },
  { layout: 'camera', dataMode: 'camera', icon: 'camera' },
  { layout: 'audio', dataMode: 'audio', icon: 'mic' },
  { layout: 'meeting', dataMode: 'meeting', icon: 'meeting' },
  { layout: 'presentation', dataMode: 'presentation', icon: 'slides' },
  { layout: 'canvas', dataMode: 'canvas', icon: 'canvas' },
]
const STUDIO_ICONS = new Set(['region', 'meeting', 'slides', 'canvas'])
const anyIcon = (name: string, size: number): SVGSVGElement => (STUDIO_ICONS.has(name) ? sicon(name as StudioIcon, size) : icon(name as IconName, size))

/** What the studio is doing, for the state chip and the stage overlay. */
const STATE_LABEL: Record<string, string> = { idle: 'Not ready', ready: 'Ready', countdown: 'Starting', recording: 'Rec', paused: 'Paused', stopped: 'Take done', saved: 'Saved' }

/** The segmented layout picker: one pressed button per layout, in a fixed grid, read through `value`. */
function modePicker(preset: Layout, onChange: () => void): { el: HTMLElement; value: () => Layout; disable: (off: boolean) => void } {
  let value: Layout = preset
  const items = MODES.map((m) => {
    const info = layoutInfo(m.layout)
    const b = h('button', { type: 'button', class: 'rv-seg-item', 'data-mode': m.dataMode, title: info.label, 'aria-pressed': String(m.layout === value) },
      anyIcon(m.icon, 16), h('span', {}, info.short)) as HTMLButtonElement
    b.addEventListener('click', () => {
      value = m.layout
      items.forEach((x, i) => x.setAttribute('aria-pressed', String(MODES[i]!.layout === value)))
      onChange()
    })
    return b
  })
  return {
    el: h('div', { class: 'rv-seg studio-seg', role: 'group', 'aria-label': 'What to record', 'data-studio-mode': '' }, ...items),
    value: () => value,
    disable: (off) => items.forEach((b) => { b.disabled = off }),
  }
}

const sel = (attr: string, options: [string, string][], value: string): HTMLSelectElement => {
  const s = h('select', { [attr]: '' }, ...options.map(([v, label]) => h('option', { value: v }, label))) as HTMLSelectElement
  s.value = value
  return s
}

export function studioView(preset?: Mode | Layout): HTMLElement {
  const life = new AbortController()
  let sources: Sources = {}
  let session: Session | undefined
  let offset = 0
  let recorders: (TrackRecorder | NativeScreenRecorder)[] = []
  /** True when the server records the screen (nativeScreen plugin): there is no screen stream in `sources`. */
  let native = false
  let call: HostCall | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  /** True while this page's own last chunks are still on their way. */
  let sending = false
  let refused = false

  const settings = loadSettings()
  const sound = studioSound()
  /** The 0.4.0 parts of a take: the computer's sound, the compositor, the rewind preview, the camera switch. */
  let system: MediaStream | undefined
  let rawStreams: MediaStream[] = []
  /** Sources the browser or the computer took away since Get ready: Stop sharing, a camera or microphone unplugged. */
  const lost = new Set<SourceName>()
  let compositor: Compositor | undefined
  let cameraOn = true
  let lastCheckIn = 0
  let counting = false
  let opening = false
  let checking = false
  let cancelArmed: ReturnType<typeof setTimeout> | undefined
  const title = h('input', { placeholder: 'What this recording is', value: '', 'data-studio-title': '', maxlength: '200' }) as HTMLInputElement
  const camera = h('select', { 'data-studio-camera': '' }) as HTMLSelectElement
  const mic = h('select', { 'data-studio-mic': '' }) as HTMLSelectElement
  const cameraField = field('Camera', camera)
  const mode = modePicker(layoutFor(preset), () => { root.dataset['layout'] = mode.value(); placeholder(); devicesFor(); report() })
  const target = sel('data-studio-target', (['monitor', 'window', 'browser', 'current-tab', 'region'] as Target[]).map((t) => [t, TARGET_LABEL[t]]), 'monitor')
  const quality = sel('data-studio-quality', (Object.keys(QUALITY) as Quality[]).map((q) => [q, QUALITY[q].label]), settings.quality)
  const systemAudio = h('input', { 'data-studio-system-audio': '' }) as HTMLInputElement
  const regionInputs = (['x', 'y', 'width', 'height'] as const).map((k) => h('input', {
    type: 'number', min: '0', max: '100', step: '1', value: k === 'width' || k === 'height' ? '50' : '25', 'data-studio-region': k, 'aria-label': `Region ${k} (percent)`,
  }) as HTMLInputElement)
  const regionSize = h('span', { class: 'rv-hint studio-mono', 'data-studio-region-size': '' }, 'Shown once the screen is shared')
  const region = (): { x: number; y: number; width: number; height: number } => {
    const [x, y, w, hh] = regionInputs.map((i) => Math.min(100, Math.max(0, Number(i.value) || 0)) / 100)
    return { x: x!, y: y!, width: Math.max(0.01, w!), height: Math.max(0.01, hh!) }
  }
  const targetField = field('Capture', target)
  const qualityField = field('Quality', quality)
  const micField = field('Microphone', mic)
  const regionField = h('div', { class: 'rv-field studio-region', 'data-studio-region-field': '' }, h('label', {}, 'Region, % of the screen: left, top, width, height'),
    h('div', { class: 'studio-region-inputs' }, ...regionInputs), regionSize)
  const systemField = h('label', { class: 'studio-inline', 'data-studio-system-field': '' }, toggle(systemAudio), h('span', {}, 'Computer sound, on its own track'))
  // The canvas and slides choices: one panel, its fields dimmed unless the layout uses them.
  const backdrop = sel('data-studio-backdrop', [['dusk', 'Dusk gradient'], ['plain', 'Plain'], ['paper', 'Paper'], ['grid', 'Grid']], 'dusk')
  const heading = h('input', { placeholder: 'Heading on the canvas', 'data-studio-heading': '', maxlength: '120' }) as HTMLInputElement
  const words = h('textarea', { rows: '2', placeholder: 'Text on the canvas (optional)', 'data-studio-words': '', maxlength: '600' }) as HTMLTextAreaElement
  const place = sel('data-studio-camera-place', [['corner', 'Camera in the corner'], ['side', 'Camera beside'], ['centre', 'Camera in the centre'], ['none', 'No camera in the picture']], 'corner')
  const slideFiles = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,application/pdf', multiple: true, 'data-studio-slides-file': '' }) as HTMLInputElement
  const slideCount = h('span', { class: 'studio-mono', 'data-studio-slide-count': '' }, 'No slides')
  const prevSlide = h('button', { type: 'button', class: 'studio-icon-btn', 'aria-label': 'Previous slide', 'data-studio-slide': 'prev' }, sicon('prev', 14)) as HTMLButtonElement
  const nextSlide = h('button', { type: 'button', class: 'studio-icon-btn', 'aria-label': 'Next slide', 'data-studio-slide': 'next' }, sicon('next', 14)) as HTMLButtonElement
  let slides: HTMLImageElement[] = []
  let slideAt = 0
  const showSlide = (): void => {
    slideCount.textContent = slides.length ? `Slide ${slideAt + 1} of ${slides.length}` : 'No slides'
    compositor?.update({ slide: slides[slideAt] })
  }
  let slideNames: string[] = []
  /** A slide's chapter title (R1-57): its file name without the extension, else "Slide N". */
  const slideTitle = (i: number): string => slideNames[i]?.replace(/\.[^.]*$/, '').trim() || `Slide ${i + 1}`
  /** The slide each slide mark of this take shows, by its take time, so a Live Rewind can put the chapter right. */
  let slideMarks: { atMs: number; slide: number }[] = []
  const markSlide = (atMs?: number): void => {
    const at = atMs ?? takeMs()
    if (at === undefined) return
    marks.add(slideTitle(slideAt), at)
    slideMarks = [...slideMarks, { atMs: at, slide: slideAt }]
  }
  /** Go to a slide; while recording the change is a mark at the take time (atMs 0 for the first slide at the start). */
  const goSlide = (to: number): void => {
    const next = Math.min(slides.length - 1, Math.max(0, to))
    if (next === slideAt || !slides.length) return
    slideAt = next
    showSlide()
    // Paused counts: the picture changes now, so the chapter must too (the mark lands at the paused take time).
    if (session?.state === 'recording' || session?.state === 'paused') markSlide()
  }
  prevSlide.addEventListener('click', () => goSlide(slideAt - 1))
  nextSlide.addEventListener('click', () => goSlide(slideAt + 1))
  // PageDown, ArrowRight and Space go forward, PageUp and ArrowLeft back, in the Slides layout only; a field, a menu or a
  // button that uses the key keeps it (Space presses a button, arrows move in fields, lists and sliders).
  document.addEventListener('keydown', (e) => {
    if (mode.value() !== 'presentation' || e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    if (root.dataset['rewind'] || counting) return
    const step = e.key === 'PageDown' || e.key === 'ArrowRight' || e.key === ' ' ? 1 : e.key === 'PageUp' || e.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    const t = e.target instanceof HTMLElement ? e.target : undefined
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|SUMMARY|A|DIALOG)$/.test(t.tagName) || (e.key === ' ' && t.tagName === 'BUTTON'))) return
    if (t?.closest('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="menuitem"], [role="slider"], [role="tab"], [role="radio"], [role="listbox"], [role="option"], [role="spinbutton"], [role="textbox"], [role="combobox"], [role="tree"], [role="grid"]')) return
    if (!slides.length) return
    e.preventDefault()
    goSlide(slideAt + step)
  }, { signal: life.signal })
  slideFiles.addEventListener('change', () => {
    const files = [...(slideFiles.files ?? [])]
    const pdf = files.find((f) => f.type === 'application/pdf')
    if (pdf) {
      // A PDF is shown by the browser in its own tab, then captured as a tab (no PDF code is bundled).
      window.open(URL.createObjectURL(pdf), '_blank', 'noopener')
      target.value = 'browser'
      say('Your PDF opened in a new tab: choose that tab when you get ready.')
    }
    const images = files.filter((f) => f.type.startsWith('image/'))
    slideNames = images.map((f) => f.name)
    slides = images.map((f) => { const img = new Image(); img.src = URL.createObjectURL(f); return img })
    slideAt = 0
    showSlide()
  })
  const canvasBits = [field('Backdrop', backdrop), field('Heading', heading), field('Text', words), field('Camera', place)]
  const slideBits = h('div', { class: 'rv-field', 'data-studio-slides': '' }, h('label', {}, 'Slides: images, or a PDF shown in a tab'), slideFiles,
    h('div', { class: 'rv-row studio-row' }, prevSlide, slideCount, nextSlide))
  const sceneChange = (): void => {
    compositor?.update({ backdrop: backdrop.value as Backdrop, heading: heading.value, text: words.value, place: place.value as CameraPlace, region: target.value === 'region' ? region() : undefined })
  }
  for (const c of [backdrop, place]) c.addEventListener('change', sceneChange)
  for (const c of [heading, words, ...regionInputs]) c.addEventListener('input', sceneChange)
  /** Controls that do not apply to the layout keep their space, dimmed. */
  const devicesFor = (): void => {
    const info = layoutInfo(mode.value())
    const capturing = info.screen && mode.value() !== 'canvas'
    cameraField.classList.toggle('is-off', !info.camera)
    cameraField.hidden = !info.camera
    targetField.classList.toggle('is-off', !capturing)
    targetField.hidden = !capturing
    qualityField.hidden = !info.screen && !info.camera
    const options = new Set<string>(info.targets)
    for (const o of target.options) o.disabled = !options.has(o.value) && !(mode.value() === 'presentation' && o.value === 'current-tab')
    if (!options.has(target.value as Target) || target.selectedOptions[0]?.disabled) target.value = info.targets.find((t) => t !== 'none') ?? 'monitor'
    regionField.classList.toggle('is-off', target.value !== 'region' || !info.screen || info.composed)
    regionField.hidden = !capturing || info.composed || target.value !== 'region'
    systemField.classList.toggle('is-off', !capturing)
    systemField.hidden = !capturing
    if (info.system) systemAudio.checked = true
    for (const b of canvasBits) b.classList.toggle('is-off', mode.value() !== 'canvas' && mode.value() !== 'presentation')
    slideBits.classList.toggle('is-off', mode.value() !== 'presentation')
    if (mode.value() === 'presentation' && place.value === 'corner') place.value = 'side'
  }
  target.addEventListener('change', devicesFor)
  quality.addEventListener('change', () => saveSettings({ quality: quality.value as Quality }))
  devicesFor()
  // The stage keeps one 16:9 box from first paint: the placeholder, the preview and the audio view all fill it.
  const screenBox = h('div', { class: 'rv-stage-screen', 'data-stage-screen': '' })
  const stateChip = h('span', { class: 'rv-rec-chip', 'data-rec-chip': '' }, h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), h('span', { 'data-rec-chip-text': '' }, STATE_LABEL['idle']!))
  const notes = notesPanel(life.signal)
  const counter = countdown()
  const asker = checkIn()
  const rewinder = rewindSheet()
  const stage = h('div', { class: 'stage rv-stage', 'data-stage': '' }, screenBox, h('div', { class: 'rv-stage-top' }, stateChip),
    notes.prompter, counter.el, asker.el, rewinder.el, sound.stage)
  const emptyIcon = h('span', { class: 'studio-empty-icon', 'aria-hidden': 'true' })
  const emptyTitle = h('strong', { 'data-studio-empty-title': '' })
  const emptyHint = h('span', { class: 'studio-empty-hint', 'data-studio-empty-hint': '' })
  const stageSource = button('Choose source', 'screen', { class: 'studio-empty-btn', 'data-studio-stage-action': 'source' })
  const stageReady = button('Preview', 'ready', { class: 'studio-empty-btn', 'data-studio-stage-action': 'ready', title: 'Get ready: open the sources and show them here' })
  const stageRecord = h('button', { type: 'button', class: 'studio-rec-big', 'data-studio-stage-action': 'record', title: 'Get ready and record (Alt+Shift+L)' },
    h('span', { class: 'studio-rec-big-dot', 'aria-hidden': 'true' }), h('span', { class: 'rv-label' }, 'Record now')) as HTMLButtonElement
  const empty = h('div', { class: 'rv-stage-empty studio-empty', 'data-studio-empty': '' },
    emptyIcon, emptyTitle,
    emptyHint,
    h('div', { class: 'studio-empty-actions' }, stageSource, stageRecord, stageReady),
    h('kbd', { class: 'studio-empty-key' }, 'Alt+Shift+L'))
  const placeholder = (): void => {
    const chosen = MODES.find((m) => m.layout === mode.value())!
    const copy = EMPTY_COPY[chosen.layout]
    emptyIcon.replaceChildren(anyIcon(chosen.icon, 32))
    emptyTitle.textContent = layoutInfo(chosen.layout).label
    emptyHint.textContent = copy.hint
    relabel(stageSource, copy.pick)
    stageSource.querySelector('svg')?.replaceWith(anyIcon(copy.icon, 16))
    if (empty.parentElement !== screenBox) screenBox.replaceChildren(empty)
  }
  placeholder()
  // Guests' tiles: a reserved strip, one tile per guest, kept (never rebuilt) while the guest stays.
  const tiles = h('div', { class: 'tiles rv-tiles', 'data-studio-tiles': '' })
  const tileEmpty = h('div', { class: 'rv-tile rv-tile-empty', 'data-tile-empty': '' }, icon('users', 20), h('span', {}, 'Guests who join appear here'))
  tiles.append(tileEmpty)
  const tileById = new Map<string, HTMLElement>()
  let names = new Map<string, string>()
  const timer = h('span', { class: 'timer', 'data-studio-timer': '' }, '0:00')
  const status = h('span', { class: 'rv-status', 'data-studio-status': '' }, '')
  const uploads = h('ul', { class: 'uploads rv-uploads', 'data-studio-uploads': '' })
  const uploadsEmpty = h('li', { class: 'rv-upload-empty' }, 'Each source becomes its own track here once you record.')
  uploads.append(uploadsEmpty)
  const ready = button('Get ready', 'ready', { class: 'primary rv-cta', 'data-studio-action': 'ready' })
  const record = button('Record', 'record', { class: 'rv-record', disabled: true, 'data-studio-action': 'record' })
  const pause = button('Pause', 'pause', { class: 'rv-pause', disabled: true, 'data-studio-action': 'pause' })
  const stop = button('Stop', 'stop', { disabled: true, 'data-studio-action': 'stop' })
  const save = button('Save', 'save', { class: 'rv-save', disabled: true, 'data-studio-action': 'save' })
  const iconButton = (label: string, ic: SVGSVGElement, action: string): HTMLButtonElement => {
    const b = h('button', { type: 'button', class: 'studio-tool', disabled: true, 'data-studio-action': action, title: label }, ic, h('span', { class: 'rv-label' }, label)) as HTMLButtonElement
    return b
  }
  const restart = iconButton('Restart', sicon('restart'), 'restart')
  const cancel = iconButton('Cancel', sicon('cancel'), 'cancel')
  const rewind = iconButton('Rewind', sicon('rewind'), 'rewind')
  const camToggle = iconButton('Camera off', sicon('camoff'), 'camera')
  const shot = iconButton('Screenshot', sicon('shot'), 'screenshot')
  const recover = recoverPanel(() => session?.id, () => refused)
  const shots = shotsPanel()
  const guests = guestsPanel()
  const takeMs = (): number | undefined => {
    const take = session?.take
    if (!take) return undefined
    const now = Date.now() + offset
    const end = take.stoppedAt ?? now
    const paused = take.pausedMs + (take.pausedAt ? now - take.pausedAt : 0)
    return Math.max(0, end - take.startedAt - paused)
  }
  const marks = marksPanel(() => (session?.state === 'recording' || session?.state === 'paused' ? takeMs() : undefined), life.signal, (text) => say(text))
  const script = studioScript({
    signal: life.signal, recording: () => session?.state === 'recording', takeMs, spaceTaken: () => mode.value() === 'presentation',
    mark: (m) => marks.add(m.title, m.atMs, m.say),
  })
  stage.append(script.stage)
  const say = (text: string): void => { status.textContent = text }

  const buttons = (): void => {
    const state = session?.state
    ready.disabled = Boolean(session)
    stageReady.disabled = stageRecord.disabled = Boolean(session) || opening
    camera.disabled = mic.disabled = Boolean(session)
    mode.disable(Boolean(session))
    sound.lock(Boolean(session))
    record.disabled = state !== 'ready'
    pause.disabled = state !== 'recording' && state !== 'paused'
    relabel(pause, state === 'paused' ? 'Resume' : 'Pause')
    pause.querySelector('svg')?.replaceWith(icon(state === 'paused' ? 'play' : 'pause'))
    stop.disabled = state !== 'recording' && state !== 'paused'
    save.disabled = state !== 'stopped' || sending
    const live = state === 'recording' || state === 'paused'
    restart.disabled = !live || counting
    cancel.disabled = !(live || state === 'ready' || state === 'stopped') || counting || sending
    rewind.disabled = !live || counting || checking
    camToggle.disabled = !sources.camera || lost.has('camera') || !(live || state === 'ready')
    shot.disabled = !session || !(sources.screen || sources.camera)
    for (const c of [target, quality, systemAudio]) c.disabled = Boolean(session)
    if (counting) record.disabled = pause.disabled = stop.disabled = true
    const shown = counting ? 'countdown' : state ?? 'idle'
    recbar.dataset['hide'] = String(settings.hideControls && (state === 'recording' || counting))
    if (root.dataset['state'] !== shown) {
      root.dataset['state'] = shown
      const chip = stateChip.querySelector('[data-rec-chip-text]')
      if (chip) chip.textContent = STATE_LABEL[shown] ?? shown
      report()
      notes.running(state === 'recording')
    }
  }

  /** The studio's state for agents (formrec_studio_state) and the plugins' lifecycle. */
  const pluginCtx = (): StudioContext => ({ mode: sessionMode(mode.value()), signal: life.signal, takeMs })
  let lastState = ''
  const report = (): void => {
    const state = (root?.dataset['state'] ?? 'idle') as string
    void studioApi('/api/studio/state', 'PUT', {
      state: state === 'saving' ? 'stopped' : state, layout: mode.value(), target: layoutInfo(mode.value()).composed && slides.length ? 'none' : target.value,
      quality: quality.value, sessionId: session?.id, elapsedMs: Math.round(takeMs() ?? 0), limitMs: settings.limitMin * 60_000 || undefined,
      camera: Boolean(sources.camera) && cameraOn, mic: Boolean(sources.mic) && !lost.has('mic'), systemAudio: Boolean(system) && !lost.has('system'),
    }).catch(() => undefined)
    if (state !== lastState && (state === 'recording' || state === 'paused' || state === 'stopped')) {
      for (const p of studioPlugins.all()) { try { p.onState?.(state, pluginCtx()) } catch { /* a plugin must not break the studio */ } }
    }
    lastState = state
  }

  // The lists refill on devicechange, on focus, on a permission grant and by Refresh devices (studio-devices-ui.ts);
  // the current choice stays while it is connected, then the last one chosen (R1-26), then the system default.
  const deviceRow = studioDevices({
    camera, mic, signal: life.signal, cameraInUse: () => layoutInfo(mode.value()).camera,
    saved: () => { const s = loadSettings(); return { cameraId: s.cameraId, micId: s.micId } },
  })
  const fillDevices = (): Promise<void> => deviceRow.fill()
  camera.addEventListener('change', () => saveSettings({ cameraId: camera.value }))
  mic.addEventListener('change', () => saveSettings({ micId: mic.value }))

  const refresh = async (): Promise<void> => {
    if (!session) return
    const sent = Date.now()
    const reply = await api.session(session.id)
    offset = clockOffset(reply.now, sent, Date.now())
    session = reply.session
    guests.update(reply.guests)
    names = new Map(reply.guests.map((p) => [p.id, p.name]))
    for (const [id, el] of tileById) {
      const name = el.querySelector('[data-tile-name]')
      const next = names.get(id) ?? 'Guest'
      if (name && name.textContent !== next) name.textContent = next
    }
    const remote = session.tracks.filter((t) => !t.host)
    const pending = remote.filter((t) => !t.ended).length
    relabel(save, session.state === 'stopped' && pending > 0 ? `Save (${pending} guest uploads still arriving)` : 'Save')
    buttons()
  }

  /** Add a tile for a guest who arrived, drop the tile of one who left; tiles that stay are untouched. */
  const showGuests = (list: { id: string; stream: MediaStream }[]): void => {
    const live = new Set(list.map((g) => g.id))
    for (const [id, el] of tileById) {
      if (!live.has(id)) { el.remove(); tileById.delete(id) }
    }
    for (const g of list) {
      const known = tileById.get(g.id)
      const video = known?.querySelector('video')
      if (known && video) {
        if (video.srcObject !== g.stream) video.srcObject = g.stream
        continue
      }
      const el = tile(g.stream, names.get(g.id) ?? 'Guest')
      el.dataset['tileGuest'] = g.id
      tileById.set(g.id, el)
      tiles.append(el)
    }
    tileEmpty.hidden = tileById.size > 0
  }

  const getReady = async (): Promise<void> => {
    const layout = mode.value()
    const info = layoutInfo(layout)
    const q = quality.value as Quality
    const tgt = target.value as Target
    const fromSlides = layout === 'presentation' && slides.length > 0
    const capture = info.screen && layout !== 'canvas' && !fromSlides
    const wantSystem = capture && (info.system || systemAudio.checked)
    say('Opening your devices...')
    try {
      const ctx = pluginCtx()
      let screen: MediaStream | undefined
      // The server records the chosen display itself (the desktop feature's native feed): no screen picker, no browser screen track.
      // (The computer's sound comes through the browser's picker, so a take that wants it keeps the picker.)
      native = capture && tgt === 'monitor' && !info.composed && !wantSystem && studioPlugins.all().some((p) => p.nativeScreen?.(ctx))
      if (capture && !native) {
        let asked = displayOptions(tgt === 'region' ? 'monitor' : tgt, q, wantSystem)
        for (const p of studioPlugins.all()) if (p.displayOptions) asked = p.displayOptions(asked, ctx)
        const shared = await openDisplay(asked)
        rawStreams.push(shared.video)
        watchSource('screen', shared.video)
        screen = shared.video
        if (shared.audio) { system = shared.audio; rawStreams.push(shared.audio); watchSource('system', shared.audio) }
        else if (wantSystem) say('The computer\'s sound was not shared (tick "Share audio" in the browser\'s picker to include it).')
      }
      const devices = await openSources({
        camera: info.camera,
        mic: info.mic,
        cameraId: camera.value || undefined,
        micId: mic.value || undefined,
        cameraConstraints: cameraConstraints(q, camera.value || undefined),
        micConstraints: sound.micConstraints(loadPrefs(), mic.value || undefined),
      })
      rawStreams.push(...(Object.values(devices) as MediaStream[]))
      for (const [kind, stream] of Object.entries(devices) as [Kind, MediaStream][]) watchSource(kind, stream)
      const raw = { ...devices, ...(screen ? { screen } : {}) }
      // The plugins see each captured stream before it is previewed or recorded (effects, annotations, noise).
      for (const p of studioPlugins.all()) {
        if (devices.camera && p.camera) devices.camera = await p.camera(devices.camera, ctx)
        if (screen && p.screen) screen = await p.screen(screen, ctx)
        // Voice master: nothing touches the microphone, no Effects chain and no noise filter.
        if (devices.mic && p.mic && !sound.raw()) devices.mic = await p.mic(devices.mic, ctx)
      }
      const composedCamera = info.composed && place.value !== 'none'
      if (info.composed || tgt === 'region' && capture) {
        const screenVideo = screen ? hiddenVideo(screen) : undefined
        if (screenVideo) await new Promise((r) => { screenVideo.onloadedmetadata = r; setTimeout(r, 1500) })
        const size = info.composed || !screenVideo?.videoWidth
          ? fitSize(QUALITY[q].width, QUALITY[q].height, q)
          : (() => { const r = regionPixels(region(), screenVideo.videoWidth, screenVideo.videoHeight); regionSize.textContent = `${r.sw} x ${r.sh} px`; return fitSize(r.sw, r.sh, q) })()
        compositor = new Compositor(size.width, size.height, {
          screen: screenVideo, region: !info.composed && tgt === 'region' ? region() : undefined, slide: slides[slideAt],
          camera: info.composed && devices.camera ? hiddenVideo(devices.camera) : undefined, cameraOn: true,
          place: place.value as CameraPlace, backdrop: backdrop.value as Backdrop, heading: heading.value, text: words.value,
        }, readPalette(root))
        screen = compositor.stream
      }
      sources = { ...(screen ? { screen } : {}), ...devices }
      await fillDevices().catch(() => undefined)
      session = await api.createSession(title.value.trim() || 'Recording', sessionMode(layout))
      if (life.signal.aborted) return release()
      await studioApi(`/api/studio/takes/${encodeURIComponent(session.id)}`, 'PUT', {
        layout, target: capture ? tgt : 'none', quality: q, systemAudio: Boolean(system), composedCamera,
        ...(tgt === 'region' && capture ? { region: region() } : {}),
        ...(layout === 'canvas' || layout === 'presentation' ? { canvas: { background: backdrop.value, heading: heading.value, text: words.value, camera: place.value } } : {}),
      }).catch(() => undefined)
      screenBox.replaceChildren(preview(info.composed ? { screen: sources.screen } : sources, native))
      cameraOn = true
      root.dataset['camera'] = 'on'
      camToggle.setAttribute('aria-pressed', 'false')
      relabel(camToggle, 'Camera off')
      const delivered = await sound.attach({ raw, mic: sources.mic, system, quality: { quality: q, width: QUALITY[q].width, height: QUALITY[q].height } })
      call = new HostCall(
        {
          fetch: async (after) => (await api.json<{ signals: { n: number; from: string; data: unknown }[] }>(`/api/rtc?after=${after}`, 'GET')).signals,
          send: async (to, data) => { await api.json('/api/rtc', 'POST', { to, data }) },
        },
        { mic: sources.mic, camera: sources.camera },
        showGuests,
      )
      poll = setInterval(() => void refresh().catch(() => undefined), POLL_MS)
      await refresh()
      say(`Ready. Guests can join now.${delivered ? ` ${delivered}` : ''}`)
    } catch (error) {
      release()
      sources = {}
      session = undefined
      say(`Could not get ready: ${(error as Error).message}`)
    }
    buttons()
  }

  /** The countdown (R1-30), from the settings; false when the person cancelled it. */
  const countIn = async (): Promise<boolean> => {
    counting = true
    buttons()
    try {
      return await counter.run(loadSettings().countdownS)
    } finally {
      counting = false
    }
  }

  /** The picture is gone, or nothing is left to record; guests still recording keep the take going without the host's camera or microphone. */
  const takeOver = (): boolean => {
    if (lost.has('screen')) return true
    if (lost.size === 0 || session?.tracks.some((t) => !t.host && !t.ended)) return false
    return (lost.has('camera') && !sources.screen && !native) || (!compositor && !native && rawStreams.every((s) => !s.active))
  }

  const sourceLost = async (name: SourceName): Promise<void> => {
    lost.add(name)
    if (sending || !session) return
    const live = session.state === 'recording' || session.state === 'paused'
    const detail = uploads.querySelector(`[data-upload="${name}"] .rv-upload-detail`)
    if (live && detail) detail.textContent = `${LOST[name].state}, ${detail.textContent ?? ''}`
    if (live && takeOver()) {
      await finish()
      say(`${LOST[name].text} ${status.textContent ?? ''}`)
      return
    }
    if (name === 'camera' && cameraOn) await switchCamera()
    if (live) say(`${LOST[name].text} The rest is still recording.`)
    else if (session.state === 'ready') cannotStart()
    report()
    buttons()
  }

  /** On the captured tracks, not on what the effects make of them, which can go on without them. Our own stop() sends no event. */
  const watchSource = (name: SourceName, stream: MediaStream): void => {
    for (const t of stream.getTracks()) t.addEventListener('ended', guard(() => sourceLost(name)), { once: true })
  }

  const cannotStart = (): boolean => {
    const why = [...lost].map((name) => LOST[name].text).join(' ')
    if (why) say(`${why} ${takeOver() ? 'Press Cancel, then Get ready, to choose again.' : 'A take now records without it.'}`)
    return takeOver()
  }

  const start = async (): Promise<void> => {
    if (!session || counting || cannotStart()) return
    if (!(await countIn())) { say('Countdown cancelled.'); buttons(); return }
    if (cannotStart()) { buttons(); return }
    await call?.resume()
    session = await api.control(session.id, 'start')
    const id = session.id
    lastCheckIn = 0
    const bits = QUALITY[quality.value as Quality].videoBits
    const uploadLine = (kind: Kind, label: string, source: string): { detail: HTMLElement; line: HTMLElement } => {
      const detail = h('span', { class: 'rv-upload-detail' }, 'starting')
      const line = h('li', { class: 'rv-upload', 'data-upload': source || kind }, icon(kind, 14), h('span', { class: 'rv-upload-kind' }, label), detail)
      uploadsEmpty.hidden = true
      uploads.append(line)
      return { detail, line }
    }
    const recorderFor = (kind: Kind, stream: MediaStream, label: string, source = ''): TrackRecorder => {
      const { detail, line } = uploadLine(kind, label, source)
      const name = (source || kind) as SourceName
      let told = false
      return new TrackRecorder(
        kind,
        stream,
        async (startedLocal, mime, nonce) => {
          const track = source
            ? await api.json<{ id: string }>(`/api/sessions/${encodeURIComponent(id)}/tracks?source=${source}`, 'POST', { kind, mime, startedAt: startedLocal + offset, nonce })
            : await api.addTrack(id, kind, mime, startedLocal + offset, nonce)
          const base = `/api/sessions/${encodeURIComponent(id)}/tracks/${encodeURIComponent(track.id)}`
          return { chunkUrl: (seq) => `${base}/chunks?seq=${seq}`, endUrl: `${base}/end`, headers: authHeaders() }
        },
        (s) => {
          const state = s.error ? (s.failed ? 'not sent' : 'retrying') : lost.has(name) ? LOST[name].state : ''
          detail.textContent = `${state ? `${state}, ` : ''}${s.sent} chunks, ${(s.bytes / 1e6).toFixed(1)} MB${s.pending ? `, ${s.pending} waiting` : ''}${s.error ? ` (${s.error})` : ''}`
          line.classList.toggle('is-retrying', Boolean(s.error))
          const live = session?.state === 'recording' || session?.state === 'paused'
          if (live && told !== Boolean(s.failed && s.error)) {
            told = !told
            say(told ? `${label} is not being stored; it is tried again while you record. ${s.error}` : `${label} is being stored again.`)
          }
        },
        bits,
      )
    }
    recorders = (Object.entries(sources) as [Kind, MediaStream][]).filter(([, stream]) => stream.active).map(([kind, stream]) => recorderFor(kind, stream, KIND_LABEL[kind]))
    if (system?.active) recorders.push(recorderFor('mic', system, 'System audio', 'system'))
    let masterLine: { detail: HTMLElement; line: HTMLElement } | undefined
    const master = sound.startTake({
      sessionId: id, takeMs, live: () => session?.state === 'recording', mark: (t, at) => marks.add(t, at),
      onMasterState: (text, failed) => {
        masterLine ??= uploadLine('mic', 'Microphone master (WAV)', 'master')
        masterLine.detail.textContent = text
        masterLine.line.classList.toggle('is-retrying', failed)
      },
    })
    if (master) recorders.push(master)
    if (native) {
      for (const p of studioPlugins.all()) {
        const feed = p.nativeRecorder?.(pluginCtx(), id)
        if (feed) { recorders.push(feed); break }
      }
    }
    recorders.forEach((r) => r.start())
    slideMarks = []
    if (mode.value() === 'presentation' && slides.length) markSlide(0)
    // Room tone first (Voice master): the take's words start after it, with the script's first paragraph when there is one.
    const reading = sound.readingStartsAt()
    if (!script.begin(reading) && reading > 0) marks.add('Take', reading)
    say('Recording')
    buttons()
  }

  /** Pause or resume; a resume after Live Rewind counts in first (withCount). */
  const togglePause = async (withCount = false): Promise<void> => {
    if (!session || counting) return
    const resume = session.state === 'paused'
    if (resume && withCount && !(await countIn())) { buttons(); return }
    if (session.state !== 'paused' && session.state !== 'recording') return
    session = await api.control(session.id, resume ? 'resume' : 'pause')
    recorders.forEach((r) => (resume ? r.resume() : r.pause()))
    buttons()
  }

  /** Live Rewind (R1-34, R2-05): pause, look back, trim from the end, then resume through the countdown. */
  const rewindTake = async (): Promise<void> => {
    if (!session || (session.state !== 'recording' && session.state !== 'paused')) return
    if (session.state === 'recording') await togglePause()
    // The preview is the take's own lead track as uploaded so far, served by the studio feature (no second encoder here).
    const preview = sources.screen || sources.camera || native ? `/api/studio/takes/${encodeURIComponent(session.id)}/preview?token=${encodeURIComponent(token())}&t=${Date.now()}` : undefined
    const elapsed = takeMs() ?? 0
    root.dataset['rewind'] = 'true'
    const trimMs = await rewinder.open(preview, elapsed)
    delete root.dataset['rewind']
    if (trimMs && trimMs > 0) {
      await studioApi(`/api/studio/takes/${encodeURIComponent(session.id)}/trims`, 'POST', { lengthMs: Math.round(trimMs) })
      marks.keepBefore(elapsed - trimMs)
      // A slide change inside the trimmed part lost its chapter, but the picture keeps showing that slide: the kept
      // footage after the trim starts with the current slide's chapter again.
      slideMarks = slideMarks.filter((s) => s.atMs < elapsed - trimMs)
      if (slides.length && slideMarks.length && slideMarks[slideMarks.length - 1]!.slide !== slideAt) markSlide(elapsed)
      say(`Trimmed the last ${(trimMs / 1000).toFixed(1)} s. The footage is kept and skipped in playback.`)
    }
    await togglePause(true)
  }

  /** Camera on or off mid-take (R1-19): the camera track goes dark and the player hides the bubble for that time. */
  const switchCamera = async (): Promise<void> => {
    const cam = sources.camera
    if (!cam) return
    cameraOn = !cameraOn
    cam.getVideoTracks().forEach((t) => { t.enabled = cameraOn })
    compositor?.update({ cameraOn })
    relabel(camToggle, cameraOn ? 'Camera off' : 'Camera on')
    camToggle.setAttribute('aria-pressed', String(!cameraOn))
    root.dataset['camera'] = cameraOn ? 'on' : 'off'
    if (session && (session.state === 'recording' || session.state === 'paused')) {
      await studioApi(`/api/studio/takes/${encodeURIComponent(session.id)}/camera`, 'POST', { on: cameraOn }).catch(() => undefined)
    }
    report()
  }

  /** A still of what the stage shows (R1-53): the composed picture, the screen, or the camera. */
  const screenshot = async (): Promise<void> => {
    const video = screenBox.querySelector<HTMLVideoElement>('video.main')
    const source: HTMLVideoElement | HTMLCanvasElement | null = compositor?.canvas ?? video
    if (!source) { say('There is nothing on the stage to take a still of yet.'); return }
    const still = await stillOf(source)
    const name = `${title.value.trim() || 'Screenshot'} ${new Date().toLocaleTimeString()}`
    await shots.add(still.blob, name.slice(0, 200), sources.screen ? 'screen' : 'camera')
    say(`Screenshot saved (${still.width} x ${still.height}).`)
  }

  /** Throw the take away: stop every recorder and discard the take explicitly. */
  const dropTake = async (): Promise<void> => {
    if (!session) return
    const id = session.id
    sending = true
    try {
      if (session.state === 'recording' || session.state === 'paused') session = await api.control(id, 'stop')
      await Promise.allSettled(recorders.map((r) => r.stop()))
      recorders = []
      await studioApi(`/api/sessions/${encodeURIComponent(id)}`, 'DELETE')
    } finally {
      sending = false
      if (life.signal.aborted) unwatch()
    }
    sound.resetTake()
    script.reset()
    uploads.replaceChildren(uploadsEmpty)
    uploadsEmpty.hidden = false
    marks.keepBefore(0)
  }

  /** Restart (R1-32): the same sources and settings, a fresh take. */
  const restartTake = async (): Promise<void> => {
    if (!session || sending || (session.state !== 'recording' && session.state !== 'paused')) return
    say('Restarting...')
    const keepTitle = session.title
    await dropTake()
    session = await api.createSession(keepTitle, sessionMode(mode.value()))
    await studioApi(`/api/studio/takes/${encodeURIComponent(session.id)}`, 'PUT', {
      layout: mode.value(), target: compositor && layoutInfo(mode.value()).composed ? 'none' : target.value, quality: quality.value, systemAudio: Boolean(system), composedCamera: layoutInfo(mode.value()).composed && place.value !== 'none',
    }).catch(() => undefined)
    buttons()
    await start()
  }

  /** Cancel (R1-33): asks once (press again within four seconds), then discards the take and frees the devices. */
  const cancelTake = async (): Promise<void> => {
    if (!session || sending) return
    if (!cancelArmed) {
      relabel(cancel, 'Discard take?')
      cancel.dataset['armed'] = 'true'
      say('Press Cancel again to discard this take.')
      cancelArmed = setTimeout(() => { cancelArmed = undefined; relabel(cancel, 'Cancel'); delete cancel.dataset['armed'] }, 4000)
      return
    }
    clearTimeout(cancelArmed)
    cancelArmed = undefined
    relabel(cancel, 'Cancel')
    delete cancel.dataset['armed']
    await dropTake()
    release()
    sources = {}
    session = undefined
    placeholder()
    say('Take discarded.')
    buttons()
    if (refused) void recover.refresh().catch(() => undefined)
    refused = false
  }

  const finish = async (): Promise<void> => {
    if (!session || sending || (session.state !== 'recording' && session.state !== 'paused')) return
    counter.cancel()
    sending = true
    let results: PromiseSettledResult<number>[]
    try {
      session = await api.control(session.id, 'stop')
      buttons()
      say('Sending the last of your tracks...')
      results = await Promise.allSettled(recorders.map((r) => r.stop()))
    } finally {
      sending = false
      if (life.signal.aborted) unwatch()
    }
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    const failed = lost.length
    const clipped = sound.stopTake()
    say(failed ? `${failed} of your tracks did not finish sending (${(lost[0]!.reason as Error).message}); save keeps what arrived. ${clipped}` : `Stopped. ${clipped} Save when the guests' uploads are in.`)
    await refresh().catch(() => undefined)
  }

  const store = async (): Promise<void> => {
    if (!session) return
    save.disabled = true
    try {
      const saved = await api.save(session.id, { title: title.value.trim() || session.title, summary: '', durationMs: Math.min(MAX_TAKE_MS, takeMs() ?? 0), marks: marks.marks(), capture: sound.capture() })
      for (const p of studioPlugins.all()) { try { p.onState?.('saved', pluginCtx(), saved.id) } catch { /* a plugin must not break the studio */ } }
      void studioApi('/api/studio/state', 'PUT', { state: 'saved', layout: mode.value(), target: target.value, quality: quality.value, sessionId: saved.id, elapsedMs: Math.round(takeMs() ?? 0) }).catch(() => undefined)
      release()
      location.hash = `#/f/${saved.id}`
    } catch (error) {
      say(`Saving failed. Save again, or recover the take${marks.marks().length ? ' without its marks' : ''} under Takes, Unsaved takes. ${(error as Error).message}`)
      save.disabled = false
      refused = true
      void recover.refresh().catch(() => undefined)
    }
  }

  const release = (): void => {
    clearInterval(poll)
    poll = undefined
    call?.close()
    call = undefined
    sound.detach()
    compositor?.stop()
    compositor = undefined
    stopSources([...Object.values(sources), ...rawStreams, system])
    rawStreams = []
    system = undefined
    lost.clear()
    native = false
    counter.cancel()
  }

  const guard = (work: () => Promise<void>) => () => void work().catch((error: Error) => say(error.message))
  ready.addEventListener('click', guard(getReady))
  record.addEventListener('click', guard(start))
  pause.addEventListener('click', guard(togglePause))
  stop.addEventListener('click', guard(finish))
  save.addEventListener('click', guard(store))
  restart.addEventListener('click', guard(restartTake))
  cancel.addEventListener('click', guard(cancelTake))
  rewind.addEventListener('click', guard(rewindTake))
  camToggle.addEventListener('click', guard(switchCamera))
  shot.addEventListener('click', guard(screenshot))
  const openThen = (go: boolean) => guard(async () => {
    if (opening) return
    opening = true
    buttons()
    try {
      if (!session) await getReady()
      if (go && session?.state === 'ready') await start()
    } finally {
      opening = false
      buttons()
    }
  })
  stageReady.addEventListener('click', openThen(false))
  stageRecord.addEventListener('click', openThen(true))
  stageSource.addEventListener('click', () => {
    const goTo = EMPTY_COPY[mode.value()].reveal
    if (goTo === 'mic') inspector.reveal(mic)
    else if (goTo === 'scene') inspector.select('scene', true)
    else inspector.select('source', true)
  })
  // The studio's commands (R1-52), run by shortcut, menu or the desktop app through web/src/features/studio.ts.
  setActiveStudio({
    'studio.start': guard(async () => { if (!session) await getReady(); if (session?.state === 'ready') await start() }),
    'studio.toggle-pause': guard(togglePause),
    'studio.pause': guard(async () => { if (session?.state === 'recording') await togglePause() }),
    'studio.resume': guard(async () => { if (session?.state === 'paused') await togglePause() }),
    'studio.start-stop': guard(async () => {
      if (session?.state === 'recording' || session?.state === 'paused') await finish()
      else { if (!session) await getReady(); if (session?.state === 'ready') await start() }
    }),
    'studio.stop': guard(finish),
    'studio.restart': guard(restartTake),
    'studio.cancel': guard(cancelTake),
    'studio.rewind': guard(rewindTake),
    'studio.camera': guard(switchCamera),
    'studio.screenshot': guard(screenshot),
    'studio.notes': () => notes.toggle(),
  })
  setStudioMic(() => sources.mic)
  life.signal.addEventListener('abort', () => { setActiveStudio(undefined); setStudioMic(undefined) })
  window.addEventListener(LEAVE, () => {
    life.abort()
    if (session?.state === 'recording' || session?.state === 'paused') void finish()
    else if (!sending) unwatch()
    release()
  }, { signal: life.signal })
  const unwatch = watchUnsaved(() => {
    if (!session || session.state === 'saved' || session.state === 'ready') return undefined
    const live = session.state === 'recording' || session.state === 'paused'
    const waits = `waits in the Studio, under Takes, Unsaved takes, where you can recover it${marks.marks().length ? ' without its marks' : ''}.`
    return live
      ? { title: 'Close while recording?', intro: `The recording ends here. What was recorded so far ${waits}`, stay: 'Keep recording' }
      : { title: 'Close without saving the take?', intro: `It is not in your library yet. It ${waits}`, stay: 'Go back' }
  })
  /** The clock: the timer (counting down to a limit when one is set), the limit (R1-37) and the check-in (R1-38). */
  const onTick = async (): Promise<void> => {
    const elapsed = takeMs() ?? 0
    const { limitMin, checkInMs } = loadSettings()
    const limit = limitMin * 60_000
    const text = timerText(elapsed, session?.take ? limit : 0)
    if (timer.textContent !== text) timer.textContent = text
    if (session?.state !== 'recording' || checking) return
    const due = timeCheck(elapsed, limit, checkInMs, lastCheckIn)
    if (due === 'limit') {
      say('The time limit is reached; the take has stopped.')
      await finish()
    } else if (due === 'check-in') {
      checking = true
      lastCheckIn = elapsed
      try {
        await togglePause()
        const answer = await asker.ask(clock(elapsed))
        if (answer === 'stop') await finish()
        else await togglePause()
      } finally {
        checking = false
        buttons()
      }
    }
  }
  const tick = setInterval(() => void onTick().catch((error: Error) => say(error.message)), 250)
  life.signal.addEventListener('abort', () => clearInterval(tick))
  void fillDevices().catch(() => undefined)
  void recover.refresh().catch(() => undefined)
  void shots.refresh().catch(() => undefined)

  const recbarSlots = studioPlugins.all().flatMap((p) => {
    try { const el = p.recbar?.(pluginCtx()); return el ? [el] : [] } catch { return [] }
  })
  const hint = h('span', { class: 'rv-hint studio-hidden-hint', 'data-studio-hidden-hint': '' },'Controls hidden while recording: Alt+Shift+P pauses, Alt+Shift+S stops.')
  const recbar = h('div', { class: 'rv-recbar', 'data-recbar': '' },
    h('div', { class: 'rv-recbar-row' },
      h('div', { class: 'rv-recbar-group' }, ready, record, pause, stop),
      h('span', { class: 'rv-timer', 'data-studio-clock': '' }, h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), timer),
      h('div', { class: 'rv-recbar-group rv-recbar-end' }, save),
    ),
    h('div', { class: 'rv-recbar-row studio-tools', 'data-studio-tools': '' },
      h('div', { class: 'rv-recbar-group' }, restart, cancel, rewind),
      h('div', { class: 'studio-mini' }, sound.mini),
      h('div', { class: 'rv-recbar-group rv-recbar-end' }, camToggle, shot),
    ),
    h('div', { class: 'rv-recbar-status', 'aria-live': 'polite' }, ...recbarSlots, status, hint),
  )
  const pluginPanels = studioPlugins.all().flatMap((p) => {
    try { const el = p.panel?.(pluginCtx()); return el ? [{ id: p.id, el }] : [] } catch { return [] }
  })
  const pluginStage = studioPlugins.all().flatMap((p) => {
    try { const el = p.stage?.(pluginCtx(), stage); return el ? [el] : [] } catch { return [] }
  })
  stage.append(...pluginStage)
  for (const d of [marks.el, ...pluginPanels.map((p) => p.el)]) if (d instanceof HTMLDetailsElement) d.open = true
  const fxPanel = pluginPanels.find((p) => p.id === 'effects')?.el
  const fx = fxPanel ? splitEffects(fxPanel) : { bubble: [], mic: [] }
  const noiseControl = fx.mic[0]?.querySelector('[data-effects-noise]')
  const checkRow = sound.panel.querySelector('[data-sound-check]')?.parentElement
  if (noiseControl && checkRow) checkRow.before(noiseControl)
  for (const p of pluginPanels) {
    const asked = p.el.dataset['inspectorTab']
    if (asked === undefined) continue
    p.el.dataset['studioTab'] ??= asked
    delete p.el.dataset['inspectorTab']
  }
  const tabOf = (p: { id: string; el: HTMLElement }): string => p.el.dataset['studioTab'] ?? PLUGIN_TAB[p.id] ?? 'more'
  const inTab = (tab: string): HTMLElement[] => pluginPanels.filter((p) => tabOf(p) === tab).map((p) => p.el)
  const scene = h('section', { class: 'rv-panel', 'data-studio-scene': '' },
    h('header', { class: 'rv-panel-head' }, sicon('canvas', 14), h('span', { class: 'rv-panel-title' }, 'Canvas and slides')),
    h('div', { class: 'rv-panel-body' }, slideBits, ...canvasBits))
  const pageKey = /[?&]mode=(screen|camera|audio)\b/.exec(location.hash)?.[1]
  const audioPage = pageKey === 'audio'
  const source = h('div', { class: 'studio-source', 'data-studio-source': '' },
    field('Title', title),
    h('div', { class: 'rv-field-pair' }, targetField, qualityField),
    h('div', { class: 'rv-field-pair' }, cameraField, audioPage ? null : micField),
    audioPage ? null : deviceRow.el,
    systemField,
    regionField)
  if (audioPage) sound.panel.querySelector('.rv-panel-body')?.prepend(micField, deviceRow.el)
  const tabs: InspectorTab[] = [
    { id: 'source', group: 'in', label: 'Source', icon: icon('screen', 18), body: [source] },
    { id: 'display', group: 'in', label: 'Display', icon: sicon('displays', 18), body: inTab('display') },
    { id: 'phone', group: 'in', label: 'Phone', icon: sicon('phone', 18), body: inTab('phone') },
    { id: 'camera', group: 'look', label: 'Camera', icon: icon('camera', 18), body: inTab('camera') },
    { id: 'sound', group: 'look', label: 'Sound', icon: icon('mic', 18), body: [sound.panel, ...fx.mic, ...inTab('sound')] },
    { id: 'scene', group: 'look', label: 'Scene', icon: sicon('canvas', 18), body: [scene, ...fx.bubble, ...inTab('scene')] },
    { id: 'prompter', group: 'say', label: 'Prompter', icon: sicon('notes', 18), body: [notes.el, script.panel, ...inTab('prompter')] },
    { id: 'voice', group: 'say', label: 'Voice', icon: sicon('voice', 18), body: inTab('voice') },
    { id: 'guests', group: 'live', label: 'Guests and captions', icon: icon('users', 18), body: [guests.el, ...inTab('guests')] },
    { id: 'stream', group: 'live', label: 'Live stream', icon: sicon('broadcast', 18), body: inTab('stream') },
    { id: 'distractions', group: 'live', label: 'Distractions', icon: sicon('moon', 18), body: inTab('distractions') },
    { id: 'takes', group: 'out', label: 'Takes', icon: sicon('layers', 18), body: [panel('Tracks', 'wave', [uploads], { 'data-studio-tracks': '' }), marks.el, shots.el, recover.el, ...inTab('takes')] },
    { id: 'more', group: 'out', label: 'More', icon: sicon('sliders', 18), body: inTab('more') },
  ].filter((t) => t.body.length > 0)
  const inspector = createInspector({ key: pageKey ? `record-${pageKey}` : 'studio', label: 'Studio tools', tabs, initial: audioPage ? 'sound' : 'source' })
  inspector.el.classList.add('studio-inspector')
  const unsaved = (): void => { const n = Number(recover.el.dataset['unsaved'] ?? 0); inspector.badge('takes', n > 0 ? String(n) : '') }
  new MutationObserver(unsaved).observe(recover.el, { attributes: true, attributeFilter: ['data-unsaved'] })
  const root = h('section', { class: 'studio rv', 'data-view': 'studio', 'data-layout': mode.value() },
    h('h1', { class: 'studio-heading' }, 'Studio'),
    h('div', { class: 'studio-grid rv-studio' },
      h('div', { class: 'rv-studio-main' },
        h('div', { class: 'studio-toolbar', 'data-studio-toolbar': '' }, mode.el),
        h('div', { class: 'studio-viewer', 'data-studio-viewer': '' }, stage), sound.strip, recbar, tiles),
      inspector.el,
    ),
  )
  buttons()
  return root
}

const KIND_LABEL: Record<Kind, string> = { screen: 'Screen', camera: 'Camera', mic: 'Microphone' }

type SourceName = Kind | 'system'
const LOST: Record<SourceName, { text: string; state: string }> = {
  screen: { text: 'The screen is no longer shared.', state: 'no longer shared' },
  camera: { text: 'The camera is no longer connected.', state: 'disconnected' },
  mic: { text: 'The microphone is no longer connected.', state: 'disconnected' },
  system: { text: 'The computer\'s sound is no longer shared.', state: 'no longer shared' },
}

const EMPTY_COPY: Record<Layout, { hint: string; pick: string; icon: IconName | StudioIcon; reveal: 'source' | 'mic' | 'scene' }> = {
  'screen-camera': { hint: 'Choose what to share and your camera, then Preview to see them here.', pick: 'Choose source', icon: 'screen', reveal: 'source' },
  screen: { hint: 'Choose what to share, then Preview to see it here.', pick: 'Choose source', icon: 'screen', reveal: 'source' },
  camera: { hint: 'Choose a camera and microphone, then Preview to see yourself here.', pick: 'Choose camera', icon: 'camera', reveal: 'source' },
  audio: { hint: 'Choose a microphone, then Preview to see its level here.', pick: 'Choose microphone', icon: 'mic', reveal: 'mic' },
  meeting: { hint: 'Choose the call\'s window, then Preview to see it here.', pick: 'Choose window', icon: 'screen', reveal: 'source' },
  presentation: { hint: 'Add slides or choose a tab, then Preview to see them here.', pick: 'Add slides', icon: 'slides', reveal: 'scene' },
  canvas: { hint: 'Write the heading and text, then Preview to see the canvas here.', pick: 'Edit canvas', icon: 'canvas', reveal: 'scene' },
}

const PLUGIN_TAB: Record<string, string> = {
  effects: 'camera', 'ai-avatar': 'camera', 'transcripts-live': 'guests', live: 'stream', 'phone-capture': 'phone',
  'desktop-display': 'display', 'desktop-distractions': 'distractions', voiceover: 'voice',
}

function splitEffects(panel: HTMLElement): { bubble: HTMLElement[]; mic: HTMLElement[] } {
  const body = panel.querySelector<HTMLElement>(':scope > .rv-panel-body')
  const heads = body ? [...body.querySelectorAll<HTMLElement>(':scope > .fx-subhead')] : []
  if (!body || heads.length !== 2) return { bubble: [], mic: [] }
  const part = (from: HTMLElement, to: Element | null, name: string): HTMLElement => {
    const nodes: Element[] = []
    for (let n: Element | null = from; n && n !== to; n = n.nextElementSibling) nodes.push(n)
    return h('section', { class: 'rv-panel studio-fx-part', 'data-studio-fx-part': name }, h('div', { class: 'rv-panel-body' }, ...nodes))
  }
  const bubble = part(heads[0]!, heads[1]!, 'bubble')
  const mic = part(heads[1]!, null, 'mic')
  return { bubble: [bubble], mic: [mic] }
}

/** Screen with the camera as a bubble, or the camera, or the audio view; each fills the stage box. */
function preview(sources: Sources, native = false): HTMLElement {
  const video = (stream: MediaStream, cls: string): HTMLVideoElement => {
    const el = h('video', { class: cls, autoplay: true, playsinline: true }) as HTMLVideoElement
    el.muted = true
    el.srcObject = stream
    return el
  }
  if (sources.screen) {
    return h('div', { class: 'composed' }, video(sources.screen, 'main'), sources.camera ? video(sources.camera, 'bubble studio-bubble') : null)
  }
  if (sources.camera) return h('div', { class: 'composed' }, video(sources.camera, 'main'))
  if (native) {
    return h('div', { class: 'audio-only rv-stage-empty', 'data-stage-native': '' },
      icon('screen', 40),
      h('strong', {}, 'Recording the display directly'),
      h('span', {}, 'FormREC records the chosen display on this computer; there is no preview here.'))
  }
  return h('div', { class: 'audio-only rv-stage-empty', 'data-stage-audio': '' },
    icon('mic', 40),
    h('strong', {}, 'Audio only'),
    h('span', {}, 'Your microphone records to its own track; the meter below shows its level.'))
}

/** A guest's tile: their picture over their initial, with their name. Fixed size, so a guest joining moves nothing. */
function tile(stream: MediaStream, name: string): HTMLElement {
  const video = h('video', { class: 'tile', autoplay: true, playsinline: true }) as HTMLVideoElement
  video.muted = true
  video.srcObject = stream
  return h('div', { class: 'rv-tile', 'data-tile': '' },
    h('span', { class: 'rv-tile-avatar', 'aria-hidden': 'true' }, icon('person', 22)),
    video,
    h('span', { class: 'rv-tile-name', 'data-tile-name': '' }, name),
  )
}

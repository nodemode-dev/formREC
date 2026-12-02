import { h } from './dom.js'
import { openEngine, type LevelEngine } from './level-engine.js'
import { BAND_HIGH_DB, BAND_LOW_DB, blockPeak, CLIP_LEVEL, dbfs, FLOOR_DB, RED_DB, zoneOf, type Zone } from './levels.js'
import { studioMic } from './studio-control.js'

const SVG = 'http://www.w3.org/2000/svg'
const GUIDES_KEY = 'formrec.record.guides'
const COLUMN_MS = 10
const BAR_W = 2
const BAR_GAP = 1
const HISTORY = 1024

type Shape = [string, Record<string, string>]

function svg(shapes: Shape[], size: number, attrs: Record<string, string> = {}): SVGSVGElement {
  const el = document.createElementNS(SVG, 'svg')
  const base: Record<string, string> = { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }
  for (const [k, v] of Object.entries({ ...base, ...attrs })) el.setAttribute(k, v)
  for (const [tag, a] of shapes) {
    const s = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(a)) s.setAttribute(k, v)
    el.append(s)
  }
  return el
}

const GRID_ICON: Shape[] = [['rect', { x: '3.5', y: '3.5', width: '17', height: '17', rx: '2' }], ['path', { d: 'M9.2 3.5v17M14.8 3.5v17M3.5 9.2h17M3.5 14.8h17' }]]
const MIC_ICON: Shape[] = [['rect', { x: '9', y: '3', width: '6', height: '11', rx: '3' }], ['path', { d: 'M5 11a7 7 0 0 0 14 0M12 18v3' }]]

function guidesArt(): SVGSVGElement {
  const line = (d: string, cls: string): Shape => ['path', { d, class: cls, 'vector-effect': 'non-scaling-stroke' }]
  return svg([
    line('M33.333 0V100M66.667 0V100M0 33.333H100M0 66.667H100', 'rp-guide-third'),
    line('M48 50H52M50 47V53', 'rp-guide-centre'),
    line('M0 12H100', 'rp-guide-head'),
    line('M5 5H95V95H5Z', 'rp-guide-safe'),
  ], 0, { viewBox: '0 0 100 100', preserveAspectRatio: 'none', width: '100%', height: '100%', class: 'rp-guides-art', 'stroke-width': '1' })
}

const readGuides = (): boolean => {
  try { return localStorage.getItem(GUIDES_KEY) !== 'off' } catch { return true }
}

export interface RecordStage {
  el: HTMLElement
  setMic(stream: MediaStream): void
  stop(): void
}

export function recordStage(stage: HTMLElement, signal: AbortSignal): RecordStage {
  const chipText = h('span', { class: 'rp-chip-text', 'data-rp-source-text': '' }, '')
  const chip = h('span', { class: 'rp-chip', 'data-rp-source': '', 'data-shown': 'false' }, chipText)
  let guidesOn = readGuides()
  const guidesButton = h('button', {
    type: 'button', class: 'rp-tool', 'data-rp-guides-toggle': '', 'aria-pressed': String(guidesOn), title: 'Framing guides', 'aria-label': 'Framing guides',
  }, svg(GRID_ICON, 16)) as HTMLButtonElement
  const guides = h('div', { class: 'rp-guides', 'data-rp-guides': '', 'data-on': String(guidesOn), 'aria-hidden': 'true' }, guidesArt())
  guidesButton.addEventListener('click', () => {
    guidesOn = !guidesOn
    guidesButton.setAttribute('aria-pressed', String(guidesOn))
    guides.dataset['on'] = String(guidesOn)
    try { localStorage.setItem(GUIDES_KEY, guidesOn ? 'on' : 'off') } catch { guidesButton.dataset['kept'] = 'view' }
  }, { signal })
  const top = h('div', { class: 'rp-top' }, chip, guidesButton)

  const canvas = h('canvas', { class: 'rp-wave', 'data-rp-wave': '', 'aria-hidden': 'true' }) as HTMLCanvasElement
  const device = h('span', { class: 'rp-device-name', 'data-rp-device': '' }, 'Microphone')
  const readNumber = h('span', { class: 'rp-read-num', 'data-rp-peak': '' }, '-inf')
  const readZone = h('span', { class: 'rp-read-zone', 'data-rp-zone': '' }, 'Waiting for sound')
  const clipFlag = h('span', { class: 'rp-clip', 'data-rp-clip': '', 'data-on': 'false' }, 'Clip')
  const audio = h('div', { class: 'rp-audio', 'data-rp-audio': '', 'data-zone': 'silent' },
    canvas,
    h('div', { class: 'rp-audio-head' }, h('span', { class: 'rp-device' }, svg(MIC_ICON, 14), device)),
    h('div', { class: 'rp-audio-read', 'aria-live': 'off' },
      h('span', { class: 'rp-read-row' }, readNumber, h('span', { class: 'rp-read-unit' }, 'dBFS peak')),
      h('span', { class: 'rp-read-row' }, readZone, clipFlag)),
    h('div', { class: 'rp-audio-scale', 'aria-hidden': 'true' },
      ...[0, -12, -24, -36, -48].map((db) => h('span', { class: 'rp-scale-mark', 'data-db': String(-db) }, String(db)))),
  )
  const el = h('div', { class: 'rp-layer', 'data-rp-layer': '', hidden: true }, guides, audio, top)
  requestAnimationFrame(() => {
    if (el.isConnected && getComputedStyle(el).position === 'absolute') el.hidden = false
    const root = stage.closest<HTMLElement>('[data-view="studio"]')
    if (root && !signal.aborted) follow(root)
  })

  const findVideo = (): HTMLVideoElement | null => stage.querySelector<HTMLVideoElement>('[data-stage-screen] video.main')
  const showSource = (): void => {
    const video = findVideo()
    const w = video?.videoWidth ?? 0
    const hh = video?.videoHeight ?? 0
    const shown = Boolean(video && w && hh)
    if (shown) {
      const rate = (video!.srcObject instanceof MediaStream ? video!.srcObject.getVideoTracks()[0]?.getSettings().frameRate : undefined) ?? 0
      const text = `${w} x ${hh}${rate ? ` · ${Math.round(rate)} fps` : ''}`
      if (chipText.textContent !== text) chipText.textContent = text
    }
    if (chip.dataset['shown'] !== String(shown)) chip.dataset['shown'] = String(shown)
  }
  for (const type of ['loadedmetadata', 'resize', 'emptied']) stage.addEventListener(type, showSource, { capture: true, signal })
  const watch = new MutationObserver(showSource)
  const screenBox = stage.querySelector('[data-stage-screen]')
  if (screenBox) watch.observe(screenBox, { childList: true })
  signal.addEventListener('abort', () => watch.disconnect())

  const peaks = new Float32Array(HISTORY)
  let head = 0
  let filled = 0
  let engine: LevelEngine | undefined
  let track: MediaStreamTrack | undefined
  let unlisten: (() => void) | undefined
  let frame = 0
  let lastZone: Zone = 'silent'
  let lastRead = ''
  let clipUntil = 0
  let shownPeak = 0
  let palette: Record<string, string> = {}
  let cssW = 0
  let cssH = 0

  const readPalette = (): void => {
    const s = getComputedStyle(audio)
    const v = (name: string): string => s.getPropertyValue(name).trim() || s.color
    palette = { bar: v('--rp-wave-bar'), quiet: v('--rp-wave-quiet'), target: v('--rp-wave-target'), red: v('--rp-wave-red'), band: v('--rp-wave-band'), line: v('--rp-wave-line') }
  }
  const sizeCanvas = (): void => {
    const r = canvas.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    cssW = r.width
    cssH = r.height
    const w = Math.max(1, Math.round(r.width * dpr))
    const hh = Math.max(1, Math.round(r.height * dpr))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== hh) canvas.height = hh
    readPalette()
  }
  const sizer = new ResizeObserver(sizeCanvas)
  sizer.observe(canvas)
  const themeWatch = new MutationObserver(readPalette)
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] })
  signal.addEventListener('abort', () => { sizer.disconnect(); themeWatch.disconnect() })

  const heightOf = (peak: number): number => {
    const db = dbfs(peak)
    if (!Number.isFinite(db) || db <= FLOOR_DB) return 0
    return Math.min(1, (db - FLOOR_DB) / -FLOOR_DB)
  }
  const colourOf = (peak: number): string => {
    const zone = zoneOf(dbfs(peak))
    return zone === 'red' ? palette['red']! : zone === 'target' ? palette['target']! : zone === 'quiet' || zone === 'low' ? palette['quiet']! : palette['bar']!
  }

  const draw = (): void => {
    frame = 0
    if (!engine) return
    if (track?.readyState === 'ended') { release(); return }
    const ctx = canvas.getContext('2d')
    if (ctx && cssW > 0 && cssH > 0) {
      const dpr = canvas.width / cssW
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, cssW, cssH)
      const mid = cssH / 2
      const half = cssH * 0.42
      ctx.fillStyle = palette['band']!
      const lo = (BAND_LOW_DB - FLOOR_DB) / -FLOOR_DB
      const hi = (BAND_HIGH_DB - FLOOR_DB) / -FLOOR_DB
      ctx.fillRect(0, mid - hi * half, cssW, (hi - lo) * half)
      ctx.fillRect(0, mid + lo * half, cssW, (hi - lo) * half)
      ctx.fillStyle = palette['line']!
      ctx.fillRect(0, Math.round(mid), cssW, 1)
      const red = (RED_DB - FLOOR_DB) / -FLOOR_DB
      ctx.fillRect(0, Math.round(mid - red * half), cssW, 1)
      ctx.fillRect(0, Math.round(mid + red * half), cssW, 1)
      const step = BAR_W + BAR_GAP
      const count = Math.min(filled, Math.floor(cssW / step))
      for (let i = 0; i < count; i += 1) {
        const p = peaks[(head - 1 - i + HISTORY) % HISTORY]!
        const amp = Math.max(1, heightOf(p) * half)
        ctx.fillStyle = colourOf(p)
        ctx.fillRect(cssW - (i + 1) * step, mid - amp, BAR_W, amp * 2)
      }
    }
    const now = performance.now()
    const db = dbfs(shownPeak)
    const text = Number.isFinite(db) ? db.toFixed(1) : '-inf'
    if (text !== lastRead) { readNumber.textContent = text; lastRead = text }
    const zone = zoneOf(db)
    if (zone !== lastZone) {
      lastZone = zone
      audio.dataset['zone'] = zone
      readZone.textContent = ZONE_WORDS[zone]
    }
    const clipping = now < clipUntil
    if (clipFlag.dataset['on'] !== String(clipping)) clipFlag.dataset['on'] = String(clipping)
    shownPeak *= 0.9
    frame = requestAnimationFrame(draw)
  }

  const onBlock = (samples: Float32Array, peak: number): void => {
    const per = Math.max(1, Math.round((engine?.sampleRate ?? 48_000) * COLUMN_MS / 1000))
    for (let i = 0; i < samples.length; i += per) {
      peaks[head] = blockPeak(samples.subarray(i, Math.min(samples.length, i + per)))
      head = (head + 1) % HISTORY
      if (filled < HISTORY) filled += 1
    }
    if (peak > shownPeak) shownPeak = peak
    if (peak >= CLIP_LEVEL) clipUntil = performance.now() + 1500
  }

  const release = (): void => {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    unlisten?.()
    unlisten = undefined
    engine?.stop()
    engine = undefined
    track = undefined
    filled = 0
    shownPeak = 0
    audio.dataset['live'] = 'false'
    const ctx = canvas.getContext('2d')
    ctx?.clearRect(0, 0, canvas.width, canvas.height)
  }

  const setMic = (stream: MediaStream): void => {
    release()
    const t = stream.getAudioTracks()[0]
    if (!t || signal.aborted || stage.closest('[data-layout]')?.getAttribute('data-layout') !== 'audio') return
    track = t
    const label = t.label || 'Microphone'
    if (device.textContent !== label) device.textContent = label
    void openEngine(stream).then((opened) => {
      if (signal.aborted || track !== t) { opened.stop(); return }
      engine = opened
      unlisten = opened.listen(onBlock)
      audio.dataset['live'] = 'true'
      sizeCanvas()
      frame = requestAnimationFrame(draw)
    }).catch(() => undefined)
  }

  let micStream: MediaStream | undefined
  const follow = (root: HTMLElement): void => {
    const check = (): void => {
      const live = root.dataset['state'] !== 'idle' && root.dataset['layout'] === 'audio'
      const next = live ? studioMic() : undefined
      if (next === micStream) return
      micStream = next
      if (next) setMic(next)
      else release()
    }
    const states = new MutationObserver(check)
    states.observe(root, { attributes: true, attributeFilter: ['data-state', 'data-layout'] })
    signal.addEventListener('abort', () => states.disconnect())
    check()
  }

  signal.addEventListener('abort', release)
  return { el, setMic, stop: release }
}

const ZONE_WORDS: Record<Zone, string> = {
  silent: 'Waiting for sound',
  quiet: 'Too quiet',
  low: 'A little quiet',
  target: 'Good level',
  high: 'Loud',
  red: 'Too loud',
}

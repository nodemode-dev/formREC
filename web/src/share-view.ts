/**
 * The share page's player (web/share.html, rendered by the share listener or written by a static export). The server
 * draws every element in the first frame; this module only wires them: speed (0.5x to 2.5x, the creator's default
 * first), keyboard shortcuts, theatre mode, fullscreen, picture-in-picture, captions, chapters and the transcript,
 * calls to action shown on the playhead, watch later, the email and password gates, view events, the engage feature's
 * comments and reactions (through the listener's /s-api/<shareId>/engage/ forward), the embed message protocol on /e/
 * pages (formrec-embed.js), and the video request page (/r/<secret>). For an encrypted export it decrypts the text and the media with
 * WebCrypto (AES-GCM, key from the password by PBKDF2) and fills the same skeleton in place.
 * Text is set with textContent; nothing is parsed as HTML.
 */
import { h } from './dom.js'

interface Boot {
  mode: 'network' | 'embed' | 'static' | 'index' | 'request'
  shareId?: string
  recordingId?: string
  /** engage's widgets ship and the listener forwards /s-api/<shareId>/engage/. */
  engage?: boolean
  api?: string
  speed?: number
  startMs?: number
  autoplay?: boolean
  muted?: boolean
  title?: string
  url?: string | null
  viewer?: string | null
  /** The recording's Noise filter (effects): play it through the noise suppressor. */
  noiseFilter?: boolean
  chapters?: { title: string; startMs: number }[]
  /** The renditions the listener has (R3-33), smallest first; none: only the original. */
  qualities?: Quality[]
  encrypted?: { salt: string; iterations: number; video: string; captions: boolean }
}

export interface Quality { height: number; width: number; kbps: number }

interface ViewData {
  title: string; summary: string; message: string; createdAt: string; durationMs: number
  chapters: { title: string; startMs: number }[]; transcript: { startMs: number; text: string }[]
  ctas: Cta[]; speed: number; download: boolean; views: number | null
  brand: { name: string }
}

export interface Cta { id?: string; label: string; url: string; show?: 'whole' | 'end' | 'window'; startMs?: number; endMs?: number }

/** Whether a CTA is on screen at ms: the owner player's rule (whole recording, the last 3 s, or a window). */
export function ctaOn(c: Pick<Cta, 'show' | 'startMs' | 'endMs'>, ms: number, durationMs: number): boolean {
  if (c.show === 'end') return durationMs > 0 && ms >= durationMs - 3000
  if (c.show === 'window') return ms >= (c.startMs ?? 0) && ms < (c.endMs ?? 0)
  return true
}

function ctaOf(el: HTMLElement): Cta {
  const show = el.dataset['svCtaShow']
  return {
    label: '', url: '',
    show: show === 'end' || show === 'window' ? show : 'whole',
    startMs: Number(el.dataset['svCtaStart'] ?? 0), endMs: Number(el.dataset['svCtaEnd'] ?? 0),
  }
}

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T | null => root.querySelector<T>(sel)
const LATER_KEY = 'formrec.share.later'

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const hr = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return hr > 0 ? `${hr}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`
}

function readBoot(root: ParentNode = document): Boot {
  try {
    return JSON.parse($('[data-sv-boot]', root)?.textContent ?? '{}') as Boot
  } catch {
    return { mode: 'network' }
  }
}

async function post(url: string, body: unknown): Promise<{ ok: boolean; error?: string; note?: string; logout?: string }> {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' })
    const data = (await res.json().catch(() => ({}))) as { error?: string; note?: string; logout?: string }
    return { ok: res.ok, ...data }
  } catch {
    return { ok: false, error: 'The host could not be reached.' }
  }
}

// ---- watch later (R3-64): kept in this browser, with a calendar reminder for 9 AM tomorrow ----

export interface Later { url: string; title: string; savedAt: string }

export function readLater(): Later[] {
  try {
    const list = JSON.parse(localStorage.getItem(LATER_KEY) ?? '[]') as Later[]
    return Array.isArray(list) ? list.filter((l) => typeof l.url === 'string' && /^https?:\/\//.test(l.url)).slice(0, 100) : []
  } catch {
    return []
  }
}

function writeLater(list: Later[]): void {
  try {
    localStorage.setItem(LATER_KEY, JSON.stringify(list.slice(0, 100)))
  } catch {
    // storage refused: the button still answers, the list is just not kept
  }
}

/** A calendar file reminding to watch at 9 AM the next day (Loom sends one reminder then). */
export function reminderIcs(item: Later, now = new Date()): string {
  const at = new Date(now)
  at.setDate(at.getDate() + 1)
  at.setHours(9, 0, 0, 0)
  const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const clean = (s: string): string => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/[\r\n]+/g, ' ')
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FormRec//Watch later//EN', 'BEGIN:VEVENT',
    `UID:${stamp(now)}-${Math.random().toString(36).slice(2)}@formrec`, `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(at)}`, `DTEND:${stamp(new Date(at.getTime() + 15 * 60_000))}`,
    `SUMMARY:${clean(`Watch: ${item.title}`)}`, `URL:${clean(item.url)}`, `DESCRIPTION:${clean(item.url)}`,
    'BEGIN:VALARM', 'TRIGGER:PT0M', 'ACTION:DISPLAY', `DESCRIPTION:${clean(`Watch: ${item.title}`)}`, 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
}

function wireLater(boot: Boot): void {
  const button = $<HTMLButtonElement>('[data-sv-later]')
  const label = $('[data-sv-later-label]')
  const url = boot.url ?? location.href.split('?')[0]!
  if (!button || !label || !/^https?:\/\//.test(url)) {
    if (button) button.hidden = true
    return
  }
  const set = (on: boolean): void => {
    button.setAttribute('aria-pressed', String(on))
    label.textContent = on ? 'Saved for later' : 'Watch later'
  }
  set(readLater().some((l) => l.url === url))
  button.addEventListener('click', () => {
    const list = readLater()
    const on = list.some((l) => l.url === url)
    writeLater(on ? list.filter((l) => l.url !== url) : [{ url, title: boot.title ?? document.title, savedAt: new Date().toISOString() }, ...list])
    set(!on)
  })
}

function laterList(): void {
  const box = $('[data-sv-later-list]')
  if (!box) return
  for (const item of readLater()) {
    const ics = URL.createObjectURL(new Blob([reminderIcs(item)], { type: 'text/calendar' }))
    box.append(h('li', { class: 'sv-later-row', 'data-sv-later-item': '' },
      h('a', { class: 'sv-row', href: item.url }, h('span', { class: 'sv-row-text' }, item.title)),
      h('a', { class: 'sv-btn', href: ics, download: 'watch-later.ics', 'data-sv-remind': '' }, 'Remind me at 9 AM')))
  }
}

// ---- gates ----

function wireGates(boot: Boot): void {
  const gate = $('[data-sv-gate]')
  if (!gate) return
  const shareId = gate.getAttribute('data-share-id') ?? ''
  const note = $('[data-sv-note]', gate)
  const say = (text: string): void => { if (note) note.textContent = text }
  const value = (form: HTMLFormElement, name: string): string => $<HTMLInputElement>(`[data-sv-input="${name}"]`, form)?.value.trim() ?? ''
  let email = ''
  gate.addEventListener('submit', (e) => {
    const form = e.target as HTMLFormElement
    e.preventDefault()
    void (async () => {
      const kind = form.getAttribute('data-sv-form')
      const api = `/s-api/${shareId}/`
      if (kind === 'password') {
        const r = await post(`${api}unlock`, { password: value(form, 'password') })
        return r.ok ? location.reload() : say(r.error ?? 'That did not work.')
      }
      if (kind === 'email') {
        const r = await post(`${api}identify`, { email: value(form, 'email') })
        return r.ok ? location.reload() : say(r.error ?? 'That did not work.')
      }
      if (kind === 'people-start') {
        email = value(form, 'email')
        const r = await post('/s-api/verify/start', { shareId, email })
        return say(r.ok ? (r.note ?? 'Ask the person who shared it for your code.') : (r.error ?? 'That did not work.'))
      }
      if (kind === 'people-finish') {
        const r = await post('/s-api/verify/finish', { email, code: value(form, 'code') })
        return r.ok ? location.reload() : say(r.error ?? 'That did not work.')
      }
      if (kind === 'decrypt') return decryptPage(boot, value(form, 'password'), say)
    })()
  })
  $('[data-sv-skip]', gate)?.addEventListener('click', () => {
    void post(`/s-api/${shareId}/identify`, { skip: true }).then((r) => (r.ok ? location.reload() : say(r.error ?? 'That did not work.')))
  })
}

// ---- encrypted export ----

function b64(text: string): Uint8Array {
  const bin = atob(text)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export async function keyFrom(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
}

export async function open(key: CryptoKey, sealed: ArrayBuffer): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(sealed)
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))
}

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`missing ${url}`)
  return res.arrayBuffer()
}

async function decryptPage(boot: Boot, password: string, say: (t: string) => void): Promise<void> {
  const enc = boot.encrypted
  if (!enc || !password) return
  say('Opening...')
  let key: CryptoKey
  let data: ViewData
  try {
    key = await keyFrom(password, b64(enc.salt), enc.iterations)
    data = JSON.parse(new TextDecoder().decode(await open(key, await fetchBytes('data.enc')))) as ViewData
  } catch {
    return say('That password is not right.')
  }
  try {
    const video = $<HTMLVideoElement>('[data-sv-video]')
    const media = new Blob([await open(key, await fetchBytes('media/video.enc'))], { type: enc.video })
    if (video) {
      video.src = URL.createObjectURL(media)
      if (enc.captions) {
        const vtt = new Blob([await open(key, await fetchBytes('media/captions.enc'))], { type: 'text/vtt' })
        video.append(h('track', { kind: 'captions', label: 'Captions', srclang: 'en', src: URL.createObjectURL(vtt), default: true, 'data-sv-track': '' }))
      }
    }
    const dl = $<HTMLAnchorElement>('[data-sv-download]')
    if (dl) {
      dl.href = URL.createObjectURL(media)
      dl.hidden = !data.download
    }
  } catch {
    return say('The page is damaged: a file is missing or changed.')
  }
  fillView(data)
  const gate = $('[data-sv-gate]')
  const main = $('[data-share-view]')
  if (gate) gate.hidden = true
  if (main) {
    main.hidden = false
    main.removeAttribute('data-locked')
  }
  wireViewer({ ...boot, chapters: data.chapters, speed: data.speed, title: data.title })
}

/** Fill the skeleton in place (an encrypted export, after decrypting). */
export function fillView(d: ViewData): void {
  const text = (sel: string, value: string): void => {
    const el = $(sel)
    if (!el) return
    el.textContent = value
    el.hidden = value === ''
  }
  document.title = d.title
  text('[data-sv-title]', d.title)
  text('[data-sv-summary]', d.summary)
  text('[data-sv-message]', d.message)
  text('[data-sv-brand-name]', d.brand.name)
  text('[data-sv-meta]', [new Date(d.createdAt).toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' }), clock(d.durationMs)].join(' . '))
  const clk = $('[data-sv-clock]')
  if (clk) clk.textContent = `0:00 / ${clock(d.durationMs)}`
  const row = (startMs: number, label: string, attr: Record<string, string>): HTMLElement =>
    h('li', {}, h('button', { type: 'button', class: 'sv-row', 'data-sv-seek': String(startMs), ...attr },
      h('span', { class: 'sv-time' }, clock(startMs)), h('span', { class: 'sv-row-text' }, label)))
  $('[data-sv-page="chapters"]')?.replaceChildren(...d.chapters.map((c, i) => row(c.startMs, c.title, { 'data-sv-chapter': String(i) })))
  $('[data-sv-page="transcript"]')?.replaceChildren(...d.transcript.map((c) => row(c.startMs, c.text, { 'data-sv-cue': '' })))
  const empty = $('[data-sv-empty="chapters"]')
  if (empty) empty.hidden = d.chapters.length > 0
  const ctas = $('[data-sv-ctas]')
  if (ctas) {
    ctas.replaceChildren(...d.ctas.filter((c) => /^https?:\/\//.test(c.url)).map((c, i) => {
      const attrs: Record<string, string> = { class: 'sv-cta', 'data-sv-cta': String(i), 'data-sv-cta-show': c.show ?? 'whole', href: c.url, target: '_blank', rel: 'noopener noreferrer' }
      if (c.id) attrs['data-sv-cta-id'] = c.id
      if (c.show === 'window') { attrs['data-sv-cta-start'] = String(c.startMs ?? 0); attrs['data-sv-cta-end'] = String(c.endMs ?? 0) }
      const a = h('a', attrs, c.label)
      a.toggleAttribute('data-sv-cta-off', !ctaOn(c, 0, d.durationMs))
      return a
    }))
    ctas.hidden = d.ctas.length === 0
  }
}

// ---- the player ----

// The app's player has the same keys and speeds (player-keys.ts; tests/player-controls.test.ts keeps the two equal).
// This page keeps its own copy because the share listener, the relay and static exports serve a fixed set of files.
export const SPEEDS = [0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5]

/** The keyboard map (R3-32): what a key does, or undefined. Exported for tests. */
export function keyAction(key: string): string | undefined {
  return ({
    k: 'toggle', ' ': 'toggle', j: 'back', ArrowLeft: 'back', l: 'forward', ArrowRight: 'forward', ',': 'step-back', '.': 'step-forward',
    f: 'fullscreen', m: 'mute', c: 'captions', t: 'theatre', p: 'pip', ArrowUp: 'louder', ArrowDown: 'quieter', '<': 'slower', '>': 'faster',
  } as Record<string, string>)[key.length === 1 ? key.toLowerCase() : key]
}

export function nextSpeed(current: number, dir: 1 | -1): number {
  const i = SPEEDS.findIndex((s) => s >= current - 1e-6)
  const at = i < 0 ? SPEEDS.length - 1 : i
  return SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, at + dir))]!
}

// ---- quality (R3-33): Auto and each height, like Loom's control at the bottom right of the player ----

const QUALITY_KEY = 'formrec.share.quality'

/**
 * The height Auto picks: the highest rendition that fits the player's rendered height times the device pixel ratio
 * (with 5% to spare, so a 700 px player on a plain screen still gets 720p) and that the connection carries (its
 * bit rate within 80% of the downlink, when one is known); else the smallest. `list` is any order.
 */
export function autoQuality(list: readonly Quality[], o: { boxHeight: number; dpr: number; kbps?: number }): number {
  const sorted = [...list].sort((a, b) => a.height - b.height)
  if (sorted.length === 0) return 0
  const want = Math.max(1, o.boxHeight) * Math.max(1, o.dpr) * 1.05
  const limit = o.kbps !== undefined && o.kbps > 0 ? o.kbps * 0.8 : Infinity
  const fits = sorted.filter((q) => q.height <= want && q.kbps <= limit)
  return (fits.at(-1) ?? sorted[0]!).height
}

/** The saved choice: 'auto' or a height; anything else is 'auto'. Storage that refuses is not an error. */
export function readQuality(): string {
  try {
    const v = localStorage.getItem(QUALITY_KEY)
    return v === 'auto' || (v !== null && /^\d{3,4}$/.test(v)) ? v : 'auto'
  } catch {
    return 'auto'
  }
}

function writeQuality(value: string): void {
  try {
    localStorage.setItem(QUALITY_KEY, value)
  } catch {
    // storage refused: the choice holds for this visit only
  }
}

/** The connection in kbit/s: the browser's own estimate when it gives one, else undefined (measured later). */
function downlinkKbps(): number | undefined {
  const d = (navigator as Navigator & { connection?: { downlink?: number } }).connection?.downlink
  return typeof d === 'number' && d > 0 ? d * 1000 : undefined
}

/**
 * Wires the quality control. The video's source changes only here: the time, the play state and the speed carry over,
 * the last frame stays on a canvas over the picture until the new source shows its frame (the poster stays when none
 * was shown yet), and nothing in the layout moves (the control has a fixed width, the canvas is absolutely placed).
 * `swapping` is read by the player's own painters and event reports so a swap looks like nothing happened.
 */
function wireQuality(boot: Boot, video: HTMLVideoElement, stage: HTMLElement, swapping: { on: boolean }, applyRate: (r: number) => void): void {
  const select = $<HTMLSelectElement>('[data-sv-quality]')
  const hold = $<HTMLCanvasElement>('[data-sv-hold]')
  const list = [...(boot.qualities ?? [])].sort((a, b) => a.height - b.height)
  if (!select) return
  if (list.length === 0 || !boot.api || (boot.mode !== 'network' && boot.mode !== 'embed')) { select.hidden = true; return }
  const src = (h: number): string => `${boot.api}media/video?q=${h}`
  const heights = list.map((q) => q.height)
  // The listener sends the highest rendition at or below 720 when no q is asked for; that is what is loaded now.
  let current = [...heights].filter((h) => h <= 720).at(-1) ?? 0
  const saved = readQuality()
  let choice = saved === 'auto' || heights.includes(Number(saved)) ? saved : 'auto'
  select.value = choice
  video.dataset['svHeight'] = String(current)
  let measured: number | undefined
  let token = 0
  const autoOption = select.querySelector<HTMLOptionElement>('option[value="auto"]')
  const paintLabel = (): void => {
    const text = choice === 'auto' && current > 0 ? `Auto (${current}p)` : 'Auto'
    if (autoOption && autoOption.textContent !== text) autoOption.textContent = text
    if (select.value !== choice) select.value = choice
  }
  const wanted = (): number => choice === 'auto'
    ? autoQuality(list, { boxHeight: stage.clientHeight, dpr: window.devicePixelRatio || 1, kbps: downlinkKbps() ?? measured })
    : Number(choice)
  const release = (): void => {
    if (hold) hold.hidden = true
    swapping.on = false
    // The painters sat still during the swap; one pass brings the clock, the seek bar and the chapter up to date.
    video.dispatchEvent(new Event('timeupdate'))
  }
  const swap = (height: number): void => {
    const at = video.currentTime
    const playing = !video.paused && !video.ended
    const mine = ++token
    if (hold && video.readyState >= 2 && video.videoWidth > 0) {
      hold.width = video.videoWidth
      hold.height = video.videoHeight
      hold.getContext('2d')?.drawImage(video, 0, 0)
      hold.hidden = false
    }
    swapping.on = true
    current = height
    video.dataset['svHeight'] = String(height)
    const cleanup = (): void => {
      video.removeEventListener('seeked', done)
      video.removeEventListener('loadeddata', done)
    }
    const done = (): void => {
      if (mine !== token) return cleanup()
      if (video.readyState < 2 || Math.abs(video.currentTime - at) > 1) return
      cleanup()
      release()
      if (playing) void video.play().catch(() => undefined)
    }
    video.addEventListener('loadedmetadata', () => {
      if (mine !== token) return
      applyRate(video.defaultPlaybackRate)
      if (at > 0) video.currentTime = at
      video.addEventListener('seeked', done)
      video.addEventListener('loadeddata', done)
    }, { once: true })
    // A source that never loads must not leave the old frame up for ever.
    setTimeout(() => { if (mine === token && swapping.on) release() }, 15_000)
    video.src = src(height)
    video.load()
    paintLabel()
  }
  const apply = (): void => {
    const h = wanted()
    if (h > 0 && h !== current) swap(h)
    else paintLabel()
  }
  select.addEventListener('change', () => {
    choice = select.value
    writeQuality(choice)
    apply()
  })
  // The player changed size (fullscreen, theatre mode, a resized window): Auto looks again, after the layout settles.
  let settle: ReturnType<typeof setTimeout> | undefined
  const relook = (): void => {
    if (choice !== 'auto') return
    clearTimeout(settle)
    settle = setTimeout(apply, 250)
  }
  document.addEventListener('fullscreenchange', relook)
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(relook).observe(stage)
  // Without the browser's estimate, the first seconds are measured: the start of the smallest file, timed.
  const measure = async (): Promise<void> => {
    if (downlinkKbps() !== undefined || choice !== 'auto') return
    try {
      const began = performance.now()
      const res = await fetch(src(heights[0]!), { headers: { Range: 'bytes=0-262143' }, credentials: 'same-origin' })
      const bytes = (await res.arrayBuffer()).byteLength
      const ms = Math.max(1, performance.now() - began)
      measured = (bytes * 8) / ms
    } catch {
      measured = undefined
    }
  }
  void measure().then(apply)
  if (choice !== 'auto') apply()
  paintLabel()
}

function wireViewer(boot: Boot): void {
  const root = $('[data-share-view]')
  const video = $<HTMLVideoElement>('[data-sv-video]')
  if (!root || !video) return
  const stage = $('[data-sv-stage]')!
  const playBtn = $<HTMLButtonElement>('[data-sv-play]')
  const big = $<HTMLButtonElement>('[data-sv-bigplay]')
  const clk = $('[data-sv-clock]')
  const progress = $<HTMLInputElement>('[data-sv-progress]')
  const speed = $<HTMLSelectElement>('[data-sv-speed]')
  const cc = $<HTMLButtonElement>('[data-sv-cc]')
  const mute = $<HTMLButtonElement>('[data-sv-mute]')
  const network = boot.mode === 'network' || boot.mode === 'embed'
  const visit = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20)
  // True while the quality control swaps the source: the player's painters and event reports sit still meanwhile.
  const swapping = { on: false }
  const send = (type: string, extra: Record<string, unknown> = {}): void => {
    if (!network || !boot.api || swapping.on) return
    const height = Number(video.dataset['svHeight'])
    void fetch(`${boot.api}events`, { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, visit, atMs: Math.round(video.currentTime * 1000), ...(height >= 100 ? { quality: height } : {}), ...extra }) }).catch(() => undefined)
  }
  const rate = SPEEDS.includes(boot.speed ?? 1) ? boot.speed ?? 1 : 1
  const applyRate = (r: number): void => {
    video.playbackRate = r
    video.defaultPlaybackRate = r
    if (speed && speed.value !== String(r)) speed.value = String(r)
  }
  applyRate(rate)
  const ready = (): void => {
    applyRate(Number(speed?.value ?? rate))
    if (boot.startMs && boot.startMs > 0 && video.currentTime < 0.1) video.currentTime = boot.startMs / 1000
  }
  // The metadata may have arrived before this module ran.
  if (video.readyState >= 1) ready()
  else video.addEventListener('loadedmetadata', ready, { once: true })
  if (boot.muted) video.muted = true
  const total = (): number => (Number.isFinite(video.duration) ? video.duration * 1000 : 0)
  const paint = (): void => {
    if (swapping.on) return
    const ms = video.currentTime * 1000
    const all = total()
    const next = `${clock(ms)} / ${clock(all || 0)}`
    if (clk && clk.textContent !== next && all > 0) clk.textContent = next
    if (progress && all > 0 && document.activeElement !== progress) progress.value = String(Math.round((ms / all) * 1000))
    const playing = !video.paused
    root.toggleAttribute('data-playing', playing)
    playBtn?.setAttribute('aria-label', playing ? 'Pause (K)' : 'Play (K)')
    highlight(ms)
    paintCtas(ms, all)
  }
  // CTAs keep their place; only data-sv-cta-off changes (visibility), and only when it differs.
  const ctaEls = Array.from(document.querySelectorAll<HTMLElement>('[data-sv-cta]'))
  const ctaRules = ctaEls.map(ctaOf)
  const paintCtas = (ms: number, all: number): void => {
    ctaEls.forEach((el, i) => {
      const off = !ctaOn(ctaRules[i]!, ms, all)
      if (el.hasAttribute('data-sv-cta-off') !== off) el.toggleAttribute('data-sv-cta-off', off)
    })
  }
  // Only rows whose state changes are touched.
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-sv-chapter]'))
  const starts = rows.map((r) => Number(r.dataset['svSeek']))
  const highlight = (ms: number): void => {
    let now = -1
    for (let i = 0; i < starts.length; i++) if (starts[i]! <= ms) now = i
    rows.forEach((r, i) => { if (r.classList.contains('is-now') !== (i === now)) r.classList.toggle('is-now', i === now) })
  }
  const toggle = (): void => { if (video.paused) void video.play().catch(() => undefined); else video.pause() }
  const seekBy = (s: number): void => { video.currentTime = Math.max(0, Math.min(video.duration || Infinity, video.currentTime + s)) }
  const fullscreen = (): void => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    else void stage.requestFullscreen?.().catch(() => undefined)
  }
  const pip = (): void => {
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => undefined)
    else if (document.pictureInPictureEnabled) void video.requestPictureInPicture().catch(() => undefined)
  }
  // Captions are drawn in the page's own box over the picture (absolutely placed, so nothing moves), from the track's
  // active cues; the browser's own caption rendering is never used.
  const cueBox = $('[data-sv-cue-box]')
  let showCaptions = cc?.getAttribute('aria-pressed') !== 'false'
  const paintCue = (): void => {
    const track = video.textTracks[0]
    const cues = track?.activeCues ? Array.from(track.activeCues) as VTTCue[] : []
    const text = showCaptions ? cues.map((c) => c.text.replace(/<[^>]*>/g, '')).join('\n') : ''
    if (cueBox && cueBox.textContent !== text) cueBox.textContent = text
  }
  const captions = (on?: boolean): void => {
    const track = video.textTracks[0]
    if (!track) return
    showCaptions = on ?? !showCaptions
    if (track.mode !== 'hidden') track.mode = 'hidden'
    track.oncuechange = paintCue
    cc?.setAttribute('aria-pressed', String(showCaptions))
    paintCue()
  }
  const theatre = (): void => {
    const on = !root.classList.contains('is-theatre')
    root.classList.toggle('is-theatre', on)
    $('[data-sv-theatre]')?.setAttribute('aria-pressed', String(on))
  }
  const doMute = (): void => {
    video.muted = !video.muted
    mute?.setAttribute('aria-pressed', String(video.muted))
  }
  playBtn?.addEventListener('click', toggle)
  big?.addEventListener('click', toggle)
  video.addEventListener('click', toggle)
  for (const ev of ['timeupdate', 'play', 'pause', 'seeked', 'durationchange']) video.addEventListener(ev, paint)
  progress?.addEventListener('input', () => { if (total() > 0) video.currentTime = (Number(progress.value) / 1000) * (total() / 1000) })
  speed?.addEventListener('change', () => { applyRate(Number(speed.value)); send('speed', { speed: Number(speed.value) }) })
  cc?.addEventListener('click', () => captions())
  mute?.addEventListener('click', doMute)
  $('[data-sv-theatre]')?.addEventListener('click', theatre)
  $('[data-sv-full]')?.addEventListener('click', fullscreen)
  const pipBtn = $<HTMLButtonElement>('[data-sv-pip]')
  if (pipBtn && !document.pictureInPictureEnabled) pipBtn.disabled = true
  pipBtn?.addEventListener('click', pip)
  // Captions start on when there are any (the button says so from the first frame).
  const captionsOn = (): void => captions(showCaptions)
  video.textTracks.addEventListener?.('addtrack', captionsOn)
  if (video.textTracks[0]) captionsOn()
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    const seek = target.closest<HTMLElement>('[data-sv-seek]')
    if (seek) {
      video.currentTime = Number(seek.dataset['svSeek']) / 1000
      void video.play().catch(() => undefined)
      return
    }
    const tab = target.closest<HTMLElement>('[data-sv-tab]')?.dataset['svTab']
    if (tab) {
      for (const b of document.querySelectorAll<HTMLElement>('[data-sv-tab]')) b.setAttribute('aria-selected', String(b.dataset['svTab'] === tab))
      for (const p of document.querySelectorAll<HTMLElement>('[data-sv-page]')) p.hidden = p.dataset['svPage'] !== tab
      const empty = $('[data-sv-empty="chapters"]')
      if (empty) empty.hidden = tab !== 'chapters' || rows.length > 0
      return
    }
    const cta = target.closest<HTMLElement>('[data-sv-cta]')
    if (cta) {
      send('cta', { label: (cta.textContent ?? '').slice(0, 80) })
      // engage logs the click and tells the owner (its ctas/:id/click), when the listener forwards engage.
      const id = cta.dataset['svCtaId']
      if (id && network && boot.engage && boot.api) void fetch(`${boot.api}engage/ctas/${encodeURIComponent(id)}/click`, { method: 'POST', keepalive: true, credentials: 'same-origin' }).catch(() => undefined)
    }
    if (target.closest('[data-sv-download]')) send('download')
  })
  document.addEventListener('keydown', (e) => {
    const el = e.target as HTMLElement
    if (e.metaKey || e.ctrlKey || e.altKey || el.closest('input, select, textarea, [contenteditable]')) return
    const act = keyAction(e.key)
    if (!act) return
    e.preventDefault()
    if (act === 'toggle') toggle()
    else if (act === 'back') seekBy(-6)
    else if (act === 'forward') seekBy(6)
    else if (act === 'step-back') seekBy(-1)
    else if (act === 'step-forward') seekBy(1)
    else if (act === 'fullscreen') fullscreen()
    else if (act === 'mute') doMute()
    else if (act === 'captions') captions()
    else if (act === 'theatre') theatre()
    else if (act === 'pip') pip()
    else if (act === 'louder') video.volume = Math.min(1, video.volume + 0.1)
    else if (act === 'quieter') video.volume = Math.max(0, video.volume - 0.1)
    else if (act === 'slower' || act === 'faster') applyRate(nextSpeed(video.playbackRate, act === 'faster' ? 1 : -1))
  })
  // View events for the engage feature's insights (share-events.jsonl).
  let viewed = false
  const marks = new Set<number>()
  video.addEventListener('play', () => {
    if (!viewed) { viewed = true; send('view') }
    send('play')
  })
  video.addEventListener('pause', () => { if (!video.ended) send('pause') })
  video.addEventListener('seeked', () => send('seek'))
  video.addEventListener('ended', () => send('complete', { percent: 100 }))
  video.addEventListener('timeupdate', () => {
    const all = total()
    if (all <= 0) return
    const pct = Math.floor(((video.currentTime * 1000) / all) * 4) * 25
    if (pct > 0 && pct < 100 && !marks.has(pct)) { marks.add(pct); send('progress', { percent: pct }) }
  })
  if (network) setTimeout(() => { if (!viewed) { viewed = true; send('view') } }, 3000)
  if (boot.autoplay) {
    void video.play().catch(() => {
      video.muted = true
      mute?.setAttribute('aria-pressed', 'true')
      return video.play().catch(() => undefined)
    })
  }
  // The recording's Noise filter (effects, R2-15): loaded only when it is on; the page has no switch, the owner chose.
  if (boot.noiseFilter && network) {
    // data-sv-noise says what the filter is doing (idle, starting, on, off, unavailable); an attribute, so nothing moves.
    root.dataset['svNoise'] = 'starting'
    void import('./effects-noise-player.js').then((m) => {
      const filter = m.createPlayerFilter(document, { base: '/s/', elements: () => [video], onChange: () => { root.dataset['svNoise'] = filter.state() } })
      Object.defineProperty(root, 'noiseLevels', { value: () => filter.levels() })
      filter.setEnabled(true)
    }).catch(() => { root.dataset['svNoise'] = 'unavailable' })
  }
  wireLater(boot)
  wireQuality(boot, video, stage, swapping, applyRate)
  if (boot.mode === 'embed') wireEmbed(video, toggle)
  if (boot.engage && boot.mode === 'network') void mountEngage(boot, video)
  // The AI avatar's box is in the first frame (page.ts); its face is drawn by a module loaded only when it is there.
  const avatar = $('[data-avatar]', root)
  if (avatar && boot.mode !== 'static') void import('./avatar-share.js').then((m) => m.mountAvatar(avatar, video), () => undefined)
  // The keystrokes layer (keycast), in the first frame only when the owner turned it on for this recording.
  const keycast = $('[data-keycast]', root)
  if (keycast && boot.mode !== 'static') void import('./keycast-share.js').then((m) => m.mountKeycast(keycast, video), () => undefined)
}

// ---- the embed protocol (R4-82, R3-21): what formrec-embed.js on the embedding page talks to ----

export type EmbedCommand = { command: 'play' | 'pause' } | { command: 'seek'; ms: number }

/** A message from the embedding page as a command, or undefined when it is not one (any other shape is ignored). */
export function embedCommand(data: unknown): EmbedCommand | undefined {
  if (!data || typeof data !== 'object') return undefined
  const d = data as { source?: unknown; command?: unknown; ms?: unknown }
  if (d.source !== 'formrec-embed') return undefined
  if (d.command === 'play' || d.command === 'pause') return { command: d.command }
  if (d.command === 'seek' && typeof d.ms === 'number' && Number.isFinite(d.ms) && d.ms >= 0) return { command: 'seek', ms: Math.min(d.ms, 24 * 3600_000) }
  return undefined
}

/** The embedding page's origin, when the browser tells it (ancestorOrigins, else the referrer). */
function parentOrigin(): string | undefined {
  const ancestors = (location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins
  const first = ancestors && ancestors.length > 0 ? ancestors[0] : undefined
  const from = first ?? document.referrer
  try {
    const u = new URL(from)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : undefined
  } catch {
    return undefined
  }
}

/**
 * Commands are read only from the window that embeds this page (and from its origin once that is known); events
 * ({ source: 'formrec-player', event, ms, durationMs }) are posted only to that origin, never to '*'. When the
 * browser does not say who embeds the page, the first command from the parent window names the origin.
 */
function wireEmbed(video: HTMLVideoElement, toggle: () => void): void {
  if (window.parent === window) return
  let origin = parentOrigin()
  const post = (event: string): void => {
    if (!origin) return
    window.parent.postMessage({ source: 'formrec-player', event, ms: Math.round(video.currentTime * 1000), durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined }, origin)
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return
    if (origin && e.origin !== origin) return
    const cmd = embedCommand(e.data)
    if (!cmd) return
    origin ??= e.origin
    if (cmd.command === 'play') { if (video.paused) toggle() }
    else if (cmd.command === 'pause') { if (!video.paused) toggle() }
    else if (cmd.command === 'seek') video.currentTime = cmd.ms / 1000
  })
  let last = 0
  video.addEventListener('timeupdate', () => {
    const now = performance.now()
    if (now - last < 250) return
    last = now
    post('timeupdate')
  })
  for (const ev of ['play', 'pause', 'seeked', 'ended']) video.addEventListener(ev, () => post(ev))
  if (video.readyState >= 1) post('ready')
  else video.addEventListener('loadedmetadata', () => post('ready'), { once: true })
}

/** The engage feature's comments and reactions, when its widgets ship with this client (skipped when absent). */
async function mountEngage(boot: Boot, video: HTMLVideoElement): Promise<void> {
  const comments = $('[data-sv-comments]')
  const reactions = $('[data-sv-reactions]')
  if ((!comments && !reactions) || !boot.api || !boot.recordingId) return
  const path = './engage-widgets.js'
  const base = `${boot.api}engage/`
  try {
    const mod = (await import(path)) as { mountComments?: (el: HTMLElement, ctx: unknown) => void; mountReactions?: (el: HTMLElement, ctx: unknown) => void }
    // engage-widgets.ts EngageWidgetContext: api(path, init) answers paths relative to this recording.
    const ctx = {
      api: (p: string, init?: RequestInit): Promise<Response> => fetch(base + p.replace(/^\/+/, ''), { credentials: 'same-origin', ...init }),
      recordingId: boot.recordingId,
      canModerate: false,
      now: () => Math.round(video.currentTime * 1000), seek: (ms: number) => { video.currentTime = ms / 1000 },
    }
    if (comments) mod.mountComments?.(comments, ctx)
    if (reactions) mod.mountReactions?.(reactions, ctx)
  } catch {
    // no widgets in this build
  }
}

// ---- the video request page (/r/<secret>): record the camera or the screen, or send a WebM file ----

/** The upload URL for a request: its own path with the length, the note and the name as query values. */
export function requestUploadUrl(api: string, o: { durationMs: number; note: string; name: string }): string {
  const q = new URLSearchParams({ durationMs: String(Math.max(0, Math.round(o.durationMs))) })
  if (o.note.trim()) q.set('note', o.note.trim().slice(0, 2000))
  if (o.name.trim()) q.set('name', o.name.trim().slice(0, 80))
  return `${api}?${q.toString()}`
}

function wireRequest(boot: Boot): void {
  const root = $('[data-sv-request]')
  if (!root || !boot.api) return
  const api = boot.api
  const note = $('[data-sv-note]', root)
  const say = (text: string): void => { if (note) note.textContent = text }
  const preview = $<HTMLVideoElement>('[data-sv-req-preview]', root)
  const stopBtn = $<HTMLButtonElement>('[data-sv-req-stop]', root)
  const recordBtns = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-sv-req-record]'))
  const field = (name: string): string => $<HTMLInputElement>(`[data-sv-input="${name}"]`, root)?.value ?? ''
  const send = async (blob: Blob, durationMs: number): Promise<void> => {
    say('Sending...')
    try {
      const res = await fetch(requestUploadUrl(api, { durationMs, note: field('note'), name: field('name') }), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'video/webm' }, body: blob })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (res.ok) {
        root.setAttribute('data-sv-sent', '')
        for (const b of recordBtns) b.disabled = true
        say('Sent. Thank you: the person who asked has your recording.')
      } else say(data.error ?? 'That did not work.')
    } catch {
      say('The host could not be reached.')
    }
  }
  let recorder: MediaRecorder | undefined
  let started = 0
  const chunks: Blob[] = []
  const record = async (kind: string): Promise<void> => {
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'camera' })
      const screen = kind === 'screen' ? await navigator.mediaDevices.getDisplayMedia({ video: true }) : undefined
      const stream = new MediaStream([...(screen?.getVideoTracks() ?? []), ...mic.getTracks()])
      if (preview) { preview.srcObject = stream; void preview.play().catch(() => undefined) }
      chunks.length = 0
      recorder = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported('video/webm') ? 'video/webm' : '' })
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
      recorder.onstop = () => {
        for (const t of stream.getTracks()) t.stop()
        if (preview) preview.srcObject = null
        void send(new Blob(chunks, { type: 'video/webm' }), performance.now() - started)
      }
      started = performance.now()
      recorder.start(1000)
      for (const b of recordBtns) b.disabled = true
      if (stopBtn) stopBtn.disabled = false
      say('Recording...')
    } catch {
      say('The camera, screen or microphone could not be opened.')
    }
  }
  for (const b of recordBtns) b.addEventListener('click', () => void record(b.dataset['svReqRecord'] ?? 'camera'))
  stopBtn?.addEventListener('click', () => {
    stopBtn.disabled = true
    if (recorder?.state === 'recording') recorder.stop()
  })
  const file = $<HTMLInputElement>('[data-sv-req-file]', root)
  file?.addEventListener('change', () => {
    const f = file.files?.[0]
    if (f) void send(f, 0)
  })
  root.querySelector('form')?.addEventListener('submit', (e) => e.preventDefault())
}

/**
 * Viewer sign-in on any server page (gate, front page, share page): the email form asks for a link, Sign out ends the
 * session. The controls are drawn by the server; this only listens (delegated, so nothing is rebuilt).
 */
function wireAccount(): void {
  const say = (text: string): void => {
    const note = $('[data-sv-note]')
    if (note) note.textContent = text
  }
  document.addEventListener('submit', (e) => {
    const form = e.target as HTMLFormElement
    if (form.getAttribute('data-sv-form') !== 'signin-email') return
    e.preventDefault()
    const email = $<HTMLInputElement>('[data-sv-input="email"]', form)?.value.trim() ?? ''
    say('Sending...')
    void post('/s-api/auth/email', { email, return: form.getAttribute('data-return') ?? '/' }).then((r) => say(r.ok ? (r.note ?? 'Check your email for the link.') : (r.error ?? 'That did not work.')))
  })
  document.addEventListener('click', (e) => {
    if (!(e.target as Element).closest('[data-sv-signout]')) return
    // A SAML session also signs out at the identity provider: the answer carries the signed LogoutRequest's https address.
    void post('/s-api/auth/signout', {}).then((r) => {
      if (!r.ok) return say(r.error ?? 'That did not work.')
      if (r.logout && /^https:\/\//.test(r.logout)) location.assign(r.logout)
      else location.reload()
    })
  })
}

function start(): void {
  const boot = readBoot()
  wireAccount()
  if (boot.mode === 'index') return laterList()
  if (boot.mode === 'request') return wireRequest(boot)
  wireGates(boot)
  const main = $('[data-share-view]')
  if (main && !main.hidden) wireViewer(boot)
}

if (typeof document !== 'undefined' && document.querySelector('[data-sv-boot], [data-sv-gate]')) start()

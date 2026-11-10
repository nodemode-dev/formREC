/**
 * The share page's player (web/share.html, rendered by the share listener or written by a static export). The server
 * draws every element in the first frame; this module only wires them: speed (0.5x to 2.5x, the creator's default
 * first), keyboard shortcuts, quality, theatre mode, fullscreen, picture-in-picture, captions, chapters and the
 * transcript, calls to action, watch later, the email and password gates, view events, and the engage feature's
 * comments and reactions when its widgets ship. For an encrypted export it decrypts the text and the media with
 * WebCrypto (AES-GCM, key from the password by PBKDF2) and fills the same skeleton in place.
 * Text is set with textContent; nothing is parsed as HTML.
 */
import { h } from './dom.js'

interface Boot {
  mode: 'network' | 'embed' | 'static' | 'index'
  shareId?: string
  api?: string
  speed?: number
  startMs?: number
  autoplay?: boolean
  muted?: boolean
  title?: string
  url?: string | null
  viewer?: string | null
  chapters?: { title: string; startMs: number }[]
  encrypted?: { salt: string; iterations: number; video: string; captions: boolean }
}

interface ViewData {
  title: string; summary: string; message: string; createdAt: string; durationMs: number
  chapters: { title: string; startMs: number }[]; transcript: { startMs: number; text: string }[]
  ctas: { label: string; url: string }[]; speed: number; download: boolean; views: number | null
  brand: { name: string }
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

async function post(url: string, body: unknown): Promise<{ ok: boolean; error?: string; note?: string }> {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' })
    const data = (await res.json().catch(() => ({}))) as { error?: string; note?: string }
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
    ctas.replaceChildren(...d.ctas.filter((c) => /^https?:\/\//.test(c.url)).map((c, i) =>
      h('a', { class: 'sv-cta', 'data-sv-cta': String(i), href: c.url, target: '_blank', rel: 'noopener noreferrer' }, c.label)))
    ctas.hidden = d.ctas.length === 0
  }
}

// ---- the player ----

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
  const quality = $<HTMLSelectElement>('[data-sv-quality]')
  const cc = $<HTMLButtonElement>('[data-sv-cc]')
  const mute = $<HTMLButtonElement>('[data-sv-mute]')
  const network = boot.mode === 'network' || boot.mode === 'embed'
  const visit = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20)
  const send = (type: string, extra: Record<string, unknown> = {}): void => {
    if (!network || !boot.api) return
    void fetch(`${boot.api}events`, { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, visit, atMs: Math.round(video.currentTime * 1000), ...extra }) }).catch(() => undefined)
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
    const ms = video.currentTime * 1000
    const all = total()
    const next = `${clock(ms)} / ${clock(all || 0)}`
    if (clk && clk.textContent !== next && all > 0) clk.textContent = next
    if (progress && all > 0 && document.activeElement !== progress) progress.value = String(Math.round((ms / all) * 1000))
    const playing = !video.paused
    root.toggleAttribute('data-playing', playing)
    playBtn?.setAttribute('aria-label', playing ? 'Pause (K)' : 'Play (K)')
    highlight(ms)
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
  quality?.addEventListener('change', () => {
    if (!boot.api) return
    const at = video.currentTime
    const paused = video.paused
    video.src = `${boot.api}media/${quality.value === 'proxy' ? 'proxy' : 'video'}`
    video.addEventListener('loadedmetadata', () => { video.currentTime = at; applyRate(Number(speed?.value ?? rate)); if (!paused) void video.play().catch(() => undefined) }, { once: true })
  })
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
    if (cta) send('cta', { label: (cta.textContent ?? '').slice(0, 80) })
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
  wireLater(boot)
  void mountEngage(boot, video)
}

/** The engage feature's comments and reactions, when its widgets ship with this client (skipped when absent). */
async function mountEngage(boot: Boot, video: HTMLVideoElement): Promise<void> {
  const comments = $('[data-sv-comments]')
  const reactions = $('[data-sv-reactions]')
  if (!comments && !reactions) return
  const path = './engage-widgets.js'
  try {
    const mod = (await import(path)) as { mountComments?: (el: HTMLElement, ctx: unknown) => void; mountReactions?: (el: HTMLElement, ctx: unknown) => void }
    const ctx = {
      shareId: boot.shareId, api: boot.api, viewer: boot.viewer ?? null, title: boot.title,
      now: () => Math.round(video.currentTime * 1000), seek: (ms: number) => { video.currentTime = ms / 1000 },
      play: () => void video.play().catch(() => undefined), pause: () => video.pause(),
    }
    if (comments) mod.mountComments?.(comments, ctx)
    if (reactions) mod.mountReactions?.(reactions, ctx)
  } catch {
    // no widgets in this build
  }
}

function start(): void {
  const boot = readBoot()
  if (boot.mode === 'index') return laterList()
  wireGates(boot)
  const main = $('[data-share-view]')
  if (main && !main.hidden) wireViewer(boot)
}

if (typeof document !== 'undefined' && document.querySelector('[data-sv-boot], [data-sv-gate]')) start()

/**
 * The control bar of the app's player, its demos and the share page (/v/, /e/): one bar under the picture, drawn by
 * FormRec rather than the browser, so it looks and sits the same in Chromium, Firefox and WebKit and can never be cut
 * off by the stage. Play, the time, a scrubber with the chapters marked on it (hover shows the time and the chapter),
 * volume, the controls features add (captions), speed, picture in picture where the browser offers it, and full screen.
 * Over the picture: a big play button while paused and a surface that plays or pauses on a click and goes full screen
 * on a double click. Keys in player-keys.ts. The share page serves this file by name (compiled into dist/web) and
 * hands the bar an empty element the server already drew at its final size (`host`), so nothing is inserted into the
 * page's layout; its styles are web/styles/player-bar.css.
 *
 * Nothing here is inserted or removed after the first frame: state is attributes on the frame (data-playing,
 * data-muted, data-full) and CSS custom properties read by transforms, so playing, seeking and hovering move nothing.
 */
import { h } from './dom.js'
import { icon } from './view-kit.js'
import { clockOf, keyAction, nextSpeed, SPEEDS } from './player-keys.js'
import type { Timeline } from './sync.js'

export interface ControlChapter { startMs: number; endMs: number; title: string }

/** What the bar needs of a timeline: the app's Timeline (several tracks) or one video (the share page). */
export type ControlsClock = Pick<Timeline, 'ms' | 'place' | 'elements'>

export interface ControlsOptions {
  /** The element that leads the timeline (the main video, or the first microphone of an audio recording). */
  lead: HTMLMediaElement
  timeline: ControlsClock
  /** The recording's length, known before the media loads, so the clock has its width from the first frame. */
  durationMs: number
  chapters: readonly ControlChapter[]
  /** What full screen shows: the stage and this bar. */
  frame: HTMLElement
  /** The picture's box, which gets the big play button and the click surface. */
  stage: HTMLElement
  /** The picture, for picture in picture; null for audio. */
  video: HTMLVideoElement | null
  /** Buttons features add (registry's playerControls), already rendered. */
  extra: readonly HTMLElement[]
  signal: AbortSignal
  /** An empty element already in the page, at the bar's final size, that becomes the bar (the share page). */
  host?: HTMLElement
  /** False leaves the speed control out (the share page's hide_speed). */
  speed?: boolean
  /** What the C key does when no control of `extra` carries data-transcripts-cc. */
  onCaptions?: () => void
  /** What the T key does (theatre mode); without it the key does nothing. */
  onTheatre?: () => void
  /**
   * A live picture (the live link's page): no clock, no scrubber, no speed and no seeking keys, since there is nothing
   * to seek in; a LIVE mark in their place (data-pc-live, a button the page makes jump to the live edge), play, mute
   * and volume, picture in picture and full screen stay.
   */
  live?: boolean
}

export interface Controls {
  bar: HTMLElement
  /** Put over the picture right after the media, under every feature's layer. */
  surface: HTMLElement
  bigPlay: HTMLElement
}

/**
 * Start playing `el` the way the bar and the share page do. A play the browser refuses (the autoplay policy, a source
 * it cannot play) must not leave a bar saying "playing" over a picture that is not: the element is paused, and a
 * `playrefused` event (detail: the error's name) makes every bar on it draw that, with the reason on its frame as
 * data-play-error. A play cut short by a load or a pause (AbortError) is already drawn by the events that cut it.
 * Resolves true when it plays.
 */
export function startPlay(el: HTMLMediaElement): Promise<boolean> {
  return el.play().then(() => true, (err: unknown) => {
    const name = err instanceof DOMException ? err.name : 'Error'
    if (name !== 'AbortError') el.pause()
    el.dispatchEvent(new CustomEvent('playrefused', { detail: name }))
    return false
  })
}

const STEP_S = 6
const FINE_S = 1
const KEY_STEP_S = 5

/** Whether this browser lets a page open picture in picture (Chromium and WebKit; Firefox draws its own). */
export function pipAvailable(video: HTMLVideoElement | null): boolean {
  return Boolean(video && 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function')
}

/** The chapter at `ms`, or undefined. */
export function chapterAt(chapters: readonly ControlChapter[], ms: number): ControlChapter | undefined {
  return chapters.find((c) => ms >= c.startMs && ms < c.endMs)
}

/** The scrubber's chapter marks: left and width in fractions of the whole, a gap left between neighbours. */
export function chapterSegments(chapters: readonly ControlChapter[], durationMs: number): { left: number; width: number }[] {
  if (durationMs <= 0 || chapters.length < 2) return []
  return chapters.map((c) => {
    const left = Math.max(0, Math.min(1, c.startMs / durationMs))
    const right = Math.max(left, Math.min(1, c.endMs / durationMs))
    return { left, width: right - left }
  })
}

export function controlBar(o: ControlsOptions): Controls {
  const { lead, timeline, frame, signal } = o
  const totalMs = (): number => {
    const d = Number.isFinite(lead.duration) && lead.duration > 0 ? lead.duration * 1000 : 0
    return Math.max(o.durationMs, d)
  }
  const btn = (attrs: Record<string, string>, ...kids: Node[]): HTMLButtonElement =>
    h('button', { type: 'button', class: 'rv-pc-btn', ...attrs }, ...kids) as HTMLButtonElement

  // Play and pause: both icons are drawn once; CSS shows the one that fits the frame's state.
  const play = btn({ 'data-pc-play': '', 'aria-label': 'Play (K)' },
    h('span', { class: 'rv-pc-when-paused' }, icon('play', 18)), h('span', { class: 'rv-pc-when-playing' }, icon('pause', 18)))

  const total = clockOf(o.durationMs / 1000)
  const now = h('span', { class: 'rv-pc-now', 'data-pc-now': '' }, clockOf(0))
  const clockEl = h('span', { class: 'rv-pc-clock', 'data-pc-clock': '' }, now, h('span', { class: 'rv-pc-sep' }, ' / '), h('span', {}, total))
  // Wide enough for the longest time this recording shows, so ticking digits move nothing.
  clockEl.style.setProperty('--pc-clock-ch', String(total.length * 2 + 3))

  // The scrubber: a slider the keyboard and assistive tech can use, drawn as a track with the chapters marked.
  const segs = chapterSegments(o.chapters, o.durationMs)
  const marks = h('span', { class: 'rv-pc-marks', 'aria-hidden': 'true' }, ...segs.map((s) => {
    const el = h('span', { class: 'rv-pc-mark' })
    el.style.left = `${s.left * 100}%`
    el.style.width = `${s.width * 100}%`
    return el
  }))
  const loaded = h('span', { class: 'rv-pc-fill rv-pc-loaded', 'aria-hidden': 'true' })
  const hoverFill = h('span', { class: 'rv-pc-fill rv-pc-hoverfill', 'aria-hidden': 'true' })
  const played = h('span', { class: 'rv-pc-fill rv-pc-played', 'aria-hidden': 'true' })
  const knob = h('span', { class: 'rv-pc-rail', 'aria-hidden': 'true' }, h('span', { class: 'rv-pc-knob' }))
  const tipTime = h('span', { class: 'rv-pc-tip-time' }, '0:00')
  const tipTitle = h('span', { class: 'rv-pc-tip-title' }, '')
  // The chapter's line is there only when the recording has chapters, and then always (empty between them).
  const tip = h('span', { class: 'rv-pc-rail rv-pc-tiprail', 'aria-hidden': 'true' }, h('span', { class: 'rv-pc-tip', 'data-pc-tip': '' }, tipTime, o.chapters.length > 0 ? tipTitle : null))
  const seek = h('div', {
    class: `rv-pc-seek${segs.length ? ' has-marks' : ''}`, 'data-pc-seek': '', role: 'slider', tabindex: '0', 'aria-label': 'Seek',
    'aria-valuemin': '0', 'aria-valuemax': String(Math.round(o.durationMs / 1000)), 'aria-valuenow': '0', 'aria-valuetext': `0:00 of ${total}`,
  }, h('span', { class: 'rv-pc-track' }, loaded, hoverFill, played, marks), knob, tip)

  const mute = btn({ 'data-pc-mute': '', 'aria-label': 'Mute (M)', 'aria-pressed': 'false' },
    h('span', { class: 'rv-pc-when-sound' }, icon('volume', 18)), h('span', { class: 'rv-pc-when-muted' }, icon('muted', 18)))
  const volume = h('input', { class: 'rv-pc-volume', 'data-pc-volume': '', type: 'range', min: '0', max: '1', step: '0.05', value: String(lead.volume), 'aria-label': 'Volume' }) as HTMLInputElement

  const speed = h('select', { class: 'rv-pc-speed', 'data-pc-speed': '', 'aria-label': 'Playback speed' },
    ...SPEEDS.map((s) => h('option', { value: String(s), selected: s === 1 }, `${s}x`))) as HTMLSelectElement
  const showSpeed = o.speed !== false

  const pip = pipAvailable(o.video) ? btn({ 'data-pc-pip': '', 'aria-label': 'Picture in picture (P)' }, icon('pip', 18)) : null
  // Firefox lays its own "Pop out this video" toggle over every video, half way down its right edge, which is not where
  // this player keeps its controls. disablepictureinpicture="true" (Firefox reads only that value) takes it away; the
  // bar's button lifts the attribute for as long as the picture is popped out, since it also refuses the page's request.
  const quiet = (): void => o.video?.setAttribute('disablepictureinpicture', 'true')
  quiet()
  o.video?.addEventListener('leavepictureinpicture', quiet, { signal })
  const full = btn({ 'data-pc-full': '', 'aria-label': 'Full screen (F)' },
    h('span', { class: 'rv-pc-when-window' }, icon('fullscreen', 18)), h('span', { class: 'rv-pc-when-full' }, icon('unfullscreen', 18)))

  const live = o.live === true
  // The LIVE mark takes the scrubber's place (it grows to the same width), so the bar is the same size either way.
  const liveMark = h('button', { type: 'button', class: 'rv-pc-live', 'data-pc-live': '', 'aria-label': 'Live. Go to the live edge' }, h('span', { class: 'rv-pc-live-dot', 'aria-hidden': 'true' }), h('span', {}, 'LIVE'))
  const kids = live
    ? [play, liveMark, h('span', { class: 'rv-pc-group' }, mute, volume), ...o.extra, pip, full]
    : [play, clockEl, seek, h('span', { class: 'rv-pc-group' }, mute, volume), ...o.extra, showSpeed ? speed : null, pip, full]
  const bar = o.host ?? h('div', { class: 'rv-pc' })
  for (const [k, v] of Object.entries({ 'data-player-controls': '', role: 'group', 'aria-label': 'Player controls' })) bar.setAttribute(k, v)
  bar.classList.add('rv-pc')
  bar.append(...kids.filter((k): k is HTMLElement => k !== null))

  const bigPlay = h('button', { type: 'button', class: 'rv-pc-bigplay', 'data-pc-bigplay': '', 'aria-label': 'Play' }, icon('play', 30))
  const surface = h('div', { class: 'rv-pc-surface', 'data-pc-surface': '', 'aria-hidden': 'true' })

  // ---- actions ----
  const toggle = (): void => { if (lead.paused || lead.ended) void startPlay(lead); else lead.pause() }
  const placeAt = (ms: number): void => timeline.place(Math.max(0, Math.min(totalMs(), ms)))
  const by = (s: number): void => placeAt(timeline.ms + s * 1000)
  const setMuted = (m: boolean): void => { for (const el of timeline.elements) el.muted = m }
  const setVolume = (v: number): void => {
    const x = Math.max(0, Math.min(1, v))
    for (const el of timeline.elements) el.volume = x
    if (x > 0 && lead.muted) setMuted(false)
  }
  const setRate = (r: number): void => { lead.playbackRate = r; speed.value = String(r) }
  const fullscreen = (): void => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    else void frame.requestFullscreen?.().catch(() => undefined)
  }
  const pictureInPicture = (): void => {
    if (!pip || !o.video) return
    if (document.pictureInPictureElement) { void document.exitPictureInPicture().catch(() => undefined); return }
    o.video.removeAttribute('disablepictureinpicture')
    void o.video.requestPictureInPicture().catch(quiet)
  }
  const captions = (): void => {
    const button = bar.querySelector<HTMLElement>('[data-transcripts-cc]')
    if (button) button.click()
    else o.onCaptions?.()
  }

  play.addEventListener('click', toggle)
  bigPlay.addEventListener('click', toggle)
  surface.addEventListener('click', toggle)
  surface.addEventListener('dblclick', fullscreen)
  mute.addEventListener('click', () => setMuted(!lead.muted))
  volume.addEventListener('input', () => setVolume(Number(volume.value)))
  speed.addEventListener('change', () => setRate(Number(speed.value)))
  pip?.addEventListener('click', pictureInPicture)
  full.addEventListener('click', fullscreen)

  // ---- the scrubber ----
  let dragging = false
  let wasPlaying = false
  const fraction = (clientX: number): number => {
    const r = seek.getBoundingClientRect()
    return r.width > 0 ? Math.max(0, Math.min(1, (clientX - r.left) / r.width)) : 0
  }
  const hoverAt = (f: number): void => {
    const ms = f * totalMs()
    seek.style.setProperty('--pc-hover', String(f))
    tipTime.textContent = clockOf(ms / 1000)
    tipTitle.textContent = chapterAt(o.chapters, ms)?.title ?? ''
  }
  seek.addEventListener('pointermove', (e) => {
    const f = fraction(e.clientX)
    hoverAt(f)
    if (dragging) { placeAt(f * totalMs()); draw() }
  })
  seek.addEventListener('pointerenter', () => seek.classList.add('is-hover'))
  seek.addEventListener('pointerleave', () => { if (!dragging) seek.classList.remove('is-hover') })
  seek.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    seek.focus({ preventScroll: true })
    seek.setPointerCapture(e.pointerId)
    dragging = true
    wasPlaying = !lead.paused
    if (wasPlaying) lead.pause()
    seek.classList.add('is-dragging', 'is-hover')
    const f = fraction(e.clientX)
    hoverAt(f)
    placeAt(f * totalMs())
    draw()
  })
  const release = (e: PointerEvent): void => {
    if (!dragging) return
    dragging = false
    seek.classList.remove('is-dragging')
    if (!seek.matches(':hover')) seek.classList.remove('is-hover')
    if (seek.hasPointerCapture(e.pointerId)) seek.releasePointerCapture(e.pointerId)
    if (wasPlaying) void startPlay(lead)
  }
  seek.addEventListener('pointerup', release)
  seek.addEventListener('pointercancel', release)
  seek.addEventListener('keydown', (e) => {
    const step = ({ ArrowLeft: -KEY_STEP_S, ArrowDown: -KEY_STEP_S, ArrowRight: KEY_STEP_S, ArrowUp: KEY_STEP_S, PageDown: -30, PageUp: 30 } as Record<string, number>)[e.key]
    if (step !== undefined) by(step)
    else if (e.key === 'Home') placeAt(0)
    else if (e.key === 'End') placeAt(totalMs())
    else return
    e.preventDefault()
    e.stopPropagation()
    draw()
  })

  // ---- drawing: attributes and custom properties only ----
  const draw = (): void => {
    const all = totalMs()
    const ms = Math.max(0, Math.min(all, timeline.ms))
    const f = all > 0 ? ms / all : 0
    seek.style.setProperty('--pc-played', String(f))
    const text = clockOf(ms / 1000)
    if (now.textContent !== text) {
      now.textContent = text
      seek.setAttribute('aria-valuenow', String(Math.round(ms / 1000)))
      const at = chapterAt(o.chapters, ms)
      seek.setAttribute('aria-valuetext', `${text} of ${total}${at ? `, ${at.title}` : ''}`)
    }
  }
  const drawLoaded = (): void => {
    const all = totalMs()
    const b = lead.buffered
    const end = b.length > 0 ? b.end(b.length - 1) * 1000 : 0
    seek.style.setProperty('--pc-loaded', String(all > 0 ? Math.min(1, end / all) : 0))
  }
  const drawState = (): void => {
    const playing = !lead.paused && !lead.ended
    frame.toggleAttribute('data-playing', playing)
    play.setAttribute('aria-label', playing ? 'Pause (K)' : 'Play (K)')
    bigPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play')
  }
  const drawVolume = (): void => {
    const muted = lead.muted || lead.volume === 0
    frame.toggleAttribute('data-muted', muted)
    mute.setAttribute('aria-pressed', String(muted))
    mute.setAttribute('aria-label', muted ? 'Unmute (M)' : 'Mute (M)')
    const v = muted ? '0' : String(lead.volume)
    if (volume.value !== v) volume.value = v
    volume.style.setProperty('--vol', `${Number(v) * 100}%`)
  }
  // While playing, the scrubber follows every frame (timeupdate alone moves it four times a second).
  let raf = 0
  const loop = (): void => { draw(); raf = lead.paused ? 0 : requestAnimationFrame(loop) }
  const on = (type: string, fn: (e: Event) => void): void => lead.addEventListener(type, fn, { signal })
  on('play', () => { drawState(); if (!raf) raf = requestAnimationFrame(loop) })
  on('pause', () => { drawState(); draw() })
  on('playrefused', (e) => { drawState(); frame.setAttribute('data-play-error', String((e as CustomEvent<string>).detail)) })
  on('playing', () => { if (!lead.paused) frame.removeAttribute('data-play-error') })
  on('ended', () => { drawState(); draw() })
  on('timeupdate', draw)
  on('seeked', draw)
  on('progress', drawLoaded)
  on('loadedmetadata', () => { drawLoaded(); draw() })
  on('volumechange', drawVolume)
  on('ratechange', () => { speed.value = String(lead.playbackRate) })
  document.addEventListener('fullscreenchange', () => frame.toggleAttribute('data-full', document.fullscreenElement === frame), { signal })
  signal.addEventListener('abort', () => { if (raf) cancelAnimationFrame(raf) })

  // ---- keys, while this player is the view ----
  document.addEventListener('keydown', (e) => {
    if (!frame.isConnected || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return
    const t = e.target as HTMLElement | null
    if (t?.closest('input, select, textarea, [contenteditable=""], [contenteditable="true"]') || document.querySelector('dialog[open]')) return
    // A focused button takes Space and Enter itself.
    if ((e.key === ' ' || e.key === 'Enter') && t?.closest('button, a, summary, [role="button"], [role="tab"]')) return
    const act = keyAction(e.key)
    if (!act) return
    // Arrows scroll the page and lists unless the player has the focus (or nothing does).
    const arrows = act === 'back' || act === 'forward' || act === 'louder' || act === 'quieter'
    if (arrows && e.key.startsWith('Arrow') && t && t !== document.body && !frame.contains(t)) return
    const run: Record<string, () => void> = {
      toggle, fullscreen, mute: () => setMuted(!lead.muted), captions, pip: pictureInPicture, theatre: () => o.onTheatre?.(),
      louder: () => setVolume(lead.volume + 0.1), quieter: () => setVolume(lead.volume - 0.1),
      ...(live ? {} : {
        back: () => by(-STEP_S), forward: () => by(STEP_S), 'step-back': () => by(-FINE_S), 'step-forward': () => by(FINE_S),
        slower: () => setRate(nextSpeed(lead.playbackRate, -1)), faster: () => setRate(nextSpeed(lead.playbackRate, 1)),
      }),
    }
    const fn = run[act]
    if (!fn) return
    e.preventDefault()
    fn()
    draw()
  }, { signal })

  drawState()
  drawVolume()
  draw()
  return { bar, surface, bigPlay }
}

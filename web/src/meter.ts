/**
 * The input level meter, in dBFS: a large one for the studio and a compact one for the record bar. Both are built at
 * their final size and changed only through transforms, attributes and text, so they never move the layout. The scale
 * runs from -60 to 0 dBFS with the too-quiet zone, the green target band (-18 to -12) and the red zone marked; a hold
 * mark shows the highest peak of the last 1.5 s with its number, and the clip light stays red until it is clicked.
 * The numbers come from levels.ts; what feeds them is studio-sound.ts. `peak` and `toBar` are the older bar's maths,
 * still used by the Effects panel's preview.
 */
import { h } from './dom.js'
import { icon } from './view-kit.js'
import { BAND_HIGH_DB, BAND_LOW_DB, dbText, dbToFraction, FLOOR_DB, HINT_TEXT, QUIET_DB, RED_DB, zoneOf, type Hint } from './levels.js'

/** Peak level of a block of time-domain samples, 0 to 1. */
export function peak(samples: Float32Array): number {
  let top = 0
  for (const s of samples) top = Math.max(top, Math.abs(s))
  return Math.min(1, top)
}

/** Peak to a bar fraction on a -60..0 dB scale, so speech fills most of it. */
export function toBar(level: number): number {
  if (level <= 0) return 0
  const db = 20 * Math.log10(level)
  return Math.max(0, Math.min(1, (db + 60) / 60))
}

export interface MeterReading {
  db: number
  holdDb: number
  clips: number
  /** The clip light is lit (a clip happened since it was last clicked). */
  lit: boolean
  hint: Hint
}

export interface DbMeter {
  el: HTMLElement
  show(reading: MeterReading): void
  /** Waiting for a microphone: the bar empties and says so. */
  idle(text: string): void
  /** Hold a line in the hint's place (the take's clip report) until undefined clears it; the meter keeps moving. */
  pin(text: string | undefined): void
  onClipClick(listener: () => void): void
}

const TICKS = [-48, -36, -24, -18, -12, -6, -3, 0]

/** The zone edges as custom properties, so the track's painted zones and the numbers agree. */
function zoneVars(el: HTMLElement): void {
  el.style.setProperty('--lv-quiet', String(dbToFraction(QUIET_DB)))
  el.style.setProperty('--lv-band-lo', String(dbToFraction(BAND_LOW_DB)))
  el.style.setProperty('--lv-band-hi', String(dbToFraction(BAND_HIGH_DB)))
  el.style.setProperty('--lv-red', String(dbToFraction(RED_DB)))
}

export function dbMeter(size: 'large' | 'compact', label: string): DbMeter {
  const fill = h('span', { class: 'rv-lv-fill' })
  const hold = h('span', { class: 'rv-lv-hold', 'aria-hidden': 'true' }, h('span', { class: 'rv-lv-hold-mark' }))
  const bar = h('span', {
    class: 'rv-lv-bar', role: 'meter', 'aria-label': label, 'aria-valuemin': String(FLOOR_DB), 'aria-valuemax': '0', 'aria-valuenow': String(FLOOR_DB), 'data-levels-bar': '',
  }, h('span', { class: 'rv-lv-zones', 'aria-hidden': 'true' }), fill, hold)
  const read = h('span', { class: 'rv-lv-read', 'data-levels-peak': '' }, '-inf')
  const count = h('span', { class: 'rv-lv-count', 'data-levels-clips': '' }, '0')
  const clip = h('button', { type: 'button', class: 'rv-lv-clip', 'aria-pressed': 'false', title: 'Clip light: click to clear', 'data-levels-clip': '' },
    h('span', { class: 'rv-lv-led', 'aria-hidden': 'true' }), count, size === 'large' ? h('span', { class: 'rv-lv-unit' }, 'clips') : null) as HTMLButtonElement
  const hint = h('p', { class: 'rv-lv-hint', 'aria-live': 'polite', 'data-levels-hint': '' }, 'Get ready to see your microphone level.')
  let el: HTMLElement
  if (size === 'large') {
    const scale = h('span', { class: 'rv-lv-scale', 'aria-hidden': 'true' }, ...TICKS.map((db) => {
      const tick = h('span', { class: 'rv-lv-tick', 'data-db': String(db) }, String(db))
      tick.style.setProperty('--at', String(dbToFraction(db)))
      return tick
    }))
    el = h('div', { class: 'rv-lv is-large', 'data-levels': 'large', 'data-zone': 'silent', 'data-lit': 'false', 'data-hint': 'idle' },
      h('div', { class: 'rv-lv-head' },
        h('span', { class: 'rv-lv-title' }, icon('mic', 14), 'Input level'),
        h('span', { class: 'rv-lv-readout' }, read, h('span', { class: 'rv-lv-unit' }, 'dBFS peak')),
        clip),
      bar, scale, hint)
  } else {
    el = h('span', { class: 'rv-lv is-compact', 'data-levels': 'compact', 'data-zone': 'silent', 'data-lit': 'false', 'data-hint': 'idle' }, icon('mic', 12), bar, read, clip)
  }
  zoneVars(el)
  let shown = { fill: '', hold: '', read: '', zone: '', clips: -1, lit: '', hint: '' }
  let pinned: string | undefined
  const show = (r: MeterReading): void => {
    const f = dbToFraction(r.db).toFixed(3)
    if (f !== shown.fill) fill.style.transform = `scaleX(${f})`
    const hf = dbToFraction(r.holdDb).toFixed(3)
    if (hf !== shown.hold) hold.style.transform = `translateX(${(Number(hf) * 100 - 100).toFixed(1)}%)`
    const text = dbText(r.holdDb)
    if (text !== shown.read) {
      read.textContent = text
      bar.setAttribute('aria-valuenow', Number.isFinite(r.holdDb) ? String(Math.max(FLOOR_DB, Math.round(r.holdDb))) : String(FLOOR_DB))
      bar.setAttribute('aria-valuetext', `${text} dBFS`)
    }
    const zone = zoneOf(r.db)
    if (zone !== shown.zone) el.dataset['zone'] = zone
    if (r.clips !== shown.clips) count.textContent = String(r.clips)
    const lit = String(r.lit)
    if (lit !== shown.lit) { el.dataset['lit'] = lit; clip.setAttribute('aria-pressed', lit) }
    if (r.hint !== shown.hint && pinned === undefined) { el.dataset['hint'] = r.hint; hint.textContent = HINT_TEXT[r.hint] }
    shown = { fill: f, hold: hf, read: text, zone, clips: r.clips, lit, hint: r.hint }
  }
  return {
    el,
    show,
    idle(text) {
      show({ db: -Infinity, holdDb: -Infinity, clips: 0, lit: false, hint: 'none' })
      el.dataset['hint'] = 'idle'
      hint.textContent = text
      shown = { ...shown, hint: 'idle' }
    },
    pin(text) {
      pinned = text
      if (text === undefined) { shown = { ...shown, hint: '' }; return }
      el.dataset['hint'] = 'report'
      hint.textContent = text
    },
    onClipClick(listener) { clip.addEventListener('click', listener) },
  }
}

/**
 * A microphone level meter: one AnalyserNode read once per frame, drawn as a
 * fixed-size bar scaled with a transform, so it never moves the layout.
 */
import { h } from './dom.js'

export interface Meter {
  el: HTMLElement
  stop(): void
}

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

export function levelMeter(stream: MediaStream | undefined, label: string): Meter {
  const fill = h('span', { class: 'rv-meter-fill' })
  const el = h('div', { class: 'rv-meter', 'data-meter': '', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '1' },
    h('span', { class: 'rv-meter-track' }, fill))
  if (!stream || stream.getAudioTracks().length === 0) return { el, stop: () => undefined }
  let ctx: AudioContext | undefined
  let frame = 0
  try {
    ctx = new AudioContext()
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    ctx.createMediaStreamSource(stream).connect(analyser)
    const buf = new Float32Array(analyser.fftSize)
    let shown = 0
    const draw = (): void => {
      analyser.getFloatTimeDomainData(buf)
      // Rise at once, fall gently: easier to read than the raw peak.
      shown = Math.max(toBar(peak(buf)), shown * 0.9)
      fill.style.transform = `scaleX(${shown.toFixed(3)})`
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
  } catch {
    // No audio graph in this browser: the meter stays empty.
  }
  return {
    el,
    stop: () => {
      cancelAnimationFrame(frame)
      void ctx?.close().catch(() => undefined)
      ctx = undefined
    },
  }
}

/** Lip sync from the audio itself (web/src/avatar-visemes.ts): vowel-like signals, silence, noise, the codec and the live estimator. */
import { describe, expect, it } from 'vitest'
import {
  analyseBlock, classify, decode, decodeFrame, encode, encodeFrame, estimateVisemes, fromLevels, LiveVisemes, VISEMES, type Viseme,
} from '../web/src/avatar-visemes.js'

const RATE = 16000

/** A vowel-like signal: harmonics of f0 shaped by two formants (Gaussian humps), at an amplitude. */
function vowel(f1: number, f2: number, ms: number, amp = 0.4, f0 = 120, rate = RATE): Float32Array {
  const n = Math.round((ms / 1000) * rate)
  const out = new Float32Array(n)
  const gain = (f: number): number => Math.exp(-(((f - f1) / 130) ** 2)) + 0.7 * Math.exp(-(((f - f2) / 220) ** 2)) + 0.02
  let peak = 0
  for (let k = 1; k * f0 < 5000; k++) {
    const a = gain(k * f0)
    for (let i = 0; i < n; i++) out[i]! += a * Math.sin((2 * Math.PI * k * f0 * i) / rate)
  }
  for (const v of out) peak = Math.max(peak, Math.abs(v))
  for (let i = 0; i < n; i++) out[i] = (out[i]! / peak) * amp
  return out
}

function noise(ms: number, amp: number, highpass = false, rate = RATE): Float32Array {
  const n = Math.round((ms / 1000) * rate)
  const out = new Float32Array(n)
  let seed = 12345
  let prev = 0
  for (let i = 0; i < n; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const v = (seed / 0xffffffff) * 2 - 1
    out[i] = highpass ? (v - prev) * 0.5 * amp : v * amp
    prev = v
  }
  return out
}

const silence = (ms: number): Float32Array => new Float32Array(Math.round((ms / 1000) * RATE))

function join(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

/** The viseme most frames of the middle of a stretch have. */
function dominant(frames: ReturnType<typeof estimateVisemes>, fromMs: number, toMs: number): Viseme {
  const counts = new Map<Viseme, number>()
  for (const f of frames.slice(fromMs / 10, toMs / 10)) counts.set(f.viseme, (counts.get(f.viseme) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0]
}

describe('viseme estimation', () => {
  it('keeps the mouth closed in silence, however long', () => {
    const frames = estimateVisemes(silence(1500), RATE)
    expect(frames.length).toBe(150)
    expect(frames.every((f) => f.viseme === 'rest' && f.level === 0)).toBe(true)
  })

  it('keeps the mouth closed in a very faint hiss', () => {
    const frames = estimateVisemes(noise(800, 0.0004), RATE)
    expect(frames.every((f) => f.viseme === 'rest')).toBe(true)
  })

  it('opens on voiced energy, wide for an open vowel', () => {
    const frames = estimateVisemes(join(silence(300), vowel(800, 1250, 600), silence(300)), RATE)
    expect(dominant(frames, 0, 250)).toBe('rest')
    expect(dominant(frames, 400, 800)).toBe('ah')
    expect(Math.max(...frames.slice(40, 90).map((f) => f.level))).toBe(3)
    expect(dominant(frames, 1000, 1200)).toBe('rest')
  })

  it('tells the vowels apart: ah, eh, ee and oo', () => {
    const cases: [string, number, number, Viseme][] = [['a', 800, 1250, 'ah'], ['e', 520, 1850, 'eh'], ['i', 300, 2400, 'ee'], ['u', 320, 800, 'oo']]
    for (const [name, f1, f2, want] of cases) {
      const frames = estimateVisemes(join(silence(100), vowel(f1, f2, 500), silence(100)), RATE)
      expect(dominant(frames, 200, 500), `vowel ${name}`).toBe(want)
    }
  })

  it('shows a fricative as teeth', () => {
    const frames = estimateVisemes(join(silence(100), noise(400, 0.3, true), silence(100)), RATE)
    expect(dominant(frames, 200, 400)).toBe('ss')
  })

  it('opens wider for loud voice than for soft voice', () => {
    const soft = estimateVisemes(join(vowel(800, 1250, 300, 0.05), vowel(800, 1250, 300, 0.5)), RATE)
    expect(soft[15]!.level).toBeLessThan(soft[45]!.level)
  })

  it('closes the lips on a dip of energy inside speech', () => {
    const frames = estimateVisemes(join(vowel(800, 1250, 300), vowel(800, 1250, 40, 0.04), vowel(800, 1250, 300)), RATE)
    expect(frames.slice(28, 36).some((f) => f.viseme === 'mbp')).toBe(true)
  })

  it('does not flicker on one odd frame', () => {
    const noisy = join(vowel(800, 1250, 400), noise(10, 0.02), vowel(800, 1250, 400))
    const frames = estimateVisemes(noisy, RATE)
    expect(frames.slice(30, 50).every((f) => f.viseme === 'ah' || f.viseme === 'mbp')).toBe(true)
  })

  it('analyses audio at any sample rate', () => {
    const frames = estimateVisemes(vowel(800, 1250, 500, 0.4, 120, 48000), 48000)
    expect(dominant(frames, 100, 400)).toBe('ah')
  })

  it('stops at the frame cap', () => {
    expect(estimateVisemes(silence(2000), RATE, { maxFrames: 50 }).length).toBe(50)
  })
})

describe('features and the codec', () => {
  it('measures energy, zero crossings and the formant bands', () => {
    const f = analyseBlock(vowel(300, 2400, 25), RATE)
    expect(f.rms).toBeGreaterThan(0.08)
    expect(f.f2).toBeGreaterThan(2050)
    expect(f.f1).toBeLessThan(600)
    expect(classify(f)).toBe('ee')
    expect(analyseBlock(new Float32Array(4), RATE).rms).toBe(0)
  })

  it('round-trips every viseme and level through one character', () => {
    for (const viseme of VISEMES) {
      for (let level = 0; level <= 3; level++) {
        const f = { viseme, level }
        expect(decodeFrame(encodeFrame(f).charCodeAt(0))).toEqual(f)
      }
    }
    const frames = [{ viseme: 'ah' as const, level: 3 }, { viseme: 'rest' as const, level: 0 }]
    expect(decode(encode(frames))).toEqual(frames)
    expect(encode(frames)).toMatch(/^[0-9:;<=>?@A-Z]+$/)
    expect(decodeFrame(0).viseme).toBe('rest')
  })

  it('turns the old loudness levels into open visemes at 10 ms', () => {
    const text = fromLevels('0123', 25)
    expect(text.length).toBe(Math.floor((4 / 25) * 100))
    expect(decodeFrame(text.charCodeAt(0)).viseme).toBe('rest')
    expect(decodeFrame(text.charCodeAt(text.length - 1))).toEqual({ viseme: 'ah', level: 3 })
  })
})

describe('the live estimator', () => {
  it('answers a viseme for each block of a microphone', () => {
    const live = new LiveVisemes(RATE)
    const block = (v: Float32Array, at: number): Float32Array => v.subarray(at * 400, at * 400 + 400)
    const speech = vowel(800, 1250, 800)
    expect(live.push(silence(25)).viseme).toBe('rest')
    let last = live.push(block(speech, 0))
    for (let i = 1; i < 10; i++) last = live.push(block(speech, i))
    expect(last.viseme).toBe('ah')
    expect(last.level).toBeGreaterThan(0)
    for (let i = 0; i < 4; i++) last = live.push(silence(25))
    expect(last.viseme).toBe('rest')
  })
})

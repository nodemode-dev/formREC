/** Synthetic speech for the avatar tests: vowel-like signals, silence, and WAV files of them. */
import { wavFromPcm } from '../src/features/ai/avatar.js'

/** Harmonics of f0 shaped by two formants, peak-normalised to amp. */
export function vowel(f1: number, f2: number, ms: number, rate: number, amp = 0.5, f0 = 120): Float32Array {
  const n = Math.round((ms / 1000) * rate)
  const out = new Float32Array(n)
  const gain = (f: number): number => Math.exp(-(((f - f1) / 130) ** 2)) + 0.7 * Math.exp(-(((f - f2) / 220) ** 2)) + 0.02
  for (let k = 1; k * f0 < Math.min(5000, rate / 2 - 200); k++) {
    const a = gain(k * f0)
    for (let i = 0; i < n; i++) out[i]! += a * Math.sin((2 * Math.PI * k * f0 * i) / rate)
  }
  let peak = 0
  for (const v of out) peak = Math.max(peak, Math.abs(v))
  for (let i = 0; i < n; i++) out[i] = (out[i]! / peak) * amp
  return out
}

export const quiet = (ms: number, rate: number): Float32Array => new Float32Array(Math.round((ms / 1000) * rate))

export function join(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

export function pcm16(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), i * 2)
  return out
}

export const wavOf = (samples: Float32Array, rate: number): Buffer => wavFromPcm(pcm16(samples), rate, 1, 16)

/** Half a second of quiet, a second of "ah", a second of "oo", half a second of quiet: what a short voice-over looks like. */
export function speech(rate: number): Float32Array {
  return join(quiet(500, rate), vowel(800, 1250, 1000, rate), vowel(320, 800, 1000, rate), quiet(500, rate))
}

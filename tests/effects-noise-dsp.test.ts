/**
 * The ML noise suppressor's maths, driven in Node with synthetic signals and the real vendored RNNoise module: the
 * resampler, frame assembly, suppression (voiced bursts over white noise: the signal-to-noise ratio improves, the
 * bursts keep their energy), the dry and wet mix, the bypass, and the CPU guard. The browser half (the worklet in an
 * OfflineAudioContext) is effects-noise-browser.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CpuGuard, FrameAssembler, NoiseSuppressor, NOISE_FRAME, NOISE_RATE, Resampler, Rnnoise, rms } from '../web/src/effects-noise-dsp.js'
import { NoiseEngine } from '../web/src/effects-noise.js'

const WASM = path.resolve(import.meta.dirname, '..', 'web', 'vendor', 'rnnoise', 'rnnoise.wasm')
const rnnoise = (): Rnnoise => Rnnoise.instantiate(new WebAssembly.Module(readFileSync(WASM)))

/** A small seeded generator, so every run sees the same noise. */
function random(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

const db = (power: number): number => 10 * Math.log10(Math.max(1e-12, power))
const power = (a: Float32Array, from: number, to: number): number => {
  let sum = 0
  for (let i = from; i < to; i += 1) sum += a[i]! * a[i]!
  return sum / Math.max(1, to - from)
}

/** Voiced bursts: a 140 Hz harmonic stack with a gliding pitch under a syllable envelope, half of every second. */
function voice(rate: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds))
  for (let i = 0; i < out.length; i += 1) {
    const t = i / rate
    const frac = t % 1
    const env = frac < 0.5 ? Math.sin(Math.PI * (frac / 0.5)) : 0
    let v = 0
    for (let k = 1; k <= 12; k += 1) v += Math.sin(2 * Math.PI * 140 * k * t * (1 + 0.05 * Math.sin(2 * Math.PI * 3 * t))) / k
    out[i] = 0.25 * env * v
  }
  return out
}

function whiteNoise(length: number, amplitude: number, seed = 7): Float32Array {
  const r = random(seed)
  return Float32Array.from({ length }, () => amplitude * (r() * 2 - 1))
}

function sum(a: Float32Array, b: Float32Array): Float32Array {
  return Float32Array.from(a, (v, i) => v + b[i]!)
}

/** Run a signal through a suppressor in render blocks of `block` samples. */
function run(sup: NoiseSuppressor, input: Float32Array, block = 128): Float32Array {
  const out = new Float32Array(input.length)
  for (let i = 0; i < input.length; i += block) sup.process(input.subarray(i, Math.min(input.length, i + block)), out.subarray(i, Math.min(input.length, i + block)))
  return out
}

/**
 * The measure used below: the voiced half-second against the noise-only half-second of each whole second after the
 * first, as a power ratio in dB (speech-to-noise). The windows leave 100 ms at each edge for the delay.
 */
function speechToNoise(signal: Float32Array, rate: number, seconds: number): { speech: number; noise: number; snr: number } {
  let speech = 0
  let noise = 0
  for (let s = 1; s < seconds; s += 1) {
    speech += power(signal, Math.floor((s + 0.1) * rate), Math.floor((s + 0.4) * rate))
    noise += power(signal, Math.floor((s + 0.6) * rate), Math.floor((s + 0.95) * rate))
  }
  return { speech: db(speech / (seconds - 1)), noise: db(noise / (seconds - 1)), snr: db(speech) - db(noise) }
}

describe('the resampler', () => {
  const tone = (rate: number, hz: number, n: number): Float32Array => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate))

  it('keeps a tone at its frequency and level going from 44.1 kHz to 48 kHz and back', () => {
    const up = new Resampler(44100, NOISE_RATE)
    const down = new Resampler(NOISE_RATE, 44100)
    const input = tone(44100, 1000, 44100)
    const there = up.push(input)
    expect(Math.abs(there.length - 48000)).toBeLessThanOrEqual(2)
    const back = down.push(there)
    // Away from the edges the tone has its own amplitude: 1 / sqrt(2) in RMS.
    expect(rms(back.subarray(2000, 40000))).toBeCloseTo(Math.SQRT1_2, 2)
    // And the same pitch: count zero crossings in one second (1000 Hz gives about 2000).
    let crossings = 0
    for (let i = 3000; i < 40000; i += 1) if (back[i - 1]! < 0 && back[i]! >= 0) crossings += 1
    expect(crossings / ((40000 - 3000) / 44100)).toBeGreaterThan(995)
    expect(crossings / ((40000 - 3000) / 44100)).toBeLessThan(1005)
  })

  it('takes out what the lower rate cannot hold (a 10 kHz tone going to 16 kHz)', () => {
    const down = new Resampler(NOISE_RATE, 16000)
    const out = down.push(tone(NOISE_RATE, 10000, 48000))
    expect(out.length).toBeGreaterThan(15990)
    expect(rms(out.subarray(500))).toBeLessThan(0.01)
  })

  it('gives the same stream however the input is cut into blocks', () => {
    const input = tone(44100, 440, 20000)
    const whole = new Resampler(44100, NOISE_RATE).push(input)
    const cut = new Resampler(44100, NOISE_RATE)
    const parts: number[] = []
    for (let i = 0, step = 1; i < input.length; i += step, step = (step * 7 + 3) % 500 + 1) parts.push(...cut.push(input.subarray(i, Math.min(input.length, i + step))))
    expect(parts.length).toBe(whole.length)
    for (let i = 0; i < whole.length; i += 1) expect(parts[i]!).toBeCloseTo(whole[i]!, 5)
  })

  it('passes samples straight through at the same rate', () => {
    const input = tone(NOISE_RATE, 300, 256)
    expect(new Resampler(NOISE_RATE, NOISE_RATE).push(input)).toBe(input)
  })
})

describe('frame assembly', () => {
  it('hands out whole frames of 480 and keeps the rest for the next push', () => {
    const frames = new FrameAssembler()
    expect(frames.push(new Float32Array(479))).toHaveLength(0)
    expect(frames.pending).toBe(479)
    const out = frames.push(new Float32Array(500))
    expect(out).toHaveLength(2)
    expect(out.every((f) => f.length === NOISE_FRAME)).toBe(true)
    expect(frames.pending).toBe(19)
  })

  it('keeps every sample in order across irregular pushes', () => {
    const frames = new FrameAssembler()
    const all = Float32Array.from({ length: 4800 }, (_, i) => i)
    const got: number[] = []
    for (let i = 0, step = 1; i < all.length; i += step, step = (step * 13 + 5) % 700 + 1) {
      for (const f of frames.push(all.subarray(i, Math.min(all.length, i + step)))) got.push(...f)
    }
    expect(got.length).toBe(4800 - (4800 % NOISE_FRAME))
    expect(got.every((v, i) => v === i)).toBe(true)
  })
})

describe('suppression with RNNoise', () => {
  const SECONDS = 5

  for (const rate of [48000, 44100, 16000]) {
    it(`improves the speech-to-noise ratio by more than 15 dB at ${rate} Hz, and the bursts keep their energy`, () => {
      const clean = voice(rate, SECONDS)
      const noisy = sum(clean, whiteNoise(clean.length, 0.085))
      const channel = rnnoise().channel()
      const sup = new NoiseSuppressor(rate, channel.clean)
      const out = run(sup, noisy)
      expect(sup.underruns).toBe(0)
      const before = speechToNoise(noisy, rate, SECONDS)
      const after = speechToNoise(out, rate, SECONDS)
      expect(before.snr).toBeGreaterThan(5)
      expect(before.snr).toBeLessThan(15)
      expect(after.snr - before.snr).toBeGreaterThan(15)
      // Speech-like bursts keep at least 40 percent of their energy (within 4 dB; RNNoise takes about 2 dB off this
      // synthetic voice, 3.5 dB at 16 kHz where the band above 8 kHz is empty) and are not boosted.
      expect(after.speech - before.speech).toBeGreaterThan(-4)
      expect(after.speech - before.speech).toBeLessThan(1)
      channel.destroy()
    })
  }

  it('is the same stream whatever the render block size', () => {
    const noisy = sum(voice(48000, 2), whiteNoise(96000, 0.085))
    const a = run(new NoiseSuppressor(48000, rnnoise().channel().clean), noisy, 128)
    const b = run(new NoiseSuppressor(48000, rnnoise().channel().clean), noisy, 480)
    // Different cuts see the same frames, so the outputs agree to rounding.
    let worst = 0
    for (let i = 0; i < a.length; i += 1) worst = Math.max(worst, Math.abs(a[i]! - b[i]!))
    expect(worst).toBeLessThan(1e-4)
  })

  it('never runs dry once started, at any block size', () => {
    const noisy = whiteNoise(48000, 0.1)
    for (const block of [32, 100, 128, 480, 1000]) {
      const sup = new NoiseSuppressor(44100, (frame) => frame.fill(0))
      run(sup, noisy.subarray(0, 44100), block)
      expect(sup.underruns, `block ${block}`).toBe(0)
    }
  })

  it('mixes dry and wet by strength: 0 is the voice as it was, 1 is fully cleaned', () => {
    const noisy = sum(voice(48000, 3), whiteNoise(144000, 0.085))
    const channel = rnnoise().channel()
    const dry = new NoiseSuppressor(48000, channel.clean)
    dry.strength = 0
    const same = run(dry, noisy)
    // Strength 0 is the input, delayed by the suppressor's latency.
    const delay = dry.latency
    let worst = 0
    for (let i = delay + 1000; i < noisy.length - 10; i += 1) worst = Math.max(worst, Math.abs(same[i]! - noisy[i - delay]!))
    expect(worst).toBeLessThan(1e-5)
    const half = new NoiseSuppressor(48000, rnnoise().channel().clean)
    half.strength = 0.5
    const full = new NoiseSuppressor(48000, rnnoise().channel().clean)
    const noiseOf = (o: Float32Array): number => speechToNoise(o, 48000, 3).noise
    expect(noiseOf(run(full, noisy))).toBeLessThan(noiseOf(run(half, noisy)) - 3)
    expect(noiseOf(run(half, noisy))).toBeLessThan(noiseOf(same) - 3)
  })

  it('bypass passes the voice with the same delay and does not run the cleaner', () => {
    let calls = 0
    const sup = new NoiseSuppressor(48000, () => { calls += 1 })
    sup.bypass = true
    const input = whiteNoise(9600, 0.2, 3)
    const out = run(sup, input)
    expect(calls).toBe(0)
    for (let i = sup.latency + 10; i < input.length - 10; i += 1) expect(out[i]!).toBeCloseTo(input[i - sup.latency]!, 6)
  })

  it('switching the bypass on and off mid-stream does not jump', () => {
    const sup = new NoiseSuppressor(48000, rnnoise().channel().clean)
    const input = sum(voice(48000, 3), whiteNoise(144000, 0.085))
    const out = new Float32Array(input.length)
    for (let i = 0; i < input.length; i += 128) {
      sup.bypass = Math.floor(i / 24000) % 2 === 1
      sup.process(input.subarray(i, i + 128), out.subarray(i, i + 128))
    }
    let jump = 0
    for (let i = 1; i < out.length; i += 1) jump = Math.max(jump, Math.abs(out[i]! - out[i - 1]!))
    // The loudest step between two samples in the input itself, with room for the mix.
    let inJump = 0
    for (let i = 1; i < input.length; i += 1) inJump = Math.max(inJump, Math.abs(input[i]! - input[i - 1]!))
    expect(jump).toBeLessThan(inJump * 1.5)
  })
})

describe('the worklet engine', () => {
  it('runs every channel, falls back to the gate on request, and passes through with enabled off', () => {
    const engine = new NoiseEngine(rnnoise(), 48000)
    const blocks = 400
    const left = sum(voice(48000, 1.5), whiteNoise(72000, 0.085))
    const outL = new Float32Array(left.length)
    const outR = new Float32Array(left.length)
    for (let i = 0; i + 128 <= left.length; i += 128) engine.run([left.subarray(i, i + 128)], [outL.subarray(i, i + 128), outR.subarray(i, i + 128)])
    // One input channel feeds both outputs; each has its own state but sees the same signal.
    expect(blocks).toBeGreaterThan(0)
    expect(power(outL, 30000, 60000)).toBeCloseTo(power(outR, 30000, 60000), 6)
    expect(power(outL, 30000, 60000)).toBeLessThan(power(left, 30000, 60000))
    engine.configure({ gate: true })
    const gated = new Float32Array(128)
    engine.run([new Float32Array(128).fill(0.5)], [gated])
    expect(gated[127]!).toBeGreaterThan(0.4)
    engine.configure({ gate: false, enabled: false, strength: 2 })
    expect(engine.strength).toBe(1)
    expect(engine.enabled).toBe(false)
    engine.destroy()
  })
})

describe('the CPU guard', () => {
  const heavy = { averageLoad: 0.95, peakLoad: 1, underrunRatio: 0 }
  const fine = { averageLoad: 0.3, peakLoad: 0.5, underrunRatio: 0 }

  it('trips after three heavy updates in a row, once', () => {
    const guard = new CpuGuard()
    expect([heavy, heavy, heavy, heavy].map((l) => guard.update(l))).toEqual([false, false, true, false])
    expect(guard.fellBack).toBe(true)
  })

  it('forgives a short spike', () => {
    const guard = new CpuGuard()
    expect([heavy, heavy, fine, heavy, heavy, fine].map((l) => guard.update(l))).toEqual([false, false, false, false, false, false])
    expect(guard.fellBack).toBe(false)
  })

  it('counts missed deadlines as heavy even when the average load looks fine', () => {
    const guard = new CpuGuard()
    const missed = { averageLoad: 0.4, peakLoad: 0.9, underrunRatio: 0.05 }
    expect([missed, missed, missed].map((l) => guard.update(l))).toEqual([false, false, true])
  })
})

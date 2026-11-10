/**
 * The maths of the ML noise suppressor, with no browser API in it so tests drive it in Node and the AudioWorklet
 * (effects-noise.ts) and the main thread share it: a streaming windowed-sinc resampler (RNNoise wants 48 kHz), a frame
 * assembler (RNNoise wants exactly 480 samples), the loader for the vendored RNNoise WebAssembly module
 * (web/vendor/rnnoise/rnnoise.wasm, BSD-3-Clause; the exports are the emscripten build's minified names), the
 * dry and wet mix, and the CPU guard that decides when to fall back to the gate.
 */
export const NOISE_RATE = 48000
export const NOISE_FRAME = 480

/** Half the width of the resampler's kernel, in input samples, and how many fractional positions it tabulates. */
const HALF = 8
const PHASES = 256

function sinc(x: number): number {
  return x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
}

/** One table per (from, to) pair: PHASES rows of 2 * half taps, each row summing to one (unity gain at DC). */
function kernel(cutoff: number, half: number): Float32Array {
  const taps = new Float32Array((PHASES + 1) * 2 * half)
  for (let p = 0; p <= PHASES; p += 1) {
    const frac = p / PHASES
    let sum = 0
    for (let k = 0; k < 2 * half; k += 1) {
      const x = k - half + 1 - frac
      const window = 0.5 + 0.5 * Math.cos((Math.PI * x) / half)
      const v = cutoff * sinc(cutoff * x) * window
      taps[p * 2 * half + k] = v
      sum += v
    }
    for (let k = 0; k < 2 * half; k += 1) taps[p * 2 * half + k]! /= sum
  }
  return taps
}

/**
 * A streaming resampler between two rates: windowed sinc with the cutoff at the lower rate's Nyquist, the table
 * interpolated between neighbouring fractional positions. Going down, the kernel is wider in proportion (the same
 * number of lobes of the lower rate), so what the lower rate cannot hold is taken out. Output is the input delayed by
 * `half` input samples.
 */
export class Resampler {
  private readonly step: number
  private readonly taps: Float32Array
  private readonly half: number
  private buffer: Float32Array
  private pos: number

  constructor(readonly from: number, readonly to: number) {
    this.step = from / to
    this.half = Math.ceil(HALF * Math.max(1, from / to))
    this.taps = kernel(Math.min(1, to / from) * 0.97, this.half)
    this.buffer = new Float32Array(2 * this.half)
    this.pos = this.half
  }

  push(input: Float32Array): Float32Array {
    if (this.from === this.to) return input
    const half = this.half
    const joined = new Float32Array(this.buffer.length + input.length)
    joined.set(this.buffer)
    joined.set(input, this.buffer.length)
    const out: number[] = []
    const width = 2 * half
    while (Math.floor(this.pos) + half < joined.length) {
      const base = Math.floor(this.pos)
      const exact = (this.pos - base) * PHASES
      const row = Math.floor(exact)
      const mix = exact - row
      const a = row * width
      const b = (row + 1) * width
      const first = base - half + 1
      let acc = 0
      for (let k = 0; k < width; k += 1) acc += joined[first + k]! * (this.taps[a + k]! * (1 - mix) + this.taps[b + k]! * mix)
      out.push(acc)
      this.pos += this.step
    }
    const keepFrom = Math.max(0, Math.floor(this.pos) - half + 1)
    this.buffer = joined.slice(keepFrom)
    this.pos -= keepFrom
    return Float32Array.from(out)
  }
}

/** Collects samples and hands out whole frames of NOISE_FRAME. */
export class FrameAssembler {
  private held = new Float32Array(0)

  push(samples: Float32Array): Float32Array[] {
    const all = new Float32Array(this.held.length + samples.length)
    all.set(this.held)
    all.set(samples, this.held.length)
    const frames: Float32Array[] = []
    let at = 0
    for (; at + NOISE_FRAME <= all.length; at += NOISE_FRAME) frames.push(all.slice(at, at + NOISE_FRAME))
    this.held = all.slice(at)
    return frames
  }

  get pending(): number {
    return this.held.length
  }
}

/** Something that cleans one frame in place: RNNoise, or a stand-in in tests. */
export type FrameCleaner = (frame: Float32Array) => void

/**
 * One channel of the suppressor at any sample rate: in, to 48 kHz, whole frames through the cleaner, mixed with the
 * untouched frame by `strength` (0 is the dry voice, 1 is fully cleaned), back to the rate, out. `process` returns as
 * many samples as it was given; the first ones are silence while the pipeline fills (see `latency`).
 */
export class NoiseSuppressor {
  strength = 1
  /** Passes the voice through (still delayed the same, so switching never jumps) without running the cleaner. */
  bypass = false
  underruns = 0
  private readonly up: Resampler
  private readonly down: Resampler
  private readonly frames = new FrameAssembler()
  private queue: Float32Array
  private lastDry = new Float32Array(NOISE_FRAME)

  constructor(readonly sampleRate: number, private readonly clean: FrameCleaner) {
    this.up = new Resampler(sampleRate, NOISE_RATE)
    this.down = new Resampler(NOISE_RATE, sampleRate)
    // Silence in front, so the output never runs dry while the first frame fills and between frames afterwards.
    this.queue = new Float32Array(this.prefill)
  }

  private get frameAtRate(): number {
    return Math.ceil((NOISE_FRAME * this.sampleRate) / NOISE_RATE)
  }

  private get prefill(): number {
    return this.frameAtRate + 4 * HALF
  }

  /** The delay the suppressor adds, in samples at its own rate: the silence in front, and the frame RNNoise itself holds. */
  get latency(): number {
    return this.prefill + this.frameAtRate
  }

  process(input: Float32Array, output: Float32Array): void {
    const made: Float32Array[] = []
    for (const frame of this.frames.push(this.up.push(input))) {
      const dry = frame.slice()
      if (!this.bypass) this.clean(frame)
      // RNNoise holds one frame, so its output lines up with the frame before: mix that one, or the two would comb.
      const s = this.bypass ? 0 : Math.max(0, Math.min(1, this.strength))
      for (let i = 0; i < NOISE_FRAME; i += 1) frame[i] = this.lastDry[i]! * (1 - s) + frame[i]! * s
      this.lastDry = dry
      made.push(frame)
    }
    for (const frame of made) {
      const back = this.down.push(frame)
      const joined = new Float32Array(this.queue.length + back.length)
      joined.set(this.queue)
      joined.set(back, this.queue.length)
      this.queue = joined
    }
    const take = Math.min(output.length, this.queue.length)
    output.set(this.queue.subarray(0, take))
    if (take < output.length) {
      output.fill(0, take)
      this.underruns += 1
    }
    this.queue = this.queue.slice(take)
  }
}

/** The exports of rnnoise.wasm under the build's own short names (the module imports two helpers, `a` and `b`). */
interface Exports {
  c: WebAssembly.Memory
  d: () => void
  f: (model: number) => number
  g: (bytes: number) => number
  h: (state: number) => void
  i: (pointer: number) => void
  j: (state: number, out: number, input: number) => number
}

/** RNNoise running in a WebAssembly instance; one instance serves any number of channels (states). */
export class Rnnoise {
  private constructor(private readonly x: Exports, private readonly input: number, private readonly output: number) {}

  /** Instantiate synchronously (an AudioWorklet cannot await): `module` is the compiled rnnoise.wasm. */
  static instantiate(module: WebAssembly.Module): Rnnoise {
    let exports: Exports | undefined
    const heap = (): Uint8Array => new Uint8Array(exports!.c.buffer)
    const instance = new WebAssembly.Instance(module, {
      a: {
        a: (requested: number): boolean => {
          try {
            exports!.c.grow(Math.ceil((requested - exports!.c.buffer.byteLength) / 65536))
            return true
          } catch {
            return false
          }
        },
        b: (to: number, from: number, count: number): void => { heap().copyWithin(to, from, from + count) },
      },
    })
    exports = instance.exports as unknown as Exports
    exports.d()
    const bytes = NOISE_FRAME * 4
    return new Rnnoise(exports, exports.g(bytes), exports.g(bytes))
  }

  /** A cleaner for one channel; call `destroy` when it is done. */
  channel(): { clean: FrameCleaner; destroy(): void } {
    const state = this.x.f(0)
    const clean: FrameCleaner = (frame) => {
      const view = new Float32Array(this.x.c.buffer)
      const input = this.input >> 2
      const output = this.output >> 2
      // RNNoise works on 16-bit sample values held in floats.
      for (let i = 0; i < NOISE_FRAME; i += 1) view[input + i] = frame[i]! * 32768
      this.x.j(state, this.output, this.input)
      for (let i = 0; i < NOISE_FRAME; i += 1) frame[i] = view[output + i]! / 32768
    }
    return { clean, destroy: () => this.x.h(state) }
  }
}

/** The level a block carries, 0 to 1. */
export function rms(block: Float32Array): number {
  let sum = 0
  for (let i = 0; i < block.length; i += 1) sum += block[i]! * block[i]!
  return Math.sqrt(sum / Math.max(1, block.length))
}

/** What the browser's AudioRenderCapacity reports every interval. */
export interface RenderLoad { averageLoad: number; peakLoad: number; underrunRatio: number }

/**
 * The CPU guard: `windows` updates in a row that are too heavy (the render thread nearly full, or it missed deadlines)
 * mean the suppressor cannot keep up, and the caller switches to the cheap gate. Once it has fallen back it stays down
 * for the take: flapping between the two would be heard.
 */
export class CpuGuard {
  private bad = 0
  fellBack = false

  constructor(private readonly limits = { load: 0.85, underruns: 0.01, windows: 3 }) {}

  /** True the moment the guard decides to fall back. */
  update(load: RenderLoad): boolean {
    if (this.fellBack) return false
    const heavy = load.averageLoad >= this.limits.load || load.underrunRatio >= this.limits.underruns
    this.bad = heavy ? this.bad + 1 : 0
    if (this.bad >= this.limits.windows) {
      this.fellBack = true
      return true
    }
    return false
  }
}

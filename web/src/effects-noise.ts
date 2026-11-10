/**
 * The ML noise suppressor as an AudioWorklet module (served as /effects-noise.js; effects-noise-node.ts loads it): the
 * processor 'formrec-noise' runs RNNoise (effects-noise-dsp.ts, the vendored WebAssembly module handed in through
 * processorOptions.module) on every channel, at whatever rate the context runs. Messages in: { enabled, strength, gate }
 * ('enabled' false passes the voice through with the same delay, so switching never jumps; 'gate' swaps in the light
 * gate of effects-gate.ts, which is what the CPU guard asks for when the render thread cannot keep up). Messages out:
 * { type: 'levels', input, output } about fifteen times a second, for the meter preview.
 */
import { NoiseSuppressor, Rnnoise, rms, type FrameCleaner } from './effects-noise-dsp.js'
import { gateStep, type GateState } from './effects-gate.js'

declare const registerProcessor: ((name: string, ctor: unknown) => void) | undefined
declare const sampleRate: number
declare class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor(options?: unknown)
}

export interface NoiseConfig { enabled?: boolean; strength?: number; gate?: boolean }

/** Every channel's suppressor and gate state, and the block-by-block mixing; kept apart from the worklet's globals. */
export class NoiseEngine {
  enabled = true
  gate = false
  strength = 1
  private readonly channels: { suppressor: NoiseSuppressor; destroy(): void }[] = []
  private gateState: GateState = { gain: 1, envelope: -100, hold: 0 }

  constructor(private readonly rnnoise: Rnnoise, private readonly rate: number) {}

  configure(c: NoiseConfig): void {
    if (typeof c.enabled === 'boolean') this.enabled = c.enabled
    if (typeof c.strength === 'number') this.strength = Math.max(0, Math.min(1, c.strength))
    if (typeof c.gate === 'boolean') this.gate = c.gate
  }

  private channel(index: number): { suppressor: NoiseSuppressor } {
    let c = this.channels[index]
    if (!c) {
      const one = this.rnnoise.channel()
      const clean: FrameCleaner = one.clean
      c = { suppressor: new NoiseSuppressor(this.rate, clean), destroy: one.destroy }
      this.channels[index] = c
    }
    return c
  }

  /** One render block: every output channel gets its input channel (the first one, if there are fewer inputs). */
  run(input: Float32Array[], output: Float32Array[]): void {
    const first = input[0]!
    if (this.gate) {
      const before = this.gateState.gain
      this.gateState = gateStep(rms(first), this.gateState)
      for (let c = 0; c < output.length; c += 1) {
        const from = input[c] ?? first
        const to = output[c]!
        for (let i = 0; i < to.length; i += 1) to[i] = (from[i] ?? 0) * (before + (this.gateState.gain - before) * (i / to.length))
      }
      return
    }
    for (let c = 0; c < output.length; c += 1) {
      const one = this.channel(c)
      one.suppressor.bypass = !this.enabled
      one.suppressor.strength = this.strength
      one.suppressor.process(input[c] ?? first, output[c]!)
    }
  }

  destroy(): void {
    for (const c of this.channels) c.destroy()
  }
}

if (typeof registerProcessor === 'function') {
  class Processor extends AudioWorkletProcessor {
    private readonly engine: NoiseEngine
    private blocks = 0
    private inSum = 0
    private outSum = 0

    constructor(options?: { processorOptions?: { module: WebAssembly.Module } & NoiseConfig }) {
      super(options)
      const given = options?.processorOptions
      if (!given?.module) throw new Error('formrec-noise needs the compiled RNNoise module')
      this.engine = new NoiseEngine(Rnnoise.instantiate(given.module), sampleRate)
      this.engine.configure(given)
      this.port.onmessage = (e: MessageEvent): void => this.engine.configure((e.data ?? {}) as NoiseConfig)
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const input = inputs[0]
      const output = outputs[0]
      if (!input || !output || input.length === 0 || output.length === 0) return true
      this.engine.run(input, output)
      this.inSum += rms(input[0]!)
      this.outSum += rms(output[0]!)
      this.blocks += 1
      if (this.blocks >= 24) {
        this.port.postMessage({ type: 'levels', input: this.inSum / this.blocks, output: this.outSum / this.blocks })
        this.blocks = 0
        this.inSum = 0
        this.outSum = 0
      }
      return true
    }
  }
  registerProcessor('formrec-noise', Processor)
}

/**
 * The stronger noise filter's gate, as an AudioWorklet module (served as /effects-gate.js and loaded by
 * effects-audio.ts): a downward expander that turns the room's hiss and hum down between words and leaves speech
 * alone. `gateStep` is pure (tests/effects-pipeline.test.ts); the processor below only runs inside an AudioWorklet.
 */
export interface GateState { gain: number; envelope: number; hold: number }
export interface GateOptions { thresholdDb: number; floorDb: number; attack: number; release: number; holdBlocks: number }

export const GATE: GateOptions = { thresholdDb: -50, floorDb: -26, attack: 0.5, release: 0.04, holdBlocks: 40 }

/** One 128-sample block: follow the block's RMS level, then move the gain toward open (speech) or the floor (noise). */
export function gateStep(rms: number, state: GateState, o: GateOptions = GATE): GateState {
  const db = 20 * Math.log10(Math.max(1e-9, rms))
  const envelope = Math.max(db, state.envelope - 1.5)
  const open = envelope > o.thresholdDb
  const hold = open ? o.holdBlocks : Math.max(0, state.hold - 1)
  const target = open || hold > 0 ? 1 : Math.pow(10, o.floorDb / 20)
  const rate = target > state.gain ? o.attack : o.release
  return { gain: state.gain + (target - state.gain) * rate, envelope, hold }
}

declare const registerProcessor: ((name: string, ctor: unknown) => void) | undefined
declare class AudioWorkletProcessor { constructor() }

if (typeof registerProcessor === 'function') {
  class Gate extends AudioWorkletProcessor {
    private state: GateState = { gain: 1, envelope: -100, hold: 0 }
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const input = inputs[0]
      const output = outputs[0]
      if (!input || !output || input.length === 0) return true
      const first = input[0]!
      let sum = 0
      for (let i = 0; i < first.length; i += 1) sum += first[i]! * first[i]!
      const before = this.state.gain
      this.state = gateStep(Math.sqrt(sum / Math.max(1, first.length)), this.state)
      for (let c = 0; c < output.length; c += 1) {
        const from = input[c] ?? first
        const to = output[c]!
        // Ramp across the block so a gain change never clicks.
        for (let i = 0; i < to.length; i += 1) to[i] = (from[i] ?? 0) * (before + (this.state.gain - before) * (i / to.length))
      }
      return true
    }
  }
  registerProcessor('formrec-gate', Gate)
}

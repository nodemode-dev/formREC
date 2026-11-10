/**
 * Live captions' microphone tap, as an AudioWorklet module (served as /transcripts-live-worklet.js and loaded by
 * features/transcripts-live.ts): hands the first channel to the page in blocks of 2048 samples. It changes nothing
 * about the sound; the microphone track that is recorded does not pass through it.
 */
export const BLOCK = 2048

declare const registerProcessor: ((name: string, ctor: unknown) => void) | undefined
declare class AudioWorkletProcessor { readonly port: { postMessage(message: unknown, transfer?: unknown[]): void } }

if (typeof registerProcessor === 'function') {
  class Tap extends AudioWorkletProcessor {
    private block = new Float32Array(BLOCK)
    private filled = 0
    process(inputs: Float32Array[][]): boolean {
      const first = inputs[0]?.[0]
      if (!first) return true
      for (let i = 0; i < first.length; i += 1) {
        this.block[this.filled] = first[i]!
        this.filled += 1
        if (this.filled === BLOCK) {
          const full = this.block
          this.block = new Float32Array(BLOCK)
          this.filled = 0
          this.port.postMessage(full, [full.buffer])
        }
      }
      return true
    }
  }
  registerProcessor('formrec-live-tap', Tap)
}

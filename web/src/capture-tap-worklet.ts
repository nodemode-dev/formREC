/**
 * The microphone tap behind the level meter and the WAV master, as an AudioWorklet module (served as
 * /capture-tap-worklet.js, loaded by level-engine.ts): hands the first channel to the page in blocks of a twentieth of
 * a second, every sample, so clips are counted and the master is written even while the tab is in the background and
 * frames are not drawn. It changes nothing about the sound and outputs silence.
 */
declare const registerProcessor: ((name: string, ctor: unknown) => void) | undefined
declare const sampleRate: number
declare class AudioWorkletProcessor { readonly port: { postMessage(message: unknown, transfer?: unknown[]): void } }

if (typeof registerProcessor === 'function') {
  class CaptureTap extends AudioWorkletProcessor {
    private readonly size = Math.max(128, Math.round(sampleRate / 20))
    private block = new Float32Array(this.size)
    private filled = 0
    process(inputs: Float32Array[][]): boolean {
      const first = inputs[0]?.[0]
      if (!first) return true
      for (let i = 0; i < first.length; i += 1) {
        this.block[this.filled] = first[i]!
        this.filled += 1
        if (this.filled === this.size) {
          const full = this.block
          this.block = new Float32Array(this.size)
          this.filled = 0
          this.port.postMessage(full, [full.buffer])
        }
      }
      return true
    }
  }
  registerProcessor('formrec-capture-tap', CaptureTap)
}

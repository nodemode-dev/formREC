/**
 * The Voice master's lossless track: every sample the level engine's worklet hands over, as 24-bit PCM in a WAV,
 * uploaded in two-second chunks through the same ChunkUploader as the other tracks (to the studio feature's master
 * route, src/studio/master.ts). WebKit's MediaRecorder cannot write PCM, so this does not use one. Started, paused,
 * resumed and stopped with the take like a TrackRecorder; a paused stretch is left out, as the recorders leave it out.
 */
import { CHUNK_MS, withRetries } from './capture.js'
import type { LevelEngine } from './level-engine.js'
import { ChunkUploader, type UploadState, type UploadTarget } from './uploader.js'
import { encodePcm24, wavHeader } from './wav.js'
import { MASTER_BITS } from './voice-master.js'

export class WavRecorder {
  readonly uploader: ChunkUploader
  private pending: Float32Array[] = []
  private pendingSamples = 0
  private samples = 0
  private state: 'idle' | 'recording' | 'paused' | 'stopped' = 'idle'
  private unlisten: () => void = () => undefined
  private readonly chunkSamples: number

  constructor(private readonly engine: LevelEngine, target: () => Promise<UploadTarget>, onState: (s: UploadState) => void) {
    const settled = withRetries(target)
    settled.catch(() => undefined) // reported through the uploader's state
    this.uploader = new ChunkUploader(settled, onState)
    this.chunkSamples = Math.round((engine.sampleRate * CHUNK_MS) / 1000)
  }

  start(): void {
    if (this.state !== 'idle') return
    this.state = 'recording'
    this.uploader.push(new Blob([wavHeader({ sampleRate: this.engine.sampleRate, channels: 1, bitsPerSample: MASTER_BITS })], { type: 'audio/wav' }))
    this.unlisten = this.engine.listen((block) => {
      if (this.state !== 'recording') return
      this.pending = [...this.pending, block]
      this.pendingSamples += block.length
      this.samples += block.length
      if (this.pendingSamples >= this.chunkSamples) this.flush()
    })
  }

  pause(): void {
    if (this.state === 'recording') this.state = 'paused'
  }

  resume(): void {
    if (this.state === 'paused') this.state = 'recording'
  }

  /** Send what is left and end the master; resolves with its length in ms. */
  async stop(): Promise<number> {
    if (this.state === 'idle') return 0
    this.state = 'stopped'
    this.unlisten()
    this.flush()
    const durationMs = Math.round((this.samples / this.engine.sampleRate) * 1000)
    await this.uploader.finish(durationMs)
    return durationMs
  }

  private flush(): void {
    if (this.pendingSamples === 0) return
    const all = new Float32Array(this.pendingSamples)
    let at = 0
    for (const b of this.pending) { all.set(b, at); at += b.length }
    this.pending = []
    this.pendingSamples = 0
    this.uploader.push(new Blob([encodePcm24(all)], { type: 'audio/wav' }))
  }
}

/**
 * One microphone's samples for everything that reads them: the meters, the clip count, the hints, the level check and
 * the WAV master. An AudioContext at the master's rate (48 kHz when the browser allows it) with the capture tap
 * worklet; where worklets are missing an AnalyserNode is polled instead, which serves the meters but cannot make a
 * master (`lossless` is false then).
 */
import { blockPeak } from './levels.js'

export type BlockListener = (samples: Float32Array, peak: number) => void

export interface LevelEngine {
  readonly sampleRate: number
  /** True when every sample reaches the listeners (the worklet runs), so a lossless master can be written. */
  readonly lossless: boolean
  /** The last block's peak, 0 to 1. */
  peak(): number
  listen(listener: BlockListener): () => void
  stop(): void
}

const POLL_MS = 50

export async function openEngine(stream: MediaStream, sampleRate?: number): Promise<LevelEngine> {
  let ctx: AudioContext
  try {
    ctx = sampleRate ? new AudioContext({ sampleRate }) : new AudioContext()
  } catch {
    // This engine refused the rate (WebKit with a microphone at another rate): its own rate, recorded as such.
    ctx = new AudioContext()
  }
  const listeners = new Set<BlockListener>()
  let last = 0
  const emit = (samples: Float32Array): void => {
    last = blockPeak(samples)
    for (const l of listeners) {
      try { l(samples, last) } catch { /* one reader must not stop the others */ }
    }
  }
  const source = ctx.createMediaStreamSource(stream)
  let lossless = false
  let poll: ReturnType<typeof setInterval> | undefined
  let node: AudioNode | undefined
  try {
    await ctx.audioWorklet.addModule('/capture-tap-worklet.js')
    const tap = new AudioWorkletNode(ctx, 'formrec-capture-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
    tap.port.onmessage = (e: MessageEvent<Float32Array>) => emit(e.data)
    source.connect(tap)
    // Connected to the output so the graph pulls it; it outputs silence.
    tap.connect(ctx.destination)
    node = tap
    lossless = true
  } catch {
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 2048
    source.connect(analyser)
    const buf = new Float32Array(analyser.fftSize)
    poll = setInterval(() => { analyser.getFloatTimeDomainData(buf); emit(buf.slice()) }, POLL_MS)
    node = analyser
  }
  await ctx.resume().catch(() => undefined)
  return {
    sampleRate: ctx.sampleRate,
    lossless,
    peak: () => last,
    listen(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    stop() {
      clearInterval(poll)
      listeners.clear()
      source.disconnect()
      node?.disconnect()
      void ctx.close().catch(() => undefined)
    },
  }
}

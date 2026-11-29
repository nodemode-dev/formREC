/**
 * Capture-time noise suppression for the microphone (Loom's noise filter, applied while recording here, so the track
 * carries the cleaned voice). The browser's own processing (noiseSuppression, echoCancellation, autoGainControl) is
 * asked for on the track with applyConstraints; the stronger filter adds a Web Audio chain with a high-pass at 85 Hz
 * for rumble and hum, then one of two cleaners and a gentle compressor:
 * - 'gate': effects-gate.ts, an AudioWorklet that turns the room down between words (classic DSP: steady hiss, fans
 *   and hum go; a dog barking while you speak does not);
 * - 'ml': RNNoise, a recurrent neural network, in an AudioWorklet (effects-noise.ts), which also takes noise out
 *   from under the voice. Strength mixes the cleaned voice with the original. If the module cannot load, or the
 *   render thread is overloaded (the CPU guard in effects-noise-node.ts), the chain uses the gate instead.
 */
import { createNoiseNode, noiseSupported, type NoiseHandle } from './effects-noise-node.js'
import { dbfs, QUIET_DB, RED_DB } from './levels.js'

import type { NoiseMode } from './effects-layout.js'

export type { NoiseMode }

export interface MicEffects {
  noiseSuppression: boolean
  echoCancellation: boolean
  autoGainControl: boolean
  /** The 0.4 switch: on means the light gate. `noiseMode` (below) wins when it is given. */
  strongNoiseFilter: boolean
  /** Off, the light gate, or ML suppression (RNNoise in an AudioWorklet, web/src/effects-noise.ts). */
  noiseMode?: NoiseMode
  /** How much of the cleaned voice is mixed in for ML suppression, 0 (the room as it is) to 1 (fully cleaned). */
  noiseStrength?: number
}

/** The mode a take uses: `noiseMode`, else the 0.4 switch. */
export function effectiveNoiseMode(fx: Pick<MicEffects, 'strongNoiseFilter' | 'noiseMode'>): NoiseMode {
  return fx.noiseMode ?? (fx.strongNoiseFilter ? 'gate' : 'off')
}

export function micConstraints(fx: MicEffects): MediaTrackConstraints {
  return { noiseSuppression: fx.noiseSuppression, echoCancellation: fx.echoCancellation, autoGainControl: fx.autoGainControl }
}

/**
 * The Effects preview meter's reading, on the studio meter's zones (levels.ts): quiet when speech peaks stay under
 * -24 dBFS, loud from the red zone at -3 dBFS, ok between. The 0.9 thresholds (-40 and -1 dBFS) read speech at -31
 * LUFS as fine and showed clipping only as it happened.
 */
export function loudness(peak: number): 'quiet' | 'ok' | 'loud' {
  const db = dbfs(peak)
  if (db >= RED_DB) return 'loud'
  if (db < QUIET_DB) return 'quiet'
  return 'ok'
}

export interface ProcessedMic {
  stream: MediaStream
  /** What the browser reports it applied, and whether the stronger filter runs. */
  applied: {
    noiseSuppression?: boolean; echoCancellation?: boolean; autoGainControl?: boolean; strongNoiseFilter: boolean
    /** What actually runs: 'ml' becomes 'gate' when the module cannot load or the CPU guard trips. */
    noiseMode: NoiseMode
  }
  /** Change how much of the cleaned voice is mixed in while ML suppression runs. */
  setStrength(strength: number): void
  /** The level going into the cleaner and coming out of it, for the meter preview (ML suppression only). */
  onLevels(listener: (input: number, output: number) => void): void
  /** Called once if the CPU guard moved ML suppression to the gate. */
  onFallback(listener: () => void): void
  stop(): void
}

export async function processMic(stream: MediaStream, fx: MicEffects): Promise<ProcessedMic> {
  const track = stream.getAudioTracks()[0]
  const none = { setStrength: () => undefined, onLevels: () => undefined, onFallback: () => undefined }
  if (!track) return { stream, applied: { strongNoiseFilter: false, noiseMode: 'off' }, ...none, stop: () => undefined }
  await track.applyConstraints(micConstraints(fx)).catch(() => undefined)
  const s = track.getSettings()
  const applied = { noiseSuppression: s.noiseSuppression, echoCancellation: s.echoCancellation, autoGainControl: s.autoGainControl, strongNoiseFilter: false, noiseMode: 'off' as NoiseMode }
  const wanted = effectiveNoiseMode(fx)
  if (wanted === 'off' || typeof AudioContext === 'undefined') return { stream, applied, ...none, stop: () => track.stop() }
  const ctx = new AudioContext()
  try {
    const source = ctx.createMediaStreamSource(new MediaStream([track]))
    const highpass = ctx.createBiquadFilter()
    highpass.type = 'highpass'
    highpass.frequency.value = 85
    highpass.Q.value = 0.7
    const compressor = ctx.createDynamicsCompressor()
    compressor.threshold.value = -20
    compressor.ratio.value = 3
    compressor.attack.value = 0.005
    compressor.release.value = 0.2
    const dest = ctx.createMediaStreamDestination()
    let tail: AudioNode = highpass
    let mode: NoiseMode = 'off'
    let ml: NoiseHandle | undefined
    let stopGuard = (): void => undefined
    const fallbacks: (() => void)[] = []
    source.connect(highpass)
    if (wanted === 'ml' && noiseSupported()) {
      try {
        ml = await createNoiseNode(ctx, { enabled: true, strength: fx.noiseStrength ?? 1, channels: 1 })
        highpass.connect(ml.node)
        tail = ml.node
        mode = 'ml'
        stopGuard = ml.guard(ctx, () => {
          mode = 'gate'
          for (const f of fallbacks) f()
        })
      } catch {
        // The module did not load (no WebAssembly, a policy that forbids it): the gate does the job.
      }
    }
    if (mode === 'off') {
      try {
        await ctx.audioWorklet.addModule('/effects-gate.js')
        const gate = new AudioWorkletNode(ctx, 'formrec-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
        highpass.connect(gate)
        tail = gate
        mode = 'gate'
      } catch {
        // No worklet here: the high-pass and compressor still run.
      }
    }
    tail.connect(compressor)
    compressor.connect(dest)
    await ctx.resume().catch(() => undefined)
    const out = dest.stream.getAudioTracks()[0]!
    const stop = (): void => {
      clearInterval(watch)
      stopGuard()
      ml?.destroy()
      track.stop()
      out.stop()
      void ctx.close().catch(() => undefined)
    }
    // The studio stops the stream it was given back; follow it, and release the microphone with it.
    const watch = setInterval(() => { if (out.readyState === 'ended' || track.readyState === 'ended') stop() }, 500)
    return {
      stream: new MediaStream([out]),
      // Read through a getter: the CPU guard can change the mode after this returns.
      get applied() { return { ...applied, strongNoiseFilter: true, noiseMode: mode } },
      setStrength: (strength) => ml?.configure({ strength }),
      onLevels: (listener) => ml?.onLevels(listener),
      onFallback: (listener) => { fallbacks.push(listener) },
      stop,
    }
  } catch (error) {
    void ctx.close().catch(() => undefined)
    throw error
  }
}

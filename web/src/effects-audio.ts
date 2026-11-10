/**
 * Capture-time noise suppression for the microphone (Loom's noise filter, applied while recording here, so the track
 * carries the cleaned voice). The browser's own processing (noiseSuppression, echoCancellation, autoGainControl) is
 * asked for on the track with applyConstraints; the optional stronger filter adds a Web Audio chain: a high-pass at
 * 85 Hz for rumble and hum, a gate (effects-gate.ts, an AudioWorklet) that turns the room down between words, and a
 * gentle compressor. It is a classic DSP chain, not a learned denoiser: steady hiss, fans and hum go, a dog barking
 * while you speak does not.
 */
export interface MicEffects {
  noiseSuppression: boolean
  echoCancellation: boolean
  autoGainControl: boolean
  strongNoiseFilter: boolean
}

export function micConstraints(fx: MicEffects): MediaTrackConstraints {
  return { noiseSuppression: fx.noiseSuppression, echoCancellation: fx.echoCancellation, autoGainControl: fx.autoGainControl }
}

/** The meter's reading: quiet (barely picked up), ok, or loud (close to clipping, the meter turns red). */
export function loudness(peak: number): 'quiet' | 'ok' | 'loud' {
  if (peak >= 0.89) return 'loud'
  if (peak < 0.01) return 'quiet'
  return 'ok'
}

export interface ProcessedMic {
  stream: MediaStream
  /** What the browser reports it applied, and whether the stronger filter runs. */
  applied: { noiseSuppression?: boolean; echoCancellation?: boolean; autoGainControl?: boolean; strongNoiseFilter: boolean }
  stop(): void
}

export async function processMic(stream: MediaStream, fx: MicEffects): Promise<ProcessedMic> {
  const track = stream.getAudioTracks()[0]
  if (!track) return { stream, applied: { strongNoiseFilter: false }, stop: () => undefined }
  await track.applyConstraints(micConstraints(fx)).catch(() => undefined)
  const s = track.getSettings()
  const applied = { noiseSuppression: s.noiseSuppression, echoCancellation: s.echoCancellation, autoGainControl: s.autoGainControl, strongNoiseFilter: false }
  if (!fx.strongNoiseFilter || typeof AudioContext === 'undefined') return { stream, applied, stop: () => track.stop() }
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
    source.connect(highpass)
    try {
      await ctx.audioWorklet.addModule('/effects-gate.js')
      const gate = new AudioWorkletNode(ctx, 'formrec-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
      highpass.connect(gate)
      tail = gate
    } catch {
      // No worklet here: the high-pass and compressor still run.
    }
    tail.connect(compressor)
    compressor.connect(dest)
    await ctx.resume().catch(() => undefined)
    const out = dest.stream.getAudioTracks()[0]!
    const stop = (): void => {
      clearInterval(watch)
      track.stop()
      out.stop()
      void ctx.close().catch(() => undefined)
    }
    // The studio stops the stream it was given back; follow it, and release the microphone with it.
    const watch = setInterval(() => { if (out.readyState === 'ended' || track.readyState === 'ended') stop() }, 500)
    return { stream: new MediaStream([out]), applied: { ...applied, strongNoiseFilter: true }, stop }
  } catch (error) {
    void ctx.close().catch(() => undefined)
    throw error
  }
}

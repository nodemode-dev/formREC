/**
 * AI avatar (Loom R2-45), the honest local kind: a face whose mouth moves with the voice-over. No generated likeness of
 * a person, no model, no network. The voice-over WAV (a local engine's, or the person's own TTS service, tts.ts) is read
 * here and its lip sync estimated from the audio itself (web/src/avatar-visemes.ts: energy, zero-crossing rate and
 * formant-band centroids per 10 ms frame, mapped to seven visemes and smoothed), kept in ai.json as a string with one
 * character a frame. The older loudness levels (25 a second, 0 to 3) are still made, for the files and tests of 0.4.0.
 * The avatar is drawn by the player, by share pages and embeds, and burnt into MP4 exports (avatar-raster.ts), always
 * labelled "AI avatar".
 */
import { encode, estimateVisemes } from '../../../web/src/avatar-visemes.js'

export const AVATAR_FPS = 25

export class WavError extends Error {}

interface Pcm { rate: number; channels: number; bits: number; data: Buffer }

/** The PCM samples of a RIFF WAVE file (8, 16, 24 or 32 bit integer PCM; what flite, espeak and say write). */
export function readWav(buf: Buffer): Pcm {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new WavError('not a WAV file')
  let fmt: { rate: number; channels: number; bits: number; format: number } | undefined
  let data: Buffer | undefined
  for (let at = 12; at + 8 <= buf.length;) {
    const id = buf.toString('ascii', at, at + 4)
    let size = buf.readUInt32LE(at + 4)
    const start = at + 8
    // Engines that stream (espeak to a pipe) leave the data size at 0 or 0xffffffff: read to the end.
    if (id === 'data' && (size === 0 || size === 0xffffffff || start + size > buf.length)) size = buf.length - start
    if (id === 'fmt ' && size >= 16) fmt = { format: buf.readUInt16LE(start), channels: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) }
    if (id === 'data') data = buf.subarray(start, start + size)
    at = start + size + (size % 2)
  }
  if (!fmt || !data) throw new WavError('the WAV file has no format or no samples')
  if ((fmt.format !== 1 && fmt.format !== 0xfffe) || ![8, 16, 24, 32].includes(fmt.bits) || fmt.channels < 1 || fmt.rate < 1000) throw new WavError('only integer PCM WAV files are read')
  return { rate: fmt.rate, channels: fmt.channels, bits: fmt.bits, data }
}

function sample(p: Pcm, i: number): number {
  const bytes = p.bits / 8
  const o = i * bytes
  if (p.bits === 8) return (p.data.readUInt8(o) - 128) / 128
  if (p.bits === 16) return p.data.readInt16LE(o) / 32768
  if (p.bits === 24) return p.data.readIntLE(o, 3) / 8388608
  return p.data.readInt32LE(o) / 2147483648
}

/**
 * Mouth-open levels from a WAV: the loudness (RMS of all channels) of each 1/fps frame, against the loud end of the
 * voice (its 90th percentile), as 0 (silent: closed) to 3 (loud: wide). A string of digits, one per frame.
 */
export function mouthLevels(wav: Buffer, fps = AVATAR_FPS, maxFrames = 30 * 60 * AVATAR_FPS): string {
  const p = readWav(wav)
  const frameCount = Math.floor(p.data.length / (p.bits / 8))
  const per = Math.max(1, Math.round((p.rate * p.channels) / fps))
  const rms: number[] = []
  for (let start = 0; start < frameCount && rms.length < maxFrames; start += per) {
    let sum = 0
    const end = Math.min(frameCount, start + per)
    for (let i = start; i < end; i++) {
      const v = sample(p, i)
      sum += v * v
    }
    rms.push(Math.sqrt(sum / Math.max(1, end - start)))
  }
  const sorted = [...rms].sort((a, b) => a - b)
  const loud = sorted[Math.floor(sorted.length * 0.9)] ?? 0
  if (loud < 1e-4) return '0'.repeat(rms.length)
  return rms.map((v) => {
    const r = v / loud
    return r < 0.12 ? '0' : r < 0.4 ? '1' : r < 0.75 ? '2' : '3'
  }).join('')
}

/** A RIFF WAVE file around integer PCM samples. */
export function wavFromPcm(data: Buffer, rate: number, channels: number, bits: number): Buffer {
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVE', 8, 'ascii')
  head.write('fmt ', 12, 'ascii')
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(channels, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE((rate * channels * bits) / 8, 28)
  head.writeUInt16LE((channels * bits) / 8, 32)
  head.writeUInt16LE(bits, 34)
  head.write('data', 36, 'ascii')
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

/** WAV files with the same format joined end to end. */
export function concatWav(wavs: readonly Buffer[]): Buffer {
  const first = readWav(wavs[0]!)
  const parts = wavs.map((w) => {
    const p = readWav(w)
    if (p.rate !== first.rate || p.channels !== first.channels || p.bits !== first.bits) throw new WavError('the pieces are not in the same audio format')
    return p.data
  })
  return wavFromPcm(Buffer.concat(parts), first.rate, first.channels, first.bits)
}

/** The WAV's samples as one mono track (-1 to 1): the channels averaged. */
export function monoSamples(wav: Buffer): { samples: Float32Array; rate: number } {
  const p = readWav(wav)
  const total = Math.floor(p.data.length / (p.bits / 8))
  const frames = Math.floor(total / p.channels)
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    for (let c = 0; c < p.channels; c++) sum += sample(p, i * p.channels + c)
    samples[i] = sum / p.channels
  }
  return { samples, rate: p.rate }
}

/** The lip sync of a voice-over: one character per 10 ms (avatar-visemes.ts). */
export function visemesFromWav(wav: Buffer, maxFrames = 30 * 60 * 100): string {
  const { samples, rate } = monoSamples(wav)
  return encode(estimateVisemes(samples, rate, { maxFrames }))
}

/** How long a WAV plays, in ms. */
export function wavDurationMs(wav: Buffer): number {
  const p = readWav(wav)
  return Math.round((p.data.length / (p.bits / 8) / p.channels / p.rate) * 1000)
}

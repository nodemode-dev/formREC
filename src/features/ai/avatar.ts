/**
 * AI avatar (Loom R2-45), the honest local kind: a drawn face whose mouth opens with the synthesised voice-over. No
 * generated likeness of a person, no model, no network. The voice-over WAV (media.ts synthesise) is read here, its loudness
 * measured in frames (25 a second), and each frame becomes a mouth-open level 0 (closed) to 3 (wide), kept in ai.json as
 * a string of digits. The player's avatar layer (web/src/avatar-layer.ts) draws the face over the picture, labelled
 * "Synthetic avatar, synthesised voice", and plays the voice in step with the recording's timeline. It is drawn by the
 * player only: it is not burnt into exports or share pages.
 */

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

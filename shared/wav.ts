/**
 * The lossless microphone master's file format: a canonical 44-byte RIFF/WAVE header (PCM, one fmt chunk, then data)
 * and little-endian 24-bit samples. The studio writes it while it records (web/src/wav-recorder.ts), so the header goes
 * first with its two sizes unknown (0xFFFFFFFF, which readers take as "to the end of the file"); the server checks the
 * header on the first chunk and writes the real sizes when the take ends (src/studio/master.ts). Pure, so the client
 * and the server use the same layout; tests/wav.test.ts covers it.
 */

export const WAV_HEADER_BYTES = 44
/** The size fields' value while the length is not known yet. */
export const UNKNOWN_SIZE = 0xffffffff
/** The largest data a 32-bit RIFF size can describe. */
export const MAX_WAV_DATA = UNKNOWN_SIZE - (WAV_HEADER_BYTES - 8)

export interface WavFormat {
  sampleRate: number
  channels: number
  bitsPerSample: 16 | 24 | 32
}

const ascii = (view: DataView, at: number, text: string): void => {
  for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i))
}
const readAscii = (view: DataView, at: number, length: number): string => {
  let out = ''
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(view.getUint8(at + i))
  return out
}

/** The header for PCM samples in this format; dataBytes undefined writes the unknown size into both size fields. */
export function wavHeader(format: WavFormat, dataBytes?: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(WAV_HEADER_BYTES)
  const view = new DataView(out.buffer)
  const blockAlign = format.channels * (format.bitsPerSample / 8)
  ascii(view, 0, 'RIFF')
  view.setUint32(4, dataBytes === undefined ? UNKNOWN_SIZE : dataBytes + WAV_HEADER_BYTES - 8, true)
  ascii(view, 8, 'WAVE')
  ascii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, format.channels, true)
  view.setUint32(24, format.sampleRate, true)
  view.setUint32(28, format.sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, format.bitsPerSample, true)
  ascii(view, 36, 'data')
  view.setUint32(40, dataBytes === undefined ? UNKNOWN_SIZE : dataBytes, true)
  return out
}

/** The format of a canonical header, or undefined when the bytes are not one this app writes (PCM, mono or stereo). */
export function parseWavHeader(bytes: Uint8Array): (WavFormat & { dataBytes: number }) | undefined {
  if (bytes.length < WAV_HEADER_BYTES) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, WAV_HEADER_BYTES)
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE' || readAscii(view, 12, 4) !== 'fmt ' || readAscii(view, 36, 4) !== 'data') return undefined
  if (view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1) return undefined
  const channels = view.getUint16(22, true)
  const sampleRate = view.getUint32(24, true)
  const bits = view.getUint16(34, true)
  if (channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 192_000) return undefined
  if (bits !== 16 && bits !== 24 && bits !== 32) return undefined
  const blockAlign = channels * (bits / 8)
  if (view.getUint16(32, true) !== blockAlign || view.getUint32(28, true) !== sampleRate * blockAlign) return undefined
  return { sampleRate, channels, bitsPerSample: bits, dataBytes: view.getUint32(40, true) }
}

/** The two size fields for a file of fileBytes in all (header included), capped at what 32 bits can hold. */
export function sizeFields(fileBytes: number): { riff: number; data: number } {
  const data = Math.max(0, Math.min(MAX_WAV_DATA, fileBytes - WAV_HEADER_BYTES))
  return { riff: data + WAV_HEADER_BYTES - 8, data }
}

/** Float samples (-1 to 1; anything beyond is clipped, as a converter would) as little-endian signed 24-bit PCM. */
export function encodePcm24(samples: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(samples.length * 3)
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]! || 0))
    // Negative full scale is -8388608, positive full scale 8388607: scale each side to its own limit.
    const v = s < 0 ? Math.round(s * 8_388_608) : Math.round(s * 8_388_607)
    const u = v < 0 ? v + 0x1000000 : v
    out[i * 3] = u & 0xff
    out[i * 3 + 1] = (u >> 8) & 0xff
    out[i * 3 + 2] = (u >> 16) & 0xff
  }
  return out
}

/** Back from 24-bit PCM to floats (the tests' round trip, and checking a file's level). */
export function decodePcm24(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(Math.floor(bytes.length / 3))
  for (let i = 0; i < out.length; i += 1) {
    const u = bytes[i * 3]! | (bytes[i * 3 + 1]! << 8) | (bytes[i * 3 + 2]! << 16)
    const v = u & 0x800000 ? u - 0x1000000 : u
    out[i] = v < 0 ? v / 8_388_608 : v / 8_388_607
  }
  return out
}

/** How long data of this many bytes plays, in ms. */
export function wavDurationMs(format: WavFormat, dataBytes: number): number {
  const frame = format.channels * (format.bitsPerSample / 8)
  return Math.round((Math.floor(dataBytes / frame) / format.sampleRate) * 1000)
}

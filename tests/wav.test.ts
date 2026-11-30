/** The microphone master's WAV layout (shared/wav.ts): the header, 24-bit samples and the sizes written at the end. */
import { describe, expect, it } from 'vitest'
import { decodePcm24, encodePcm24, MAX_WAV_DATA, parseWavHeader, sizeFields, UNKNOWN_SIZE, WAV_HEADER_BYTES, wavDurationMs, wavHeader } from '../shared/wav.js'

const format = { sampleRate: 48_000, channels: 1, bitsPerSample: 24 } as const

describe('the WAV header', () => {
  it('writes a canonical 44-byte PCM header for 48 kHz 24-bit mono', () => {
    const head = Buffer.from(wavHeader(format, 288_000))
    expect(head.length).toBe(WAV_HEADER_BYTES)
    expect(head.toString('ascii', 0, 4)).toBe('RIFF')
    expect(head.readUInt32LE(4)).toBe(288_036)
    expect(head.toString('ascii', 8, 16)).toBe('WAVEfmt ')
    expect(head.readUInt32LE(16)).toBe(16)
    expect(head.readUInt16LE(20)).toBe(1)
    expect(head.readUInt16LE(22)).toBe(1)
    expect(head.readUInt32LE(24)).toBe(48_000)
    expect(head.readUInt32LE(28)).toBe(144_000)
    expect(head.readUInt16LE(32)).toBe(3)
    expect(head.readUInt16LE(34)).toBe(24)
    expect(head.toString('ascii', 36, 40)).toBe('data')
    expect(head.readUInt32LE(40)).toBe(288_000)
  })

  it('writes the unknown size while recording and reads its own headers back', () => {
    const head = wavHeader(format)
    expect(Buffer.from(head).readUInt32LE(4)).toBe(UNKNOWN_SIZE)
    expect(parseWavHeader(head)).toEqual({ ...format, dataBytes: UNKNOWN_SIZE })
    expect(parseWavHeader(wavHeader({ sampleRate: 44_100, channels: 2, bitsPerSample: 16 }, 4))).toMatchObject({ sampleRate: 44_100, channels: 2, bitsPerSample: 16, dataBytes: 4 })
  })

  it('refuses what is not a canonical PCM header', () => {
    expect(parseWavHeader(new Uint8Array(10))).toBeUndefined()
    const bad = wavHeader(format)
    bad[20] = 3
    expect(parseWavHeader(bad)).toBeUndefined()
    const webm = new Uint8Array(64)
    webm.set([0x1a, 0x45, 0xdf, 0xa3])
    expect(parseWavHeader(webm)).toBeUndefined()
    const tooFast = wavHeader({ ...format, sampleRate: 400_000 })
    expect(parseWavHeader(tooFast)).toBeUndefined()
  })

  it('sizes a finished file, capped at what 32 bits hold', () => {
    expect(sizeFields(44 + 300)).toEqual({ riff: 336, data: 300 })
    expect(sizeFields(10)).toEqual({ riff: 36, data: 0 })
    expect(sizeFields(8 * 1024 ** 3).data).toBe(MAX_WAV_DATA)
    expect(wavDurationMs(format, 144_000)).toBe(1000)
  })
})

describe('24-bit samples', () => {
  it('encodes little-endian signed 24-bit with each side at its own full scale', () => {
    const bytes = encodePcm24([0, 1, -1, 0.5, 2, -2])
    expect([...bytes.slice(0, 3)]).toEqual([0, 0, 0])
    expect([...bytes.slice(3, 6)]).toEqual([0xff, 0xff, 0x7f])
    expect([...bytes.slice(6, 9)]).toEqual([0x00, 0x00, 0x80])
    expect([...bytes.slice(12, 15)]).toEqual([0xff, 0xff, 0x7f])
    expect([...bytes.slice(15, 18)]).toEqual([0x00, 0x00, 0x80])
  })

  it('round-trips within one step of 24 bits', () => {
    const samples = Float32Array.from({ length: 480 }, (_, i) => Math.sin(i / 7) * 0.8)
    const back = decodePcm24(encodePcm24(samples))
    expect(back).toHaveLength(480)
    for (let i = 0; i < samples.length; i += 1) expect(Math.abs(back[i]! - samples[i]!)).toBeLessThan(2 / 8_388_607)
  })

  it('writes silence for a missing sample rather than noise', () => {
    expect([...encodePcm24([Number.NaN])]).toEqual([0, 0, 0])
  })
})

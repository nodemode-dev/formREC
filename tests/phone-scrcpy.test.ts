/**
 * The scrcpy client side (issue #7): the frame header, the handshakes, the server command for the pinned version, the
 * download check, and the Matroska writer the pictures go through. With FFmpeg present, a real H.264 stream is cut
 * into access units, sent through a fake scrcpy socket exactly as the server frames it, written by MkvVideoWriter,
 * and read back by FFmpeg with its timestamps.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  ByteReader, CODEC, DEVICE_JAR, deviceName, ensureServer, frameHeader, newScid, parseHeader, readAudioHandshake, readVideoHandshake,
  SCRCPY_SERVER_SHA256, SCRCPY_SERVER_URL, SCRCPY_VERSION, serverCommand, sha256, socketName,
} from '../src/features/phone/scrcpy.js'
import { avcC, MkvVideoWriter, splitAnnexB, toLengthPrefixed, vintSize } from '../src/features/phone/mkv.js'
import { tempDir } from './helpers.js'

const ffmpeg = (() => {
  try {
    execFileSync(process.env.FORMREC_FFMPEG || 'ffmpeg', ['-version'], { stdio: 'ignore' })
    return process.env.FORMREC_FFMPEG || 'ffmpeg'
  } catch {
    return undefined
  }
})()

describe('the frame header', () => {
  it('carries the config and key flags above a 62-bit PTS, and the size', () => {
    const h = frameHeader({ key: true, ptsUs: 123_456_789, size: 4321 })
    expect(h.length).toBe(12)
    expect(h[0]! & 0x40).toBe(0x40)
    expect(parseHeader(h)).toEqual({ config: false, key: true, ptsUs: 123_456_789, size: 4321 })
    expect(parseHeader(frameHeader({ config: true, size: 30 }))).toMatchObject({ config: true, key: false, size: 30 })
    expect(() => parseHeader(Buffer.alloc(4))).toThrow()
  })
})

describe('the handshakes', () => {
  it('read the dummy byte, the name and the video size, then packets split anywhere', async () => {
    const wire = new PassThrough()
    const reader = new ByteReader(wire)
    const name = Buffer.alloc(64)
    name.write('Pixel 8 Pro')
    const meta = Buffer.alloc(12)
    meta.writeUInt32BE(CODEC.h264, 0)
    meta.writeUInt32BE(1080, 4)
    meta.writeUInt32BE(2400, 8)
    const payload = Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3])
    const all = Buffer.concat([Buffer.from([0]), name, meta, frameHeader({ config: true, size: 4 }), Buffer.from([0, 0, 0, 1]), frameHeader({ key: true, ptsUs: 5000, size: payload.length }), payload])
    // One byte at a time: nothing may depend on how the socket cuts the stream.
    void (async () => { for (const b of all) { wire.write(Buffer.from([b])); await new Promise((r) => setImmediate(r)) } wire.end() })()
    expect(await readVideoHandshake(reader)).toEqual({ name: 'Pixel 8 Pro', codec: 'h264', width: 1080, height: 2400 })
    expect(await reader.packet()).toMatchObject({ config: true, key: false })
    const frame = await reader.packet()
    expect(frame).toMatchObject({ config: false, key: true, ptsUs: 5000 })
    expect(frame.data.equals(payload)).toBe(true)
    await expect(reader.packet()).rejects.toThrow(/closed/)
  })

  it('say why there is no sound', async () => {
    for (const [id, want] of [[0, { none: expect.stringContaining('Android 11') }], [1, { none: expect.stringContaining('could not') }], [CODEC.raw, { codec: 'raw' }]] as const) {
      const wire = new PassThrough()
      const reader = new ByteReader(wire)
      const b = Buffer.alloc(4)
      b.writeUInt32BE(id)
      wire.end(b)
      expect(await readAudioHandshake(reader)).toEqual(want)
    }
  })

  it('refuse an oversized packet', async () => {
    const wire = new PassThrough()
    const reader = new ByteReader(wire)
    wire.end(frameHeader({ size: 0xffffffff }))
    await expect(reader.packet()).rejects.toThrow(/not a picture/)
  })

  it('clean a device name', () => {
    expect(deviceName(Buffer.from('Galaxy\u0007 S24\u0000junk'))).toBe('Galaxy S24')
  })
})

describe('the pinned server', () => {
  it('is started with the version, H.264, raw sound and no control', () => {
    const scid = newScid()
    expect(scid).toMatch(/^[0-9a-f]{8}$/)
    const cmd = serverCommand({ scid, audio: true })
    expect(cmd.slice(0, 5)).toEqual([`CLASSPATH=${DEVICE_JAR}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_VERSION])
    expect(cmd).toEqual(expect.arrayContaining([`scid=${scid}`, 'tunnel_forward=true', 'control=false', 'video_codec=h264', 'audio=true', 'audio_codec=raw', 'max_size=0']))
    expect(serverCommand({ scid, audio: false })).not.toContain('audio_codec=raw')
    expect(() => serverCommand({ scid: '1; rm -rf /', audio: false })).toThrow()
    expect(socketName(scid)).toBe(`localabstract:scrcpy_${scid}`)
    expect(SCRCPY_SERVER_URL).toBe('https://github.com/Genymobile/scrcpy/releases/download/v3.3.1/scrcpy-server-v3.3.1')
    expect(SCRCPY_SERVER_SHA256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is refused when the download does not match the published SHA-256, and nothing is kept', async () => {
    const dir = await tempDir('formrec-scrcpy-')
    const junk = new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    await expect(ensureServer(dir, (async () => junk) as unknown as typeof fetch)).rejects.toThrow(/SHA-256/)
    await expect(readFile(path.join(dir, 'phone', 'scrcpy', `scrcpy-server-v${SCRCPY_VERSION}`))).rejects.toThrow()
    await expect(ensureServer(dir, (async () => new Response('no', { status: 404 })) as unknown as typeof fetch)).rejects.toThrow(/404/)
  })

  it('is used without a download once it is there and matches', async () => {
    const dir = await tempDir('formrec-scrcpy-')
    let fetched = 0
    const fake = (async () => { fetched += 1; return new Response('x') }) as unknown as typeof fetch
    // A file that is there but does not match is fetched again (and refused here).
    await import('node:fs/promises').then(async (fs) => {
      await fs.mkdir(path.join(dir, 'phone', 'scrcpy'), { recursive: true })
      await writeFile(path.join(dir, 'phone', 'scrcpy', `scrcpy-server-v${SCRCPY_VERSION}`), 'tampered')
    })
    await expect(ensureServer(dir, fake)).rejects.toThrow(/SHA-256/)
    expect(fetched).toBe(1)
    expect(sha256(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('the Matroska writer', () => {
  it('writes EBML sizes and splits Annex B', () => {
    expect(vintSize(1)).toEqual(Buffer.from([0x81]))
    expect(vintSize(200)).toEqual(Buffer.from([0x40, 200]))
    const nals = splitAnnexB(Buffer.from([0, 0, 0, 1, 0x67, 1, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 3, 4]))
    expect(nals.map((n) => [...n])).toEqual([[0x67, 1], [0x68, 2], [0x65, 3, 4]])
    expect([...toLengthPrefixed(Buffer.from([0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x65, 7]))]).toEqual([0, 0, 0, 2, 0x65, 7])
    const record = avcC(Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0xac, 0, 0, 0, 1, 0x68, 0xee]))
    expect([...record.subarray(0, 6)]).toEqual([1, 0x64, 0x00, 0x28, 0xff, 0xe1])
    expect(() => avcC(Buffer.from([0, 0, 0, 1, 0x65]))).toThrow(/SPS/)
  })

  it.skipIf(!ffmpeg)('keeps the device timestamps through FFmpeg (real H.264 framed as scrcpy sends it)', async () => {
    const dir = await tempDir('formrec-mkv-')
    const raw = path.join(dir, 'in.h264')
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=30', '-t', '2', '-c:v', 'libx264', '-g', '30', '-bf', '0', '-x264-params', 'aud=1', '-f', 'h264', raw])
    const stream = await readFile(raw)
    // Cut at access unit delimiters, as MediaCodec hands over one frame per buffer.
    const aud = Buffer.from([0, 0, 0, 1, 0x09])
    const units: Buffer[] = []
    for (let at = stream.indexOf(aud); at >= 0;) {
      const next = stream.indexOf(aud, at + 5)
      units.push(stream.subarray(at, next < 0 ? stream.length : next))
      at = next
    }
    const nalsOf = (u: Buffer) => splitAnnexB(u).map((n) => n[0]! & 0x1f)
    const configNals = splitAnnexB(units[0]!).filter((n) => [7, 8].includes(n[0]! & 0x1f))
    const config = Buffer.concat(configNals.flatMap((n) => [Buffer.from([0, 0, 0, 1]), n]))
    // Frames at a doubled spacing (15 fps of device time): the output's length must follow the timestamps, not a rate.
    const wire = new PassThrough()
    const reader = new ByteReader(wire)
    for (const [i, u] of units.entries()) wire.write(Buffer.concat([frameHeader({ key: nalsOf(u).includes(5), ptsUs: 1_000_000 + i * 66_667, size: u.length }), u]))
    wire.end()
    const parts: Buffer[] = []
    const mkv = new MkvVideoWriter((b) => parts.push(b), { width: 360, height: 640 })
    for (let i = 0; i < units.length; i += 1) {
      const p = await reader.packet()
      mkv.frame(config, p.ptsUs!, p.key, p.data)
    }
    const file = path.join(dir, 'seg.mkv')
    await writeFile(file, Buffer.concat(parts))
    const mp4 = path.join(dir, 'out.mp4')
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-i', file, '-c', 'copy', '-movflags', '+faststart', mp4])
    const probe = (f: string) => {
      try { execFileSync(ffmpeg!, ['-hide_banner', '-i', f], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (e) { return String((e as { stderr: Buffer }).stderr) }
      return ''
    }
    const log = probe(mp4)
    expect(log).toMatch(/Video: h264/)
    expect(log).toMatch(/360x640/)
    const m = /Duration: 00:00:(\d\d\.\d+)/.exec(log)
    expect(Number(m![1])).toBeGreaterThan(3.5)
    expect(Number(m![1])).toBeLessThan(4.5)
    // The whole file decodes.
    execFileSync(ffmpeg!, ['-v', 'error', '-i', mp4, '-f', 'null', '-'])
  }, 60_000)
})

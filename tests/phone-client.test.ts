/**
 * The phone feature's browser logic that needs no browser: the QR encoder against known vectors (and decoded by
 * OpenCV when it is installed), the resumable upload through a connection that drops, and the small helpers.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { dataCodewords, encodeQr, finalCodewords, formatBits, penalty, phoneQrPath, reedSolomon, versionBits } from '../web/src/phone-qr.js'
import { codeFromHash, phoneAbilities, ResumableUpload, timer, type ChunkTransport, type UploadProgress } from '../web/src/phone-upload.js'
import { qrLink, spacedCode } from '../web/src/features/phone.js'
import { tempDir } from './helpers.js'

describe('the QR encoder', () => {
  it('matches the standard\'s worked vectors', () => {
    // "HELLO WORLD" 1-M data codewords and their error correction (thonky.com QR tutorial, ISO/IEC 18004 annex).
    expect(reedSolomon([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23])
    // Format strings for level M (ISO/IEC 18004 table C.1) and version 7's version string (annex D).
    expect(formatBits(0).toString(2).padStart(15, '0')).toBe('101010000010010')
    expect(formatBits(5).toString(2).padStart(15, '0')).toBe('100000011001110')
    expect(versionBits(7).toString(16)).toBe('7c94')
    expect(versionBits(10).toString(16)).toBe('a4d3')
    // Byte mode header, length, pad bytes 0xEC 0x11.
    expect(dataCodewords(new TextEncoder().encode('hi'), 1).slice(0, 5)).toEqual([0x40, 0x26, 0x86, 0x90, 0xec])
    expect(dataCodewords(new TextEncoder().encode('hi'), 1)).toHaveLength(16)
    // Version 8 interleaves two groups of blocks: 154 data and 88 correction codewords.
    expect(finalCodewords(new Array(154).fill(0), 8)).toHaveLength(242)
  })

  it('picks the smallest version and draws the fixed patterns', () => {
    const link = encodeQr('https://192.168.1.23:8771/phone/#pair=123456')
    // 45 bytes: more than version 3-M holds (42), so version 4.
    expect(link.version).toBe(4)
    expect(link.size).toBe(33)
    const m = link.modules
    // Finder corners, timing pattern, the alignment pattern's centre, and the dark module.
    for (const [x, y] of [[0, 0], [6, 0], [0, 6], [32, 0], [0, 32], [26, 26]]) expect(m[y]![x], `${x},${y}`).toBe(true)
    expect(m[1]![1]).toBe(false)
    expect(m[25]![25]).toBe(false)
    expect([8, 9, 10, 11, 12].map((x) => m[6]![x])).toEqual([true, false, true, false, true])
    expect(m[33 - 8]![8]).toBe(true)
    expect(encodeQr('x'.repeat(42)).version).toBe(3)
    expect(encodeQr('x').version).toBe(1)
    expect(encodeQr('x'.repeat(150)).version).toBe(8)
    expect(() => encodeQr('x'.repeat(400))).toThrow(/too long/)
    // The chosen mask has the lowest penalty of the eight.
    const scores = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => penalty(encodeQr('https://10.0.0.5:8771/phone/', k).modules))
    expect(penalty(encodeQr('https://10.0.0.5:8771/phone/').modules)).toBe(Math.min(...scores))
    expect(phoneQrPath({ version: 1, size: 3, mask: 0, modules: [[true, true, false], [false, false, false], [false, false, true]] }, 1)).toBe('M1 1h2v1h-2zM3 3h1v1h-1z')
  })

  it('decodes with an independent reader (OpenCV), when present', async () => {
    const probe = spawnSync('python3', ['-I', '-c', 'import cv2'], { stdio: 'ignore' })
    if (probe.status !== 0) return
    const dir = await tempDir('formrec-qr-')
    const texts = ['https://192.168.1.23:8771/phone/#pair=123456', 'https://[fd00::1]:8771/phone/', `https://10.0.0.5:8771/phone/#pair=000001&${'a'.repeat(120)}`]
    for (const [i, text] of texts.entries()) {
      const q = encodeQr(text)
      const scale = 6
      const n = (q.size + 8) * scale
      const px = Buffer.alloc(n * n, 255)
      q.modules.forEach((row, y) => row.forEach((dark, x) => {
        if (!dark) return
        for (let a = 0; a < scale; a += 1) px.fill(0, ((y + 4) * scale + a) * n + (x + 4) * scale, ((y + 4) * scale + a) * n + (x + 5) * scale)
      }))
      await writeFile(path.join(dir, `${i}.pgm`), Buffer.concat([Buffer.from(`P5 ${n} ${n} 255\n`), px]))
    }
    const out = execFileSync('python3', ['-I', '-c', 'import cv2,sys,json\nd=cv2.QRCodeDetector()\nprint(json.dumps([d.detectAndDecode(cv2.imread(f,0))[0] for f in sys.argv[1:]]))',
      ...texts.map((_t, i) => path.join(dir, `${i}.pgm`))], { encoding: 'utf8' })
    expect(JSON.parse(out)).toEqual(texts)
  })
})

/** A computer that stores chunks in order, and a network that can be cut. */
function fakeComputer() {
  const stored: number[] = []
  const net = { down: false, loseReplies: 0, ended: false }
  const transport: ChunkTransport = {
    async send(seq, blob) {
      if (net.down) throw new TypeError('Failed to fetch')
      if (seq > stored.length) return { failed: `expected chunk ${stored.length}`, retry: false, next: stored.length }
      if (seq === stored.length) stored.push(blob.size)
      if (net.loseReplies > 0) {
        net.loseReplies -= 1
        throw new TypeError('network connection was lost')
      }
      return { next: stored.length }
    },
    async stored() {
      if (net.down) throw new TypeError('Failed to fetch')
      return stored.length
    },
    async end() {
      if (net.down) throw new TypeError('Failed to fetch')
      net.ended = true
      return { next: stored.length }
    },
  }
  return { stored, net, transport }
}

describe('the resumable upload', () => {
  it('keeps chunks through a dropped connection and resumes where the computer stopped', async () => {
    const { stored, net, transport } = fakeComputer()
    const seen: UploadProgress[] = []
    let sleeps = 0
    const sleep = async () => {
      sleeps += 1
      if (sleeps === 3) net.down = false // the network comes back after a few tries
    }
    // These tests are about resuming, not the first chunk's size, so the first chunk is sent as it comes (0).
    const up = new ResumableUpload(transport, (p) => seen.push(p), sleep, undefined, 0)
    up.push(new Blob(['aaaa']))
    up.push(new Blob(['bb']))
    await up.finish(0).catch(() => undefined) // drain the first two
    expect(stored).toEqual([4, 2])
    net.ended = false
    const up2 = new ResumableUpload(transport, (p) => seen.push(p), sleep, undefined, 0)
    // A second track: the network drops after its first chunk.
    stored.length = 0
    up2.push(new Blob(['1']))
    await new Promise((r) => setTimeout(r, 0))
    net.down = true
    up2.push(new Blob(['22']))
    up2.push(new Blob(['333']))
    up2.push(new Blob([]))
    await up2.finish(1000)
    expect(stored).toEqual([1, 2, 3])
    expect(net.ended).toBe(true)
    expect(seen.some((p) => p.offline)).toBe(true)
    expect(up2.progress()).toEqual({ confirmed: 3, waiting: 0, bytes: 6, offline: false, ended: true })
  })

  it('does not send a chunk twice when a reply is lost', async () => {
    const { stored, net, transport } = fakeComputer()
    net.loseReplies = 2
    const up = new ResumableUpload(transport, () => undefined, async () => undefined, undefined, 0)
    for (const s of ['a', 'bb', 'ccc', 'dddd']) up.push(new Blob([s]))
    await up.finish(10)
    expect(stored).toEqual([1, 2, 3, 4])
    expect(up.progress().confirmed).toBe(4)
  })

  it('stops on a refusal that retrying cannot fix, and wakes early when the network returns', async () => {
    const refuse: ChunkTransport = {
      send: async () => ({ failed: 'a track must be WebM', retry: false }),
      stored: async () => 0,
      end: async () => ({ next: 0 }),
    }
    const up = new ResumableUpload(refuse, () => undefined, async () => undefined, undefined, 0)
    up.push(new Blob(['x']))
    await expect(up.finish(0)).rejects.toThrow(/WebM/)
    up.push(new Blob(['ignored after a fatal error']))
    expect(up.progress().waiting).toBe(1)

    const { stored, net, transport } = fakeComputer()
    net.down = true
    let woke = false
    const up2 = new ResumableUpload(transport, () => undefined, (_ms, signal) => new Promise((r) => signal.addEventListener('abort', () => { woke = true; r() }, { once: true })), undefined, 0)
    up2.push(new Blob(['x']))
    await new Promise((r) => setTimeout(r, 5))
    net.down = false
    up2.wake()
    await up2.finish(0)
    expect(woke).toBe(true)
    expect(stored).toEqual([1])
  })
})

describe('phone helpers', () => {
  it('reads the code from the QR fragment, formats time and codes, and knows what the browser offers', () => {
    expect(codeFromHash('#pair=123456')).toBe('123456')
    expect(codeFromHash('#x=1&pair=000042')).toBe('000042')
    expect(codeFromHash('#pair=12345')).toBe('')
    expect(codeFromHash('#pair=1234567')).toBe('')
    expect(timer(0)).toBe('0:00')
    expect(timer(65_400)).toBe('1:05')
    expect(timer(3_723_000)).toBe('1:02:03')
    expect(qrLink('https://a:1/phone/', '123456')).toBe('https://a:1/phone/#pair=123456')
    expect(qrLink('https://a:1/phone/')).toBe('https://a:1/phone/')
    expect(spacedCode('123456')).toBe('123 456')
    const fn = () => undefined
    // Android Chrome: camera and screen; iOS Safari: no getDisplayMedia.
    expect(phoneAbilities({ mediaDevices: { getUserMedia: fn, getDisplayMedia: fn } }, { isTypeSupported: (m) => m.startsWith('video/webm') })).toEqual({ camera: true, screen: true, webm: true })
    expect(phoneAbilities({ mediaDevices: { getUserMedia: fn } }, { isTypeSupported: (m) => m === 'video/mp4' })).toEqual({ camera: true, screen: false, webm: false })
    expect(phoneAbilities({}, undefined)).toEqual({ camera: false, screen: false, webm: false })
  })
})

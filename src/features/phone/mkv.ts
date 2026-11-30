/**
 * A small Matroska writer for one H.264 video track, so the pictures scrcpy sends keep the device's own timestamps
 * (a raw H.264 stream carries none, and FFmpeg's wall-clock option cannot stream-copy one). The packets arrive in
 * Annex B form (start codes); the config packet holds the SPS and PPS, which become the track's avcC CodecPrivate,
 * and every frame is written as length-prefixed NAL units in a SimpleBlock. Clusters start at key frames (or every
 * 20 s), timestamps in milliseconds from the first frame. The file is written as it goes with unknown sizes for the
 * Segment and each Cluster, which Matroska allows for live files, so a file cut short still reads up to its end.
 * FFmpeg then stream-copies it into the take's MP4 track. Pure byte building plus a sink; unit tested by parsing
 * the result back with FFmpeg when it is present (tests/phone-scrcpy.test.ts).
 */

/** An EBML variable-size integer for an element size. */
export function vintSize(n: number): Buffer {
  for (let len = 1; len <= 8; len += 1) {
    if (n < 2 ** (7 * len) - 1) {
      const out = Buffer.alloc(len)
      let v = n
      for (let i = len - 1; i >= 0; i -= 1) {
        out[i] = v & 0xff
        v = Math.floor(v / 256)
      }
      out[0]! |= 1 << (8 - len)
      return out
    }
  }
  throw new Error('EBML size too large')
}

const UNKNOWN = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])

function id(hex: number): Buffer {
  const bytes: number[] = []
  for (let v = hex; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff)
  return Buffer.from(bytes)
}

export function el(tag: number, body: Buffer): Buffer {
  return Buffer.concat([id(tag), vintSize(body.length), body])
}

function uint(tag: number, value: number): Buffer {
  const bytes: number[] = []
  let v = value
  do {
    bytes.unshift(v & 0xff)
    v = Math.floor(v / 256)
  } while (v > 0)
  return el(tag, Buffer.from(bytes))
}

const str = (tag: number, value: string): Buffer => el(tag, Buffer.from(value, 'utf8'))
function float(tag: number, value: number): Buffer {
  const b = Buffer.alloc(8)
  b.writeDoubleBE(value)
  return el(tag, b)
}

/** NAL units of an Annex B buffer (00 00 01 or 00 00 00 01 start codes), without the start codes. */
export function splitAnnexB(data: Buffer): Buffer[] {
  const starts: { at: number; len: number }[] = []
  for (let i = 0; i + 2 < data.length; i += 1) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) { starts.push({ at: i, len: 3 }); i += 2 }
      else if (data[i + 2] === 0 && data[i + 3] === 1) { starts.push({ at: i, len: 4 }); i += 3 }
    }
  }
  if (starts.length === 0) return data.length ? [data] : []
  const out: Buffer[] = []
  for (let k = 0; k < starts.length; k += 1) {
    const begin = starts[k]!.at + starts[k]!.len
    const end = k + 1 < starts.length ? starts[k + 1]!.at : data.length
    if (end > begin) out.push(data.subarray(begin, end))
  }
  return out
}

/** The avcC record (ISO 14496-15) from a config packet's SPS and PPS. */
export function avcC(config: Buffer): Buffer {
  const nals = splitAnnexB(config)
  const sps = nals.filter((n) => (n[0]! & 0x1f) === 7)
  const pps = nals.filter((n) => (n[0]! & 0x1f) === 8)
  if (!sps.length || !pps.length || sps[0]!.length < 4) throw new Error('the config packet has no SPS and PPS')
  const parts: Buffer[] = [Buffer.from([1, sps[0]![1]!, sps[0]![2]!, sps[0]![3]!, 0xff, 0xe0 | sps.length])]
  for (const s of sps) parts.push(u16(s.length), s)
  parts.push(Buffer.from([pps.length]))
  for (const p of pps) parts.push(u16(p.length), p)
  return Buffer.concat(parts)
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n)
  return b
}

/** Annex B to 4-byte length-prefixed NAL units; access unit delimiters are left out, parameter sets kept in band (a rotated phone sends new ones). */
export function toLengthPrefixed(data: Buffer): Buffer {
  const parts: Buffer[] = []
  for (const nal of splitAnnexB(data)) {
    const type = nal[0]! & 0x1f
    if (type === 9) continue
    const len = Buffer.alloc(4)
    len.writeUInt32BE(nal.length)
    parts.push(len, nal)
  }
  return Buffer.concat(parts)
}

export function header(config: Buffer, width: number, height: number): Buffer {
  const ebml = el(0x1a45dfa3, Buffer.concat([
    uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8), str(0x4282, 'matroska'), uint(0x4287, 4), uint(0x4285, 2),
  ]))
  const info = el(0x1549a966, Buffer.concat([uint(0x2ad7b1, 1_000_000), str(0x4d80, 'formrec'), str(0x5741, 'formrec'), float(0x4489, 0)]))
  const video = el(0xe0, Buffer.concat([uint(0xb0, width), uint(0xba, height)]))
  const track = el(0xae, Buffer.concat([uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 1), uint(0x9c, 0), str(0x86, 'V_MPEG4/ISO/AVC'), el(0x63a2, avcC(config)), video]))
  return Buffer.concat([ebml, id(0x18538067), UNKNOWN, info, el(0x1654ae6b, track)])
}

/** One video segment written as packets arrive. `write` receives the bytes in order. */
export class MkvVideoWriter {
  private started = false
  private firstUs = 0
  private clusterMs = -1
  private lastMs = -1

  constructor(private readonly write: (b: Buffer) => void, private readonly size: { width: number; height: number }) {}

  /** A frame with its PTS; the first one written must be a key frame (earlier ones are dropped). Returns whether it was written. */
  frame(config: Buffer, ptsUs: number, key: boolean, data: Buffer): boolean {
    if (!this.started) {
      if (!key) return false
      this.write(header(config, this.size.width, this.size.height))
      this.started = true
      this.firstUs = ptsUs
    }
    // Timestamps only go forward in a cluster's frame order; a frame from before the last one is placed just after it.
    const ms = Math.max(this.lastMs + (this.lastMs < 0 ? 1 : 0), Math.round((ptsUs - this.firstUs) / 1000))
    this.lastMs = ms
    if (this.clusterMs < 0 || key || ms - this.clusterMs > 20_000) {
      this.write(Buffer.concat([id(0x1f43b675), UNKNOWN, uint(0xe7, ms)]))
      this.clusterMs = ms
    }
    const payload = toLengthPrefixed(data)
    if (payload.length === 0) return false
    const block = Buffer.alloc(4)
    block[0] = 0x81
    block.writeInt16BE(ms - this.clusterMs, 1)
    block[3] = key ? 0x80 : 0
    this.write(el(0xa3, Buffer.concat([block, payload])))
    return true
  }

  get wrote(): boolean {
    return this.started
  }
}

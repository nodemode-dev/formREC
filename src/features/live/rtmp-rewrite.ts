/**
 * The part of RTMP that the key forwarder (keyforward.ts) needs, and no more: the bytes a publishing client sends
 * go in, the same bytes come out, except that the AMF0 command messages that name the destination are rewritten.
 * Pure: no sockets, no files.
 *
 * What is followed (Adobe, "Real-Time Messaging Protocol (RTMP) specification" 1.0, and the "AMF 0 File Format
 * Specification"; URLs in docs/parity/live.md):
 *  - 5.2 the handshake: C0 (1 byte), C1 (1536) and C2 (1536) pass through; the chunk stream starts after them.
 *  - 5.3.1.1 the chunk basic header (fmt and chunk stream id in 1, 2 or 3 bytes), 5.3.1.2 the four message header
 *    types (11, 7, 3 and 0 bytes), 5.3.1.3 the extended timestamp, 5.4.1 Set Chunk Size (type 1).
 *  - 7.1.1 command messages: type 20 (AMF0) and 17 (AMF3, whose body starts with a 0 byte and then holds AMF0).
 *  - 7.2.1.1 connect (its command object has `app` and `tcUrl`), 7.2.2.6 publish; releaseStream, FCPublish and
 *    FCUnpublish are what FFmpeg, OBS and the Flash Media Encoder send besides (not in the specification, same layout:
 *    name, transaction number, null, stream name).
 * Everything else (audio, video, data, control, commands that name nothing) is passed on byte for byte, as it arrives,
 * so media is never held back. A command message is held until it is whole, because it may be spread over chunks.
 * When a command is changed it is written again as chunks at the chunk size in force, with a full (type 0) header.
 * The receiver's header state for that chunk stream then differs from the sender's (a new length, another delta), so
 * every command that follows on that chunk stream is written in full too, until a message whose header says
 * everything itself (type 0 or 1) passes: a header of type 2 or 3 inherits the message type, so after a command it
 * is a command, and commands are the only messages held.
 */

/** C0 + C1 + C2 sent by the client. */
const HANDSHAKE_BYTES = 1 + 1536 + 1536
/** A command bigger than this is not one of ours: the connection is refused. */
const MAX_COMMAND = 64 * 1024
/** Commands that may be part way through on other chunk streams while one more begins (a real encoder has one). */
const MAX_HALF_HELD = 8
const EXT = 0xffffff

export class RtmpError extends Error {}

/* ---------- AMF0 ---------- */

type Amf =
  | { k: 'leaf'; marker: number; bytes: Buffer }
  | { k: 'str'; long: boolean; s: string }
  | { k: 'obj'; marker: number; head: Buffer; props: [string, Amf][] }
  | { k: 'sarr'; items: Amf[] }

const M = { number: 0, boolean: 1, string: 2, object: 3, null: 5, undefined: 6, ref: 7, ecma: 8, end: 9, strict: 10, date: 11, long: 12, unsupported: 13, xml: 15, typed: 16 } as const

function need(b: Buffer, pos: number, n: number): void {
  if (pos + n > b.length) throw new RtmpError('a command message ends inside a value')
}

function readKey(b: Buffer, pos: number): [string, number] {
  need(b, pos, 2)
  const n = b.readUInt16BE(pos)
  need(b, pos + 2, n)
  return [b.toString('utf8', pos + 2, pos + 2 + n), pos + 2 + n]
}

function readValue(b: Buffer, pos: number, depth: number): [Amf, number] {
  if (depth > 16) throw new RtmpError('a command message nests too deep')
  need(b, pos, 1)
  const marker = b[pos]!
  let p = pos + 1
  switch (marker) {
    case M.number: need(b, p, 8); return [{ k: 'leaf', marker, bytes: b.subarray(p, p + 8) }, p + 8]
    case M.boolean: need(b, p, 1); return [{ k: 'leaf', marker, bytes: b.subarray(p, p + 1) }, p + 1]
    case M.null:
    case M.undefined:
    case M.unsupported: return [{ k: 'leaf', marker, bytes: Buffer.alloc(0) }, p]
    case M.ref: need(b, p, 2); return [{ k: 'leaf', marker, bytes: b.subarray(p, p + 2) }, p + 2]
    case M.date: need(b, p, 10); return [{ k: 'leaf', marker, bytes: b.subarray(p, p + 10) }, p + 10]
    case M.string: {
      need(b, p, 2)
      const n = b.readUInt16BE(p)
      need(b, p + 2, n)
      return [{ k: 'str', long: false, s: b.toString('utf8', p + 2, p + 2 + n) }, p + 2 + n]
    }
    case M.long:
    case M.xml: {
      need(b, p, 4)
      const n = b.readUInt32BE(p)
      need(b, p + 4, n)
      if (marker === M.xml) return [{ k: 'leaf', marker, bytes: b.subarray(p, p + 4 + n) }, p + 4 + n]
      return [{ k: 'str', long: true, s: b.toString('utf8', p + 4, p + 4 + n) }, p + 4 + n]
    }
    case M.strict: {
      need(b, p, 4)
      const n = b.readUInt32BE(p)
      p += 4
      const items: Amf[] = []
      for (let i = 0; i < n; i += 1) {
        const [v, next] = readValue(b, p, depth + 1)
        items.push(v)
        p = next
      }
      return [{ k: 'sarr', items }, p]
    }
    case M.object:
    case M.ecma:
    case M.typed: {
      let headLen = 0
      if (marker === M.ecma) { need(b, p, 4); headLen = 4 }
      if (marker === M.typed) { need(b, p, 2); headLen = 2 + b.readUInt16BE(p); need(b, p, headLen) }
      const head = b.subarray(p, p + headLen)
      p += headLen
      const props: [string, Amf][] = []
      for (;;) {
        const [key, afterKey] = readKey(b, p)
        if (key === '' && b[afterKey] === M.end) return [{ k: 'obj', marker, head, props }, afterKey + 1]
        const [v, next] = readValue(b, afterKey, depth + 1)
        props.push([key, v])
        p = next
      }
    }
    default:
      throw new RtmpError(`an AMF0 value of type ${marker} cannot be forwarded`)
  }
}

function str(s: string, long = false): Buffer {
  const body = Buffer.from(s, 'utf8')
  if (!long && body.length > 0xffff) throw new RtmpError('a string is too long for AMF0')
  const head = Buffer.alloc(long ? 5 : 3)
  head[0] = long ? M.long : M.string
  if (long) head.writeUInt32BE(body.length, 1)
  else head.writeUInt16BE(body.length, 1)
  return Buffer.concat([head, body])
}

function writeValue(v: Amf): Buffer {
  switch (v.k) {
    case 'leaf': return Buffer.concat([Buffer.from([v.marker]), v.bytes])
    case 'str': return str(v.s, v.long || Buffer.byteLength(v.s) > 0xffff)
    case 'sarr': {
      const n = Buffer.alloc(5)
      n[0] = M.strict
      n.writeUInt32BE(v.items.length, 1)
      return Buffer.concat([n, ...v.items.map(writeValue)])
    }
    case 'obj': {
      const parts: Buffer[] = [Buffer.from([v.marker]), v.head]
      for (const [key, val] of v.props) {
        const k = Buffer.from(key, 'utf8')
        const len = Buffer.alloc(2)
        len.writeUInt16BE(k.length)
        parts.push(len, k, writeValue(val))
      }
      parts.push(Buffer.from([0, 0, M.end]))
      return Buffer.concat(parts)
    }
  }
}

function readAll(b: Buffer): Amf[] {
  const out: Amf[] = []
  let p = 0
  while (p < b.length) {
    const [v, next] = readValue(b, p, 0)
    out.push(v)
    p = next
  }
  return out
}

/* ---------- the rewrite ---------- */

export interface Swap {
  /** The stream name the local publisher uses (random, one use). */
  token: string
  /** The real stream name: the key as typed, with the ingest address's query when it has one. */
  name: string
  /** The real application, and the real `tcUrl` (scheme, host, port and application). */
  app: string
  tcUrl: string
}

/** Commands that carry the stream name as their fourth value (after the name, the transaction number and null). */
const NAMING = new Set(['releaseStream', 'FCPublish', 'FCUnpublish', 'publish'])

/** The AMF0 body of a command message with the real application and stream name, or the same bytes when it names nothing. */
export function rewriteCommand(body: Buffer, swap: Swap): Buffer {
  const values = readAll(body)
  const name = values[0]
  if (!name || name.k !== 'str') return body
  if (name.s === 'connect') {
    const obj = values[2]
    if (!obj || obj.k !== 'obj') return body
    for (const prop of obj.props) {
      if (prop[1].k !== 'str') continue
      if (prop[0] === 'app') prop[1] = { k: 'str', long: false, s: swap.app }
      else if (prop[0] === 'tcUrl') prop[1] = { k: 'str', long: false, s: swap.tcUrl }
    }
  } else if (NAMING.has(name.s)) {
    const streamName = values[3]
    if (!streamName || streamName.k !== 'str') throw new RtmpError(`${name.s} carries no stream name`)
    if (streamName.s !== swap.token) throw new RtmpError(`${name.s} names a stream that is not this connection's`)
    values[3] = { k: 'str', long: false, s: swap.name }
  } else {
    return body
  }
  return Buffer.concat(values.map(writeValue))
}

/* ---------- chunks ---------- */

interface Cs {
  /** The last timestamp or delta field of a type 0, 1 or 2 header (24 bits; 0xFFFFFF means an extended timestamp). */
  tsField: number
  tsAbs: number
  delta: number
  len: number
  type: number
  sid: number
  /** Payload bytes of the message in progress that have arrived. */
  got: number
  /** A command in progress: its payload and its chunks as they arrived. */
  held: boolean
  payload: Buffer[]
  raw: Buffer[]
  dirtyAtStart: boolean
  /** The receiver's header state for this chunk stream is not the sender's: the next header is written in full. */
  dirty: boolean
  seen: boolean
}

const fresh = (): Cs => ({ tsField: 0, tsAbs: 0, delta: 0, len: 0, type: 0, sid: 0, got: 0, held: false, payload: [], raw: [], dirtyAtStart: false, dirty: false, seen: false })

function basicHeader(fmt: number, csid: number): Buffer {
  if (csid < 64) return Buffer.from([(fmt << 6) | csid])
  if (csid < 320) return Buffer.from([fmt << 6, csid - 64])
  return Buffer.from([(fmt << 6) | 1, (csid - 64) & 255, (csid - 64) >> 8])
}

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}

const u24 = (n: number): Buffer => {
  const b = Buffer.alloc(3)
  b.writeUIntBE(n, 0, 3)
  return b
}

/** A message as chunks: a type 0 header, then type 3 headers (with the extended timestamp when the first has one). */
function encodeMessage(csid: number, ts: number, type: number, sid: number, payload: Buffer, chunkSize: number): Buffer[] {
  const out: Buffer[] = []
  const field = ts >= EXT ? EXT : ts
  const ext = ts >= EXT ? u32(ts) : Buffer.alloc(0)
  const sidLe = Buffer.alloc(4)
  sidLe.writeUInt32LE(sid >>> 0)
  out.push(Buffer.concat([basicHeader(0, csid), u24(field), u24(payload.length), Buffer.from([type]), sidLe, ext, payload.subarray(0, chunkSize)]))
  for (let at = chunkSize; at < payload.length; at += chunkSize) {
    out.push(Buffer.concat([basicHeader(3, csid), ext, payload.subarray(at, at + chunkSize)]))
  }
  return out
}

/** One connection's rewriter: `push` the client's bytes as they arrive, send on what it returns. */
export class KeySwap {
  private buf: Buffer = Buffer.alloc(0)
  private handshake = HANDSHAKE_BYTES
  private chunkSize = 128
  private readonly streams = new Map<number, Cs>()
  private named = 0

  constructor(private readonly swap: Swap) {}

  /** How many command messages were changed so far (connect, and each that names the stream). */
  get rewritten(): number {
    return this.named
  }

  push(data: Buffer): Buffer[] {
    const out: Buffer[] = []
    this.buf = this.buf.length === 0 ? data : Buffer.concat([this.buf, data])
    if (this.handshake > 0) {
      const n = Math.min(this.handshake, this.buf.length)
      if (n > 0) out.push(this.buf.subarray(0, n))
      this.buf = this.buf.subarray(n)
      this.handshake -= n
    }
    if (this.handshake === 0) while (this.chunk(out)) { /* one chunk at a time */ }
    return out
  }

  /** Takes one whole chunk off the front of the buffer; false when it has not all arrived. */
  private chunk(out: Buffer[]): boolean {
    const b = this.buf
    if (b.length < 1) return false
    const fmt = b[0]! >> 6
    let csid = b[0]! & 63
    let off = 1
    if (csid === 0) { if (b.length < 2) return false; csid = b[1]! + 64; off = 2 }
    else if (csid === 1) { if (b.length < 3) return false; csid = b[1]! + b[2]! * 256 + 64; off = 3 }
    const mh = [11, 7, 3, 0][fmt]!
    if (b.length < off + mh) return false
    const st = this.streams.get(csid) ?? fresh()
    let tsField = st.tsField
    let len = st.len
    let type = st.type
    let sid = st.sid
    if (fmt <= 2) tsField = b.readUIntBE(off, 3)
    if (fmt <= 1) { len = b.readUIntBE(off + 3, 3); type = b[off + 6]! }
    if (fmt === 0) sid = b.readUInt32LE(off + 7)
    const hasExt = tsField === EXT
    const hdr = off + mh + (hasExt ? 4 : 0)
    if (b.length < hdr) return false
    const starting = st.got === 0
    if (fmt < 3 && !starting) throw new RtmpError('a chunk stream began a message before the last one ended')
    if (fmt === 3 && starting && !st.seen) throw new RtmpError('a chunk stream began with a header that leans on none')
    const take = Math.min(this.chunkSize, len - st.got)
    if (b.length < hdr + take) return false

    const raw = b.subarray(0, hdr + take)
    const payload = b.subarray(hdr, hdr + take)
    this.buf = b.subarray(hdr + take)
    this.streams.set(csid, st)

    if (starting) {
      const value = hasExt ? b.readUInt32BE(off + mh) : tsField
      if (fmt === 0) { st.tsAbs = value; st.delta = value }
      else if (fmt < 3) { st.delta = value; st.tsAbs = (st.tsAbs + value) >>> 0 }
      else st.tsAbs = (st.tsAbs + st.delta) >>> 0
      st.held = type === 20 || type === 17 || type === 1
      if (st.held && len > MAX_COMMAND) throw new RtmpError('a command message is too big to be one')
      if (st.held && this.halfHeld(st) >= MAX_HALF_HELD) throw new RtmpError('too many command messages are half sent at once')
      st.payload = []
      st.raw = []
      st.dirtyAtStart = st.dirty
    }
    st.tsField = tsField
    st.len = len
    st.type = type
    st.sid = sid
    st.seen = true
    st.got += take
    const done = st.got === len

    if (!st.held) {
      // A header that leans on the old state (type 2 or 3) inherits the message type, so after a command it is a command
      // too and is held: here the header is a type 0 or 1 and says everything itself.
      out.push(raw)
      if (starting && st.dirty) st.dirty = false
    } else {
      st.payload.push(payload)
      st.raw.push(raw)
      if (done) this.finish(csid, st, out)
    }
    if (done) st.got = 0
    return true
  }

  /** How many other chunk streams have a command that has begun and not ended (each holds up to MAX_COMMAND bytes). */
  private halfHeld(except: Cs): number {
    let n = 0
    for (const s of this.streams.values()) if (s !== except && s.held && s.got > 0) n += 1
    return n
  }

  private finish(csid: number, st: Cs, out: Buffer[]): void {
    const body = Buffer.concat(st.payload)
    if (st.type === 1) {
      if (body.length !== 4) throw new RtmpError('a Set Chunk Size message is not 4 bytes')
      const size = body.readUInt32BE(0) & 0x7fffffff
      if (size < 1) throw new RtmpError('a chunk size of 0')
      this.chunkSize = size
    }
    if (st.type === 1) {
      out.push(...(st.dirtyAtStart ? encodeMessage(csid, st.tsAbs, st.type, st.sid, body, this.chunkSize) : st.raw))
      return
    }
    const amf3 = st.type === 17
    if (amf3 && body[0] !== 0) throw new RtmpError('an AMF3 command that is not in the AMF0 format')
    const inner = amf3 ? body.subarray(1) : body
    const changed = rewriteCommand(inner, this.swap)
    if (changed === inner && !st.dirtyAtStart) { out.push(...st.raw); return }
    if (changed !== inner) this.named += 1
    const next = amf3 ? Buffer.concat([Buffer.from([0]), changed]) : changed
    // The message is written again, so the chunk size here is the one the receiver has after the bytes before it.
    out.push(...encodeMessage(csid, st.tsAbs, st.type, st.sid, next, this.chunkSize))
    st.dirty = true
  }
}

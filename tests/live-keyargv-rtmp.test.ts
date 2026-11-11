/**
 * The RTMP rewriter on its own (src/features/live/rtmp-rewrite.ts), against an encoder and a decoder written in this
 * file from Adobe's RTMP specification 1.0 (5.2 handshake, 5.3.1 chunk headers, 5.4.1 Set Chunk Size, 7.1.1 commands)
 * and the AMF 0 specification: the output must decode, by the specification, to the same messages with only the
 * connect, releaseStream, FCPublish, publish and FCUnpublish names changed, whatever way the bytes arrive.
 */
import { describe, expect, it } from 'vitest'
import { KeySwap, RtmpError, rewriteCommand, type Swap } from '../src/features/live/rtmp-rewrite.js'

const TOKEN = 'f00dfeedf00dfeedf00dfeedf00dfeed'
const KEY = 'live_123456789_abcdefghijklmnopqrstuvwxyz'
const swap: Swap = { token: TOKEN, name: KEY, app: 'live2', tcUrl: 'rtmps://a.rtmps.example.com:443/live2' }

/* ---------- AMF0 builders (AMF 0 File Format Specification, 2.2 to 2.12) ---------- */
const num = (n: number): Buffer => { const b = Buffer.alloc(9); b[0] = 0; b.writeDoubleBE(n, 1); return b }
const text = (s: string): Buffer => { const v = Buffer.from(s); const h = Buffer.alloc(3); h[0] = 2; h.writeUInt16BE(v.length, 1); return Buffer.concat([h, v]) }
const nul = Buffer.from([5])
const key = (s: string): Buffer => { const v = Buffer.from(s); const h = Buffer.alloc(2); h.writeUInt16BE(v.length); return Buffer.concat([h, v]) }
const obj = (props: [string, Buffer][]): Buffer => Buffer.concat([Buffer.from([3]), ...props.flatMap(([k, v]) => [key(k), v]), Buffer.from([0, 0, 9])])
const cmd = (...values: Buffer[]): Buffer => Buffer.concat(values)

/** What FFmpeg sends (rtmpproto.c gen_connect, gen_release_stream, gen_fcpublish, gen_create_stream, gen_publish). */
const connect = (app: string, tcUrl: string): Buffer => cmd(text('connect'), num(1), obj([['app', text(app)], ['type', text('nonprivate')], ['flashVer', text('FMLE/3.0 (compatible; Lavf60.16.100)')], ['tcUrl', text(tcUrl)]]))
const named = (name: string, txn: number, stream: string, extra: Buffer[] = []): Buffer => cmd(text(name), num(txn), nul, text(stream), ...extra)
const createStream = (txn: number): Buffer => cmd(text('createStream'), num(txn), nul)

/* ---------- chunk encoder: the sender's side, with header compression as 5.3.1.2 allows ---------- */
interface Msg { csid: number; ts: number; type: number; sid: number; payload: Buffer }

const basic = (fmt: number, csid: number): Buffer => (csid < 64 ? Buffer.from([(fmt << 6) | csid]) : csid < 320 ? Buffer.from([fmt << 6, csid - 64]) : Buffer.from([(fmt << 6) | 1, (csid - 64) & 255, (csid - 64) >> 8]))
const be = (n: number, bytes: number): Buffer => { const b = Buffer.alloc(bytes); b.writeUIntBE(n, 0, bytes); return b }

class Sender {
  chunkSize = 128
  private prev = new Map<number, { ts: number; delta: number; len: number; type: number; sid: number }>()
  /** `fmt` forces a header type for the first chunk; otherwise the smallest the state allows. */
  send(m: Msg, fmt?: 0 | 1 | 2 | 3): Buffer {
    const p = this.prev.get(m.csid)
    let use = fmt
    if (use === undefined) {
      if (!p || p.sid !== m.sid || m.ts < p.ts) use = 0
      else if (p.len !== m.payload.length || p.type !== m.type) use = 1
      else use = m.ts - p.ts === p.delta ? 3 : 2
    }
    const delta = use === 0 ? m.ts : m.ts - p!.ts
    const field = delta >= 0xffffff ? 0xffffff : delta
    const ext = field === 0xffffff ? be(delta, 4) : Buffer.alloc(0)
    const sid = Buffer.alloc(4)
    sid.writeUInt32LE(m.sid)
    const header = use === 0 ? Buffer.concat([be(field, 3), be(m.payload.length, 3), Buffer.from([m.type]), sid])
      : use === 1 ? Buffer.concat([be(field, 3), be(m.payload.length, 3), Buffer.from([m.type])])
        : use === 2 ? be(field, 3) : Buffer.alloc(0)
    const out: Buffer[] = [Buffer.concat([basic(use, m.csid), header, ext, m.payload.subarray(0, this.chunkSize)])]
    for (let at = this.chunkSize; at < m.payload.length; at += this.chunkSize) out.push(Buffer.concat([basic(3, m.csid), ext, m.payload.subarray(at, at + this.chunkSize)]))
    this.prev.set(m.csid, { ts: m.ts, delta, len: m.payload.length, type: m.type, sid: m.sid })
    if (m.type === 1) this.chunkSize = m.payload.readUInt32BE(0)
    return Buffer.concat(out)
  }
}

/* ---------- chunk decoder: the receiver's side, state per chunk stream as the specification describes ---------- */
function decode(bytes: Buffer, skip: number): Msg[] {
  let at = skip
  let chunkSize = 128
  const state = new Map<number, { ts: number; delta: number; field: number; len: number; type: number; sid: number; got: Buffer[]; have: number }>()
  const out: Msg[] = []
  while (at < bytes.length) {
    const fmt = bytes[at]! >> 6
    let csid = bytes[at]! & 63
    at += 1
    if (csid === 0) { csid = bytes[at]! + 64; at += 1 } else if (csid === 1) { csid = bytes[at]! + bytes[at + 1]! * 256 + 64; at += 2 }
    const s = state.get(csid) ?? { ts: 0, delta: 0, field: 0, len: 0, type: 0, sid: 0, got: [], have: 0 }
    state.set(csid, s)
    if (fmt <= 2) { s.field = bytes.readUIntBE(at, 3); at += 3 }
    if (fmt <= 1) { s.len = bytes.readUIntBE(at, 3); s.type = bytes[at + 3]!; at += 4 }
    if (fmt === 0) { s.sid = bytes.readUInt32LE(at); at += 4 }
    let value = s.field
    if (s.field === 0xffffff) { value = bytes.readUInt32BE(at); at += 4 }
    if (s.have === 0) {
      if (fmt === 0) { s.ts = value; s.delta = value } else if (fmt <= 2) { s.delta = value; s.ts += value } else s.ts += s.delta
    }
    const take = Math.min(chunkSize, s.len - s.have)
    if (at + take > bytes.length) throw new Error('truncated chunk')
    s.got.push(bytes.subarray(at, at + take))
    s.have += take
    at += take
    if (s.have === s.len) {
      const payload = Buffer.concat(s.got)
      out.push({ csid, ts: s.ts, type: s.type, sid: s.sid, payload })
      if (s.type === 1) chunkSize = payload.readUInt32BE(0)
      s.got = []
      s.have = 0
    }
  }
  return out
}

const HANDSHAKE = Buffer.concat([Buffer.from([3]), Buffer.alloc(1536, 0xa1), Buffer.alloc(1536, 0xb2)])
const run = (input: Buffer, slices: (n: number) => number = () => input.length): Buffer => {
  const s = new KeySwap(swap)
  const out: Buffer[] = []
  for (let at = 0; at < input.length;) { const n = Math.max(1, slices(at)); out.push(...s.push(input.subarray(at, at + n))); at += n }
  return Buffer.concat(out)
}

/** The session FFmpeg opens, in the order and on the chunk streams it uses. */
function ffmpegSession(): { bytes: Buffer; msgs: Msg[] } {
  const c = new Sender()
  const msgs: Msg[] = [
    { csid: 3, ts: 0, type: 20, sid: 0, payload: connect('f', `rtmp://127.0.0.1:41999/f`) },
    { csid: 2, ts: 0, type: 5, sid: 0, payload: Buffer.from([0, 0x26, 0x25, 0xa0]) },
    { csid: 3, ts: 0, type: 20, sid: 0, payload: named('releaseStream', 2, TOKEN) },
    { csid: 3, ts: 0, type: 20, sid: 0, payload: named('FCPublish', 3, TOKEN) },
    { csid: 3, ts: 0, type: 20, sid: 0, payload: createStream(4) },
    { csid: 2, ts: 0, type: 1, sid: 0, payload: be(4096, 4) },
    { csid: 4, ts: 0, type: 20, sid: 1, payload: named('publish', 5, TOKEN, [text('live')]) },
    { csid: 6, ts: 0, type: 9, sid: 1, payload: Buffer.alloc(9000, 7) },
    { csid: 5, ts: 0, type: 8, sid: 1, payload: Buffer.alloc(300, 9) },
    { csid: 6, ts: 40, type: 9, sid: 1, payload: Buffer.alloc(5000, 8) },
    { csid: 5, ts: 23, type: 8, sid: 1, payload: Buffer.alloc(300, 9) },
    { csid: 3, ts: 40, type: 20, sid: 0, payload: named('FCUnpublish', 6, TOKEN) },
    { csid: 3, ts: 40, type: 20, sid: 0, payload: cmd(text('deleteStream'), num(7), nul, num(1)) },
  ]
  return { bytes: Buffer.concat([HANDSHAKE, ...msgs.map((m) => c.send(m))]), msgs }
}

const expectedFor = (msgs: Msg[]): Msg[] => msgs.map((m) => {
  if (m.type !== 20) return m
  return { ...m, payload: rewriteCommand(m.payload, swap) }
})

describe('the AMF0 commands', () => {
  it('replaces the application and tcUrl of connect and the stream name of the naming commands, and nothing else', () => {
    const c = rewriteCommand(connect('f', 'rtmp://127.0.0.1:41999/f'), swap)
    expect(c.equals(connect('live2', swap.tcUrl))).toBe(true)
    for (const n of ['releaseStream', 'FCPublish', 'FCUnpublish']) expect(rewriteCommand(named(n, 2, TOKEN), swap).equals(named(n, 2, KEY))).toBe(true)
    expect(rewriteCommand(named('publish', 5, TOKEN, [text('live')]), swap).equals(named('publish', 5, KEY, [text('live')]))).toBe(true)
    const same = cmd(text('createStream'), num(4), nul)
    expect(rewriteCommand(same, swap)).toBe(same)
  })

  it('keeps what it does not change, byte for byte: numbers, booleans, arrays, dates, nested objects and a long string', () => {
    const extra = [Buffer.from([1, 1]), Buffer.concat([Buffer.from([8, 0, 0, 0, 1]), key('x'), num(2.5), Buffer.from([0, 0, 9])]), Buffer.concat([Buffer.from([10, 0, 0, 0, 2]), num(1), nul]), Buffer.concat([Buffer.from([11]), Buffer.alloc(10, 3)]), obj([['inner', obj([['a', num(1)]])]]), Buffer.concat([Buffer.from([12, 0, 0, 0, 3]), Buffer.from('abc')]), Buffer.from([6]), Buffer.from([13])]
    const withExtra = cmd(text('publish'), num(5), nul, text(TOKEN), ...extra)
    expect(rewriteCommand(withExtra, swap).equals(cmd(text('publish'), num(5), nul, text(KEY), ...extra))).toBe(true)
  })

  it('refuses a stream name that is not the token, a command without one, and values it cannot follow', () => {
    expect(() => rewriteCommand(named('publish', 5, 'someone-elses'), swap)).toThrow(RtmpError)
    expect(() => rewriteCommand(cmd(text('publish'), num(5), nul), swap)).toThrow(RtmpError)
    expect(() => rewriteCommand(cmd(text('publish'), num(5), nul, Buffer.from([0x11, 0])), swap)).toThrow(RtmpError)
    expect(() => rewriteCommand(cmd(text('publish'), num(5), nul, Buffer.from([2, 0, 9, 65])), swap)).toThrow(RtmpError)
  })

  it('gives the key as typed, with a query and non-ASCII characters', () => {
    const odd: Swap = { ...swap, name: 'FB-1-0?s_bl=1&s_psm=1&s_sc=xé' }
    expect(rewriteCommand(named('publish', 5, TOKEN), odd).equals(named('publish', 5, odd.name))).toBe(true)
  })
})

describe('the chunk stream', () => {
  it('decodes, by the specification, to the same messages with only the names changed, and the key is in the output once the token is gone', () => {
    const { bytes, msgs } = ffmpegSession()
    const out = run(bytes)
    expect(out.subarray(0, HANDSHAKE.length).equals(HANDSHAKE)).toBe(true)
    expect(decode(out, HANDSHAKE.length)).toEqual(expectedFor(msgs))
    expect(out.includes(Buffer.from(TOKEN))).toBe(false)
    expect(out.includes(Buffer.from(KEY))).toBe(true)
    expect(decode(bytes, HANDSHAKE.length)).toEqual(msgs)
  })

  it('gives the same bytes however they arrive: one at a time, in odd pieces, all at once', () => {
    const { bytes } = ffmpegSession()
    const whole = run(bytes)
    expect(run(bytes, () => 1).equals(whole)).toBe(true)
    let seed = 7
    const random = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return 1 + (seed % 700) }
    expect(run(bytes, random).equals(whole)).toBe(true)
  })

  it('passes media and control bytes untouched', () => {
    const c = new Sender()
    const media = [
      { csid: 2, ts: 0, type: 1, sid: 0, payload: be(200, 4) },
      { csid: 6, ts: 0, type: 9, sid: 1, payload: Buffer.alloc(1000, 1) },
      { csid: 6, ts: 33, type: 9, sid: 1, payload: Buffer.alloc(1000, 2) },
      { csid: 6, ts: 66, type: 9, sid: 1, payload: Buffer.alloc(1000, 3) },
      { csid: 5, ts: 0x1000000, type: 8, sid: 1, payload: Buffer.alloc(450, 4) },
      { csid: 5, ts: 0x1000017, type: 8, sid: 1, payload: Buffer.alloc(450, 5) },
      { csid: 70, ts: 5, type: 18, sid: 1, payload: Buffer.alloc(40, 6) },
      { csid: 400, ts: 5, type: 18, sid: 1, payload: Buffer.alloc(40, 6) },
      { csid: 6, ts: 99, type: 9, sid: 1, payload: Buffer.alloc(0) },
    ]
    const input = Buffer.concat([HANDSHAKE, ...media.map((m) => c.send(m))])
    expect(run(input).equals(input)).toBe(true)
    expect(decode(input, HANDSHAKE.length)).toEqual(media)
  })

  it('writes a changed command again at the chunk size in force, with the extended timestamp when it needs one', () => {
    const c = new Sender()
    const long = connect('f', `rtmp://127.0.0.1:41999/f?${'q'.repeat(300)}`)
    const msgs: Msg[] = [
      { csid: 3, ts: 0x01000000, type: 20, sid: 0, payload: long },
      { csid: 2, ts: 0x01000000, type: 1, sid: 0, payload: be(64, 4) },
      { csid: 3, ts: 0x01000000, type: 20, sid: 0, payload: named('releaseStream', 2, TOKEN) },
      { csid: 3, ts: 0x01000000, type: 20, sid: 0, payload: named('publish', 5, TOKEN, [text('live'), text('x'.repeat(200))]) },
    ]
    const out = run(Buffer.concat([HANDSHAKE, ...msgs.map((m) => c.send(m))]))
    expect(decode(out, HANDSHAKE.length)).toEqual(expectedFor(msgs))
    expect(decode(out, HANDSHAKE.length)[0]!.payload.length).toBeGreaterThan(128)
  })

  it('keeps the next header on a chunk stream right after a command grew or shrank, for every header type it can lean on', () => {
    for (const lean of [1, 2, 3] as const) {
      const c = new Sender()
      const same = named('FCPublish', 3, TOKEN)
      const second = Buffer.concat([text('FCPublisX'), num(3), nul, text('y'.repeat(TOKEN.length))])
      expect(second.length).toBe(same.length)
      const ts = lean === 3 ? [10, 20, 30, 50] : [10, 15, 25, 50]
      const msgs: Msg[] = [
        { csid: 3, ts: ts[0]!, type: 20, sid: 0, payload: same },
        { csid: 3, ts: ts[1]!, type: 20, sid: 0, payload: second },
        { csid: 3, ts: ts[2]!, type: 20, sid: 0, payload: second },
        { csid: 3, ts: ts[3]!, type: 1, sid: 0, payload: be(4096, 4) },
      ]
      const input = Buffer.concat([HANDSHAKE, c.send(msgs[0]!, 0), c.send(msgs[1]!, lean), c.send(msgs[2]!, lean), c.send(msgs[3]!)])
      const out = run(input)
      const decoded = decode(out, HANDSHAKE.length)
      expect(decoded, `lean ${lean}`).toEqual(expectedFor(msgs))
      expect(decoded[1]!.payload.equals(second)).toBe(true)
    }
  })

  it('rewrites an AMF3 command (type 17: a 0 byte, then AMF0)', () => {
    const c = new Sender()
    const msgs: Msg[] = [{ csid: 3, ts: 0, type: 17, sid: 0, payload: Buffer.concat([Buffer.from([0]), named('publish', 5, TOKEN, [text('live')])]) }]
    const out = run(Buffer.concat([HANDSHAKE, ...msgs.map((m) => c.send(m))]))
    expect(decode(out, HANDSHAKE.length)[0]!.payload.equals(Buffer.concat([Buffer.from([0]), named('publish', 5, KEY, [text('live')])]))).toBe(true)
  })

  it('refuses a stream that is broken or is not a publisher of this connection', () => {
    const c = new Sender()
    const wrong = Buffer.concat([HANDSHAKE, c.send({ csid: 3, ts: 0, type: 20, sid: 0, payload: named('FCPublish', 3, 'not-the-token') })])
    expect(() => run(wrong)).toThrow(/not this connection/)
    expect(() => run(Buffer.concat([HANDSHAKE, Buffer.from([0xc3, 1, 2, 3])]))).toThrow(/leans on none/)
    const huge = Buffer.concat([HANDSHAKE, new Sender().send({ csid: 3, ts: 0, type: 20, sid: 0, payload: Buffer.alloc(70_000, 2) })])
    expect(() => run(huge)).toThrow(/too big/)
    const early = new Sender()
    const twice = Buffer.concat([HANDSHAKE, early.send({ csid: 3, ts: 0, type: 20, sid: 0, payload: Buffer.alloc(300, 2) }).subarray(0, 140), early.send({ csid: 3, ts: 0, type: 20, sid: 0, payload: Buffer.alloc(20, 2) }, 0)])
    expect(() => run(twice)).toThrow(/before the last one ended/)
    const zero = Buffer.concat([HANDSHAKE, new Sender().send({ csid: 2, ts: 0, type: 1, sid: 0, payload: be(0, 4) })])
    expect(() => run(zero)).toThrow(/chunk size of 0/)
  })
})

/**
 * Closing the hole a pause leaves in a live WebM. The native display feed pauses FFmpeg (SIGSTOP) so a paused take
 * costs no CPU, but x11grab stamps frames with the wall clock, so the frame after a resume is stamped a pause later
 * than the one before it. A browser's MediaRecorder track has no such hole (its clock stops while paused), and the
 * studio's timeline assumes that, so this subtracts the hole from every later timestamp as the bytes go by.
 *
 * It works on FFmpeg's WebM to a pipe: a header, a Segment of unknown size, then Clusters of known size, each
 * starting with a Timecode and holding SimpleBlocks whose first bytes are the track number and a signed 16 bit time
 * relative to the Cluster. Only those timestamp fields are rewritten in place (never a length), so every size, every
 * offset and the stream's meaning are unchanged. A hole is the jump between two frames after `expectHole(ms)` was
 * told a pause of about that length just ended; a jump of a different size is left alone. Anything this parser does not
 * recognise (a Cluster of unknown size, for example) turns the rest of the stream into a plain pass-through and is
 * reported in `problem`, so the track is still a valid recording, with its hole.
 */

const EBML = 0x1a45dfa3
const SEGMENT = 0x18538067
const CLUSTER = 0x1f43b675
const TIMECODE = 0xe7
const SIMPLE_BLOCK = 0xa3
const BLOCK_GROUP = 0xa0
const BLOCK = 0xa1

interface Head { id: number; idLen: number; size: number | null; sizeLen: number }

/** An EBML element header at `at`: its id, its size (null when unknown) and their lengths. */
function readHead(buf: Buffer, at: number): Head | 'more' | 'bad' {
  if (at >= buf.length) return 'more'
  const first = buf[at]!
  const idLen = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0
  if (idLen === 0) return 'bad'
  if (at + idLen >= buf.length) return 'more'
  let id = 0
  for (let i = 0; i < idLen; i += 1) id = id * 256 + buf[at + i]!
  const s0 = buf[at + idLen]!
  let sizeLen = 1
  while (sizeLen <= 8 && !(s0 & (0x100 >> sizeLen))) sizeLen += 1
  if (sizeLen > 8) return 'bad'
  if (at + idLen + sizeLen > buf.length) return 'more'
  let size = s0 & (0xff >> sizeLen)
  let allOnes = size === 0xff >> sizeLen
  for (let i = 1; i < sizeLen; i += 1) {
    const b = buf[at + idLen + i]!
    size = size * 256 + b
    if (b !== 0xff) allOnes = false
  }
  return { id, idLen, size: allOnes ? null : size, sizeLen }
}

/** Length of the track number (a size-style number) that starts a block. */
const trackNumberLength = (first: number): number => (first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0)

/** FFmpeg's 200 ms clusters are far smaller; an element claiming more is not held in memory waiting for its end. */
const MAX_ELEMENT = 64 * 1024 * 1024

type Phase ='ebml' | 'segment' | 'body' | 'raw'

export class HoleCollapser {
  private pending: Buffer = Buffer.alloc(0)
  private phase: Phase = 'ebml'
  private lastRaw: number | undefined
  private shift = 0
  private readonly holes: number[] = []
  /** Holes closed so far, in ms. */
  readonly closed: number[] = []
  /** Why the rest of the stream is passed through unchanged; empty while all is well. */
  problem = ''

  constructor(private readonly frameMs = 33) {}

  /** A pause of about `ms` just ended: the next jump of that size between two frames is the hole. */
  expectHole(ms: number): void {
    if (ms >= 150) this.holes.push(ms)
  }

  /** Feed bytes; returns the bytes that can be written now (whole elements only). */
  push(chunk: Buffer): Buffer {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
    const out: Buffer[] = []
    for (;;) {
      if (this.phase === 'raw') {
        out.push(this.pending)
        this.pending = Buffer.alloc(0)
        break
      }
      const head = readHead(this.pending, 0)
      if (head === 'more') break
      if (head === 'bad') {
        this.fail('an element header could not be read')
        continue
      }
      const headLen = head.idLen + head.sizeLen
      if (this.phase === 'ebml' && head.id !== EBML) {
        this.fail('the stream does not start with an EBML header')
        continue
      }
      if (this.phase === 'segment') {
        if (head.id !== SEGMENT) {
          this.fail('the stream has no Segment')
          continue
        }
        out.push(this.pending.subarray(0, headLen))
        this.pending = this.pending.subarray(headLen)
        this.phase = 'body'
        continue
      }
      if (head.size === null) {
        this.fail(`an element of unknown size (${head.id.toString(16)})`)
        continue
      }
      const total = headLen + head.size
      if (head.size > MAX_ELEMENT) {
        this.fail(`an element is too large (${head.size} bytes)`)
        continue
      }
      if (this.pending.length < total) break
      const element = Buffer.from(this.pending.subarray(0, total))
      this.pending = this.pending.subarray(total)
      if (this.phase === 'ebml') this.phase = 'segment'
      else if (head.id === CLUSTER) {
        this.cluster(element, headLen)
      }
      out.push(element)
    }
    return Buffer.concat(out)
  }

  /** The end of the stream: whatever was held back. */
  flush(): Buffer {
    const rest = this.pending
    this.pending = Buffer.alloc(0)
    return rest
  }

  private fail(why: string): void {
    this.problem = `pause holes are not closed from here on: ${why}`
    this.phase = 'raw'
  }

  // Rewrites one whole Cluster in place: its Timecode, then each block's relative time, with the shift in force there.
  private cluster(el: Buffer, headLen: number): void {
    let tcAt = -1
    let tcLen = 0
    let tc = 0
    const blocks: { at: number; raw: number }[] = []
    for (let at = headLen; at < el.length;) {
      const h = readHead(el, at)
      if (h === 'more' || h === 'bad' || h.size === null) return
      const start = at + h.idLen + h.sizeLen
      if (h.id === TIMECODE) {
        tcAt = start
        tcLen = h.size
        tc = 0
        for (let i = 0; i < h.size; i += 1) tc = tc * 256 + el[start + i]!
      } else if (h.id === SIMPLE_BLOCK || h.id === BLOCK_GROUP) {
        const blockAt = h.id === SIMPLE_BLOCK ? start : this.blockInGroup(el, start, start + h.size)
        const trackLen = blockAt >= 0 ? trackNumberLength(el[blockAt]!) : 0
        if (trackLen > 0 && blockAt + trackLen + 2 <= el.length) blocks.push({ at: blockAt + trackLen, raw: tc + el.readInt16BE(blockAt + trackLen) })
      }
      at = start + h.size
    }
    if (tcAt < 0 || blocks.length === 0) return
    const shifts: number[] = []
    for (const block of blocks) {
      if (this.lastRaw !== undefined && this.holes.length) this.settle(block.raw - this.lastRaw)
      this.lastRaw = block.raw
      shifts.push(this.shift)
    }
    // The Cluster starts where its first block now does, so a hole closed right at its start leaves no negative time.
    const newTc = Math.max(0, tc - shifts[0]!)
    let rest = newTc
    for (let i = tcLen - 1; i >= 0; i -= 1) {
      el[tcAt + i] = rest % 256
      rest = Math.floor(rest / 256)
    }
    blocks.forEach((block, i) => el.writeInt16BE(Math.max(-32768, Math.min(32767, block.raw - shifts[i]! - newTc)), block.at))
  }

  /** `gap` ms passed between two frames: if a pause is waiting and the gap is its size, close it. */
  private settle(gap: number): void {
    const want = this.holes[0]!
    if (gap >= want * 0.8 && gap <= want + 600) {
      this.holes.shift()
      const cut = Math.max(0, gap - this.frameMs)
      this.shift += cut
      this.closed.push(cut)
    }
  }

  private blockInGroup(el: Buffer, from: number, to: number): number {
    for (let at = from; at < to;) {
      const h = readHead(el, at)
      if (h === 'more' || h === 'bad' || h.size === null) return -1
      const start = at + h.idLen + h.sizeLen
      if (h.id === BLOCK) return start
      at = start + h.size
    }
    return -1
  }
}

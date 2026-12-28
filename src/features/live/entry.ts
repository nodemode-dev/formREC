/**
 * Where a feed that begins in the middle of a take starts reading each track: after a pause, after the composing FFmpeg
 * stopped, or when a stream is started late. Every track begins at one moment of the take, a little behind the newest
 * sound and picture on disk. Cutting each file at its next cluster does not give that: a browser starts the clusters of
 * two tracks at different moments, seconds apart, and those of a still picture up to half a minute apart, not always
 * with a key frame. So the sound begins at its first block from that moment on, and the picture at the last key frame
 * before it, with every frame up to the moment given the moment as its time: FFmpeg decodes them at once and shows the
 * last. An MP4 track is cut at its fragments, and the sound follows where the picture could begin.
 */
import { open, type FileHandle } from 'node:fs/promises'
import type { SessionTrack } from '../../model/session.js'
import { clusterAt, initSegment } from './compose.js'

/** The recorders send a chunk every two seconds: with less than that in hand the feed would run dry between two. */
const CUSHION_MS = 2000
/** Nothing waits for a track that fell this far behind the others and is not written to: a still screen, a device that is gone. */
const QUIET_MS = 5000
const HEAD = 256 * 1024
const WINDOWS = [1, 8, 64].map((mb) => mb * 1024 * 1024)

/** What a pipe gets: `lead`, then the track's file from byte `at` on. `ms` is the take's time of the first of it. */
export interface Entry {
  lead: Buffer
  at: number
  ms: number
}

/** A block of WebM or a fragment of MP4, on the track's own clock. */
interface Piece {
  at: number
  end: number
  ms: number
  key: boolean
  /** WebM: the time of its cluster, and where in the file the block's own 16-bit time, counted from that, is. */
  cluster: number
  clock: number
}

const CLUSTER = 0x1f43b675
const TIMECODE = 0xe7
const CRC = 0xbf
const SIMPLE_BLOCK = 0xa3
const BLOCK_GROUP = 0xa0
const BLOCK = 0xa1
const REFERENCE = 0xfb

function uint(data: Buffer, at: number, length: number): number {
  let value = 0
  for (let i = 0; i < length; i += 1) value = value * 256 + data[at + i]!
  return value
}

/** How many bytes the EBML number at `at` takes; more than 8 when it is none. */
const widthAt = (data: Buffer, at: number): number => Math.clz32(data[at] ?? 0) - 23

/** The elements between two places in `data` that are there whole. */
function* elements(data: Buffer, from: number, to: number): Generator<{ id: number; at: number; body: number; end: number }> {
  let at = from
  while (at < to) {
    const idWidth = widthAt(data, at)
    const sizeWidth = widthAt(data, at + idWidth)
    const body = at + idWidth + sizeWidth
    if (idWidth > 4 || sizeWidth > 8 || body > to) return
    const id = uint(data, at, idWidth)
    // A browser's cluster has no size of its own: it is stepped into, and the next one ends it.
    const end = id === CLUSTER ? body : body + (data[at + idWidth]! & (0xff >> sizeWidth)) * 256 ** (sizeWidth - 1) + uint(data, at + idWidth + 1, sizeWidth - 1)
    if (end > to) return
    yield { id, at, body, end }
    at = end
  }
}

/** The whole blocks of WebM bytes that begin with a cluster at byte `base` of the file. */
function blocks(data: Buffer, base: number): Piece[] {
  const found: Piece[] = []
  let cluster = 0
  const add = (at: number, end: number, clock: number, key: boolean): void => {
    found.push({ at: base + at, end: base + end, ms: cluster + data.readInt16BE(clock), key, cluster, clock: base + clock })
  }
  for (const e of elements(data, 0, data.length)) {
    if (e.id === TIMECODE) cluster = uint(data, e.body, e.end - e.body)
    else if (e.id === SIMPLE_BLOCK) {
      const clock = e.body + widthAt(data, e.body)
      add(e.at, e.end, clock, (data[clock + 2]! & 0x80) !== 0)
    } else if (e.id === BLOCK_GROUP) {
      const inside = [...elements(data, e.body, e.end)]
      const block = inside.find((x) => x.id === BLOCK)
      if (block) add(e.at, e.end, block.body + widthAt(data, block.body), !inside.some((x) => x.id === REFERENCE))
    }
  }
  return found
}

/** The first cluster in `data`: its id, a size, then its time (or a checksum before it). */
function firstCluster(data: Buffer): number {
  for (let from = 0; ;) {
    const found = clusterAt(data.subarray(from))
    if (found < 0) return -1
    const at = from + found
    const next = data[at + 4 + widthAt(data, at + 4)]
    if (next === TIMECODE || next === CRC) return at
    from = at + 4
  }
}

/** The whole fragments of MP4 bytes that begin at byte `base` of the file. `scale` is the track's clock per second. */
function fragments(data: Buffer, base: number, scale: number): Piece[] {
  const found: Piece[] = []
  for (let from = 0; ;) {
    const next = clusterAt(data.subarray(from), 'mp4')
    if (next < 0) return found
    const at = from + next
    const end = at + Math.max(8, data.readUInt32BE(at))
    if (end > data.length) return found
    const moof = data.subarray(at, end)
    const time = moof.indexOf('tfdt')
    if (time > 0) {
      const ticks = moof[time + 4] === 1 ? Number(moof.readBigUInt64BE(time + 8)) : moof.readUInt32BE(time + 8)
      found.push({ at: base + at, end: base + end, ms: (ticks * 1000) / scale, key: startsWithKey(moof), cluster: 0, clock: 0 })
    }
    from = end
  }
}

/** Whether a fragment's first sample stands on its own: by the flags its run gives it, or the fragment's default. */
function startsWithKey(moof: Buffer): boolean {
  const run = moof.indexOf('trun')
  const head = moof.indexOf('tfhd')
  if (run < 0 || head < 0) return true
  const has = moof.readUInt32BE(run + 4)
  const defaults = moof.readUInt32BE(head + 4)
  const skip = (flags: number, sizes: [flag: number, bytes: number][]): number => sizes.reduce((n, [flag, bytes]) => n + (flags & flag ? bytes : 0), 0)
  const samples = run + 12 + skip(has, [[0x1, 4]])
  const at = has & 0x4 ? samples
    : has & 0x400 ? samples + skip(has, [[0x100, 4], [0x200, 4]])
      : defaults & 0x20 ? head + 12 + skip(defaults, [[0x1, 8], [0x2, 4], [0x8, 4], [0x10, 4]])
        : moof.length
  return at + 4 > moof.length || (moof.readUInt32BE(at) & 0x10000) === 0
}

/** The clock of an MP4 track, in ticks per second. */
function mp4Scale(init: Buffer): number {
  const at = init.indexOf('mdhd')
  return at < 0 ? 1000 : init.readUInt32BE(at + (init[at + 4] === 1 ? 24 : 16)) || 1000
}

/** The start of a cluster of no set size, at a time of the track's clock. */
function clusterHead(ms: number): Buffer {
  const head = Buffer.from('1f43b67501ffffffffffffffe7880000000000000000', 'hex')
  head.writeBigUInt64BE(BigInt(ms), 14)
  return head
}

async function readAt(handle: FileHandle, at: number, length: number): Promise<Buffer> {
  const data = Buffer.alloc(length)
  let got = 0
  while (got < length) {
    const { bytesRead } = await handle.read(data, got, length - got, at + got)
    if (bytesRead === 0) break
    got += bytesRead
  }
  return data.subarray(0, got)
}

/** One track's file, read from its end backwards as far as needed. */
class Tail {
  private readonly offset: number

  private constructor(readonly track: SessionTrack, private readonly handle: FileHandle, private readonly size: number, readonly written: number, private readonly init: Buffer) {
    this.offset = Math.max(0, track.takeOffsetMs ?? 0)
  }

  static async open(track: SessionTrack, file: string): Promise<Tail | undefined> {
    const handle = await open(file, 'r')
    const { size, mtimeMs } = await handle.stat()
    const init = initSegment(await readAt(handle, 0, Math.min(size, HEAD)), track.format)
    if (init) return new Tail(track, handle, size, mtimeMs, Buffer.from(init))
    await handle.close()
    return undefined
  }

  close(): Promise<void> {
    return this.handle.close()
  }

  /** The newest pieces of the file, back to where `enough` holds or as far as a window reaches. */
  private async pieces(enough: (pieces: Piece[]) => boolean): Promise<{ pieces: Piece[]; data: Buffer; base: number }> {
    for (let i = 0; ; i += 1) {
      const base = Math.max(this.init.length, this.size - WINDOWS[i]!)
      const data = await readAt(this.handle, base, this.size - base)
      const at = this.track.format === 'mp4' ? 0 : firstCluster(data)
      const pieces = at < 0 ? [] : this.track.format === 'mp4' ? fragments(data, base, mp4Scale(this.init)) : blocks(data.subarray(at), base + at)
      if (enough(pieces) || base === this.init.length || i === WINDOWS.length - 1) return { pieces, data, base }
    }
  }

  /** The take's time of the newest piece in the file. */
  async newest(): Promise<number | undefined> {
    const last = (await this.pieces((p) => p.length > 0)).pieces.at(-1)
    return last && this.offset + last.ms
  }

  /** The sound from its first piece at or after a moment of the take. */
  async sound(from: number): Promise<Entry | undefined> {
    const t = from - this.offset
    const { pieces } = await this.pieces((p) => p.length > 0 && p[0]!.ms <= t)
    const first = pieces.find((p) => p.ms >= t)
    return first && this.startingAt(first)
  }

  /** The picture that a moment of the take shows, and all that follows it. */
  async picture(from: number): Promise<Entry | undefined> {
    const t = from - this.offset
    const { pieces, data, base } = await this.pieces((p) => p.some((x) => x.key && x.ms <= t))
    const key = pieces.findLastIndex((p) => p.key && p.ms <= t)
    const first = key < 0 ? pieces.find((p) => p.key) : pieces[key]
    if (!first) return undefined
    if (key < 0 || this.track.format === 'mp4') return this.startingAt(first)
    const passed = pieces.slice(key).filter((p) => p.ms <= t)
    const last = passed.at(-1)!
    const frames = passed.map((p) => {
      const frame = Buffer.from(data.subarray(p.at - base, p.end - base))
      frame.writeInt16BE(0, p.clock - p.at)
      return frame
    })
    return { lead: Buffer.concat([this.init, clusterHead(Math.round(t)), ...frames, clusterHead(last.cluster)]), at: last.end, ms: from }
  }

  private startingAt(first: Piece): Entry {
    const lead = this.track.format === 'mp4' ? this.init : Buffer.concat([this.init, clusterHead(first.cluster)])
    return { lead, at: first.at, ms: this.offset + first.ms }
  }
}

/**
 * Where to read each of a take's tracks from so that all of them begin together, by track id. A track with nothing
 * more to give (it ended, or it stopped growing and is no screen) is not in it: the feed would wait for it for ever.
 */
export async function entriesNow(tracks: readonly SessionTrack[], fileOf: (track: SessionTrack) => string): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>()
  const tails: { tail: Tail; newest: number }[] = []
  try {
    for (const track of tracks.filter((t) => !t.ended)) {
      const tail = await Tail.open(track, fileOf(track))
      const newest = await tail?.newest()
      if (tail && newest !== undefined) tails.push({ tail, newest })
      else await tail?.close()
    }
    // Either will do: a pause lies between two writes but not in the take's time, and a track sent late is old but growing.
    const written = Math.max(...tails.map((x) => x.tail.written))
    const front = Math.max(...tails.map((x) => x.newest))
    const growing = tails.filter((x) => x.tail.written >= written - QUIET_MS || x.newest >= front - QUIET_MS)
    let from = Math.max(0, Math.min(...growing.map((x) => x.newest)) - CUSHION_MS)
    for (const x of tails) {
      if (x.tail.track.kind === 'mic' || (x.tail.track.kind === 'camera' && !growing.includes(x))) continue
      const entry = await x.tail.picture(from)
      if (entry) entries.set(x.tail.track.id, entry)
    }
    if (entries.size > 0) from = Math.min(...[...entries.values()].map((e) => e.ms))
    for (const { tail } of growing) {
      const entry = tail.track.kind === 'mic' ? await tail.sound(from) : undefined
      if (entry) entries.set(tail.track.id, entry)
    }
    return entries
  } finally {
    await Promise.all(tails.map((x) => x.tail.close()))
  }
}

/**
 * The feed while the take is paused. A paused take records nothing, so the composed picture has nothing to compose;
 * without something else the feed would stop, the destinations would see a dead connection and a viewer's link would
 * stall. The slate is a second producer of the same feed: the last picture the composed feed sent, dimmed, with a
 * pause mark and a "Paused" note, and silence, encoded exactly as the composed feed is (compose.ts `encodeArgs`); the
 * feed's clock (feedclock.ts) keeps the timestamps growing across the hand-over.
 *
 * The last picture comes from the last few seconds of the feed itself (`FeedRing`), decoded by one short FFmpeg that
 * keeps only its final frame; when that cannot be done the slate is a dark picture with the same note.
 */
import { spawn, spawnSync } from 'node:child_process'
import { encodeArgs, outputFor, type LiveHeight } from './compose.js'

/** MPEG-TS packets are this long; the feed is passed on in whole packets so a producer can be cut off cleanly. */
export const TS_PACKET = 188

/** The last seconds of the feed, in whole packets, for the picture the slate holds. */
export class FeedRing {
  private chunks: { at: number; data: Buffer }[] = []
  private size = 0

  constructor(private readonly keepMs = 4500, private readonly maxBytes = 6 * 1024 * 1024, private readonly clock: () => number = Date.now) {}

  push(data: Buffer): void {
    const now = this.clock()
    this.chunks.push({ at: now, data })
    this.size += data.length
    while (this.chunks.length > 1 && (now - this.chunks[0]!.at > this.keepMs || this.size > this.maxBytes)) this.size -= this.chunks.shift()!.data.length
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks.map((c) => c.data))
  }

  clear(): void {
    this.chunks = []
    this.size = 0
  }
}

/** Cuts a stream of chunks into whole packets, keeping the rest for the next chunk. */
export class Packets {
  private rest: Buffer = Buffer.alloc(0)

  take(chunk: Buffer): Buffer | undefined {
    const data = this.rest.length > 0 ? Buffer.concat([this.rest, chunk]) : chunk
    const whole = data.length - (data.length % TS_PACKET)
    this.rest = whole < data.length ? Buffer.from(data.subarray(whole)) : Buffer.alloc(0)
    return whole > 0 ? data.subarray(0, whole) : undefined
  }

  /** A different producer starts: what was left of the last one is dropped. */
  reset(): void {
    this.rest = Buffer.alloc(0)
  }
}

/** The packet ids FFmpeg gives what it writes: the two tables that say what is in the stream, and the first stream, the picture. */
const TABLES = [0, 0x1000]
const PICTURE = 0x100

/**
 * Where a destination may join a feed that is already running: at a picture that stands on its own, with the tables put
 * before it. FFmpeg joining anywhere else looks for a second, finds no size for the picture and refuses to start.
 */
export class Joint {
  private readonly tables = new Map<number, Buffer>()

  /** What one that joins now gets of these packets; undefined until a picture it can begin with comes. */
  from(packets: Buffer): Buffer | undefined {
    let joined: Buffer | undefined
    for (let p = 0; p + TS_PACKET <= packets.length; p += TS_PACKET) {
      const id = ((packets[p + 1]! & 0x1f) << 8) | packets[p + 2]!
      if (TABLES.includes(id)) this.tables.set(id, Buffer.from(packets.subarray(p, p + TS_PACKET)))
      const key = id === PICTURE && (packets[p + 3]! & 0x20) !== 0 && packets[p + 4]! > 0 && (packets[p + 5]! & 0x40) !== 0
      if (key && !joined && this.tables.size === TABLES.length) joined = Buffer.concat([...TABLES.map((t) => this.tables.get(t)!), packets.subarray(p)])
    }
    return joined
  }
}

let textOk: boolean | undefined
/** Whether this FFmpeg can draw text (it needs libfreetype and a font); without it the pause mark alone is drawn. */
export function canDrawText(ffmpeg: string): boolean {
  if (textOk === undefined) {
    const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.1', '-vf', 'drawtext=text=x', '-f', 'null', '-'], { timeout: 8000 })
    textOk = r.status === 0
  }
  return textOk
}

/** The picture filter: the held picture at the feed's size, dimmed, with the pause mark (two bars) and the note. */
export function slateFilter(height: LiveHeight, text: boolean, hasPicture: boolean): string {
  const { width, height: h } = outputFor(height)
  const bar = Math.max(6, Math.round(h / 16))
  const tall = bar * 3
  const x1 = Math.round(width / 2 - bar * 1.6)
  const x2 = Math.round(width / 2 + bar * 0.6)
  const y = Math.round(h / 2 - tall)
  const base = hasPicture
    ? `[0:v]scale=${width}:${h}:force_original_aspect_ratio=decrease,pad=${width}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,eq=brightness=-0.22:saturation=0.7`
    : `[0:v]scale=${width}:${h}`
  const marks = `drawbox=x=${x1}:y=${y}:w=${bar}:h=${tall}:color=white@0.95:t=fill,drawbox=x=${x2}:y=${y}:w=${bar}:h=${tall}:color=white@0.95:t=fill`
  const note = text ? `,drawtext=text='Paused':fontcolor=white:fontsize=${Math.round(h / 14)}:x=(w-text_w)/2:y=${Math.round(h / 2 + bar)}` : ''
  return `${base},${marks}${note},format=yuv420p[v]`
}

/**
 * The slate as FFmpeg arguments: the picture in `png` (or a dark one when it is undefined) repeated at the feed's rate
 * and silence, paced to real time, encoded as the feed is, MPEG-TS on stdout (its timestamps are put after the composed
 * picture's by feedclock.ts).
 */
export function slateArgs(o: { height: LiveHeight; png: string | undefined; text: boolean }): string[] {
  const out = outputFor(o.height)
  return [
    '-hide_banner', '-loglevel', 'warning', '-nostats',
    ...(o.png
      ? ['-re', '-loop', '1', '-framerate', '30', '-i', o.png]
      : ['-re', '-f', 'lavfi', '-i', `color=c=0x15151a:s=${out.width}x${out.height}:r=30`]),
    '-re', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-filter_complex', slateFilter(o.height, o.text, o.png !== undefined),
    '-map', '[v]', '-map', '1:a',
    ...encodeArgs(out.videoKbps),
    '-f', 'mpegts', '-mpegts_flags', '+resend_headers', '-flush_packets', '1', 'pipe:1',
  ]
}

/** Decode `feed` (whole MPEG-TS packets) and keep its last picture in `png`. True when a picture was made. */
export function lastPicture(ffmpeg: string, feed: Buffer, png: string, timeoutMs = 8000): Promise<boolean> {
  if (feed.length < TS_PACKET * 8) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'mpegts', '-i', 'pipe:0', '-an', '-update', '1', '-y', png], { stdio: ['pipe', 'ignore', 'ignore'] })
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs)
    proc.stdin.on('error', () => undefined)
    proc.on('error', () => { clearTimeout(timer); resolve(false) })
    proc.on('close', (code) => { clearTimeout(timer); resolve(code === 0) })
    proc.stdin.end(feed)
  })
}

/**
 * The feed's clock. The feed has more than one producer over a take: the composed picture, the paused slate, the
 * composed picture again after a resume (and again after a failure). Each is an FFmpeg of its own and starts its
 * timestamps from its own beginning, while everything downstream (a destination's RTMP muxer, the viewers' HLS) needs
 * timestamps that only grow. `FeedClock` rewrites the MPEG-TS packets of every producer after the first in place: the
 * presentation and decode timestamps of the PES headers and the program clock references of the adaptation fields are
 * shifted by one amount per producer, chosen so the producer's first timestamp lands just after the last one sent.
 * Audio and video of a producer keep their distance to each other (the same shift), so sync holds. A producer's own
 * timestamps never need to be known in advance, and the packets are otherwise untouched.
 */
import { TS_PACKET } from './slate.js'

const WRAP = 2 ** 33
/** What follows the last timestamp sent: one frame at 30 fps, in 90 kHz ticks. */
const GAP = 3000
const PES_REACH = 9000

/** A 33-bit timestamp in the five bytes of a PES header at `at` (the marker bits are not part of it). */
export function readStamp(buf: Buffer, at: number): number {
  return ((buf[at]! >> 1) & 0x07) * 2 ** 30 + (buf[at + 1]! << 22 | buf[at + 2]! >> 1 << 15 | buf[at + 3]! << 7 | buf[at + 4]! >> 1)
}

export function writeStamp(buf: Buffer, at: number, value: number, marker: number): void {
  const v = ((value % WRAP) + WRAP) % WRAP
  const high = Math.floor(v / 2 ** 30)
  const low = v % 2 ** 30
  buf[at] = (marker << 4) | (high << 1) | 1
  buf[at + 1] = (low >>> 22) & 0xff
  buf[at + 2] = (((low >>> 15) & 0x7f) << 1) | 1
  buf[at + 3] = (low >>> 7) & 0xff
  buf[at + 4] = ((low & 0x7f) << 1) | 1
}

export class FeedClock {
  /** The largest timestamp written so far (90 kHz). */
  private last = -1
  /** The first timestamp the current producer made, before the shift; undefined until it makes one. */
  private first: number | undefined
  private firstIsClock = false
  private shift = 0
  /** How far a producer's first presentation timestamp is ahead of its first clock reference (FFmpeg's mux delay). */
  private lead = 0

  /** A different producer starts: its first timestamp decides the shift. */
  next(): void {
    this.first = undefined
    this.shift = 0
    this.seen.clear()
  }

  /** The newest presentation timestamp written on each stream, and the streams the current producer has shown. */
  private readonly lastByPid = new Map<number, number>()
  private readonly seen = new Set<number>()

  /** `clockRef` is a program clock reference; otherwise `stamp` is a presentation timestamp. */
  private anchor(stamp: number, clockRef: boolean): void {
    if (this.first === undefined) {
      this.first = stamp
      this.firstIsClock = clockRef
      // The clock references come first, ahead of the pictures by the lead the last producer showed.
      this.shift = this.last < 0 ? 0 : Math.max(0, this.last + GAP - stamp - (clockRef ? this.lead : 0))
    } else if (!clockRef && this.firstIsClock) {
      // The first picture of a producer that began with a clock reference: learn the lead, and never land behind the last.
      this.firstIsClock = false
      this.lead = Math.max(0, stamp - this.first)
      if (this.last >= 0 && stamp + this.shift <= this.last) this.shift = this.last + GAP - stamp
    }
  }

  /** Shift the timestamps of whole packets, in place. */
  apply(buf: Buffer): void {
    for (let p = 0; p + TS_PACKET <= buf.length; p += TS_PACKET) {
      if (buf[p] !== 0x47) continue
      const control = (buf[p + 3]! >> 4) & 3
      let at = p + 4
      if (control & 2) {
        const length = buf[at]!
        // The program clock reference: flags byte, then 6 bytes (33-bit base, 6 reserved, 9-bit extension).
        if (length >= 7 && buf[at + 1]! & 0x10) {
          const base = buf[at + 2]! * 2 ** 25 + buf[at + 3]! * 2 ** 17 + buf[at + 4]! * 2 ** 9 + buf[at + 5]! * 2 + (buf[at + 6]! >> 7)
          this.anchor(base, true)
          if (this.shift !== 0) {
            const next = (base + this.shift) % WRAP
            buf[at + 2] = Math.floor(next / 2 ** 25) & 0xff
            buf[at + 3] = Math.floor(next / 2 ** 17) & 0xff
            buf[at + 4] = Math.floor(next / 2 ** 9) & 0xff
            buf[at + 5] = Math.floor(next / 2) & 0xff
            buf[at + 6] = ((next % 2) << 7) | (buf[at + 6]! & 0x7f)
          }
          this.last = Math.max(this.last, base + this.shift)
        }
        at += 1 + length
      }
      const start = (buf[p + 1]! & 0x40) !== 0
      if (!start || !(control & 1) || at + 14 > p + TS_PACKET) continue
      if (buf[at] !== 0 || buf[at + 1] !== 0 || buf[at + 2] !== 1) continue
      const flags = buf[at + 7]! >> 6
      if (flags < 2) continue
      const pts = readStamp(buf, at + 9)
      this.anchor(pts, false)
      // A stream whose first picture or sound comes earlier than the one that anchored the producer (audio ahead of
      // video) must still land after what that stream last sent.
      const pid = ((buf[p + 1]! & 0x1f) << 8) | buf[p + 2]!
      if (!this.seen.has(pid)) {
        this.seen.add(pid)
        const before = this.lastByPid.get(pid)
        // A packet of audio carries several frames and only the first has a stamp: the last one sent reaches up to 100 ms past it.
        if (before !== undefined && pts + this.shift <= before + PES_REACH) this.shift = before + PES_REACH + 1800 - pts
      }
      writeStamp(buf, at + 9, pts + this.shift, flags === 3 ? 3 : 2)
      this.last = Math.max(this.last, pts + this.shift)
      this.lastByPid.set(pid, Math.max(this.lastByPid.get(pid) ?? 0, pts + this.shift))
      if (flags === 3 && at + 19 <= p + TS_PACKET) {
        const dts = readStamp(buf, at + 14)
        writeStamp(buf, at + 14, dts + this.shift, 1)
        this.last = Math.max(this.last, dts + this.shift)
      }
    }
  }
}

/**
 * webm-holes.ts on real FFmpeg WebM: a stream with a two second hole in its frame times (what a SIGSTOP pause of the
 * native display feed leaves) comes out with the hole closed and every other byte length unchanged; a hole nobody
 * announced, or of another size, is left alone; the bytes may arrive in any slices. Needs FFmpeg and ffprobe.
 */
import { describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { HoleCollapser } from '../src/features/desktop/webm-holes.js'
import { decodeErrors } from './x11-helpers.js'
import { tempDir } from './helpers.js'

const run = promisify(execFile)

/** 4 s of 30 fps test pattern with the frame times of everything after frame 60 pushed two seconds later. */
async function holey(): Promise<Buffer> {
  const { stdout } = await run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30', '-frames:v', '120',
    '-vf', 'setpts=if(gte(N\\,60)\\,PTS+2/TB\\,PTS)', '-fps_mode', 'passthrough', '-pix_fmt', 'yuv420p',
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-g', '60', '-auto-alt-ref', '0', '-lag-in-frames', '0',
    '-f', 'webm', '-cluster_time_limit', '200', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

async function times(file: string): Promise<number[]> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
  return stdout.trim().split('\n').map(Number).sort((a, b) => a - b)
}

function through(input: Buffer, collapser: HoleCollapser, slice: number): Buffer {
  const out: Buffer[] = []
  for (let at = 0; at < input.length; at += slice) out.push(collapser.push(input.subarray(at, at + slice)))
  out.push(collapser.flush())
  return Buffer.concat(out)
}

const biggestGap = (t: number[]): number => Math.max(...t.slice(1).map((v, i) => v - t[i]!))

describe('closing the hole a pause leaves', () => {
  it('has a two second hole to begin with', async () => {
    const dir = await tempDir('formrec-holes-')
    const file = path.join(dir, 'raw.webm')
    await writeFile(file, await holey())
    const t = await times(file)
    expect(t).toHaveLength(120)
    expect(biggestGap(t)).toBeGreaterThan(1.9)
  })

  it('closes an announced hole to one frame, in any slicing of the bytes, and the file decodes', async () => {
    const input = await holey()
    const dir = await tempDir('formrec-holes-')
    for (const slice of [4096, 1000, 7, input.length]) {
      const c = new HoleCollapser()
      c.expectHole(2000)
      const out = through(input, c, slice)
      expect(c.problem).toBe('')
      expect(out.length).toBe(input.length)
      expect(c.closed).toHaveLength(1)
      expect(c.closed[0]).toBeGreaterThan(1900)
      const file = path.join(dir, `closed-${slice}.webm`)
      await writeFile(file, out)
      const t = await times(file)
      expect(t).toHaveLength(120)
      expect(biggestGap(t)).toBeLessThan(0.08)
      expect(t[t.length - 1]).toBeGreaterThan(3.8)
      expect(t[t.length - 1]).toBeLessThan(4.1)
      expect(await decodeErrors(file)).toBe('')
    }
  }, 120_000)

  it('leaves the stream alone when no pause was announced, or one of another size', async () => {
    const input = await holey()
    const none = new HoleCollapser()
    expect(through(input, none, 4096).equals(input)).toBe(true)
    const other = new HoleCollapser()
    other.expectHole(500)
    expect(through(input, other, 4096).equals(input)).toBe(true)
    expect(other.closed).toEqual([])
    const tiny = new HoleCollapser()
    tiny.expectHole(40)
    expect(through(input, tiny, 4096).equals(input)).toBe(true)
  })

  it('passes a stream it cannot read through unchanged, and says so', () => {
    const c = new HoleCollapser()
    c.expectHole(1000)
    const junk = Buffer.from('this is not a WebM stream at all, but it must not be lost')
    expect(Buffer.concat([c.push(junk), c.flush()]).equals(junk)).toBe(true)
    expect(c.problem).toMatch(/not closed/)
  })

  it('does not hold back an element that claims to be gigabytes long: the stream goes through and the problem is named', () => {
    const c = new HoleCollapser()
    c.expectHole(1000)
    // An EBML header whose size field says 4 GB, then bytes that never complete it.
    const head = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0xff, 0x00, 0x00, 0x00]), Buffer.alloc(1000, 1)])
    const out = Buffer.concat([c.push(head), c.flush()])
    expect(out.equals(head)).toBe(true)
    expect(c.problem).toMatch(/too large/)
  })
})

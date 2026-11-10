/**
 * Text callouts fade in and out in edit's export as they do in the player (docs/parity/annotate.md, row R2-13).
 * A real FFmpeg export of a grey picture with one text callout (fadeMs 1000, 1 s to 4 s): the plate (black at 0.62)
 * is read back at times inside the fades, and each pixel must equal what the player's own opacity function
 * (shared/annotate-math.ts `alpha`, which the player layer draws with) gives for that time.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { Library } from '../src/store/library.js'
import { addItems } from '../src/features/annotate/track.js'
import { filterScript } from '../src/features/annotate/render.js'
import { serviceFor } from '../src/features/edit/index.js'
import { alpha, type Item } from '../shared/annotate-math.js'
import { editLibrary, ff, FFMPEG, describeMedia } from './edit-helpers.js'

const ID = 'fade-take'
const TEXT = { id: 'txt', kind: 'text', x: 0.55, y: 0.6, text: 'HELLO', color: '#ffffff', size: 0.12, fadeMs: 1000, startMs: 1000, endMs: 4000 } as const
let library: Library

/** The grey level of the picture at (x, y) at `sec`. */
function level(file: string, sec: number, x: number, y: number): number {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1', '-vf', `crop=1:1:${x}:${y},format=gray`, '-f', 'rawvideo', 'pipe:1'])
  return raw[0]!
}

beforeAll(async () => {
  process.env.FORMREC_EDIT_POSTERS = '0'
  library = (await editLibrary()).library
  const folder = await library.prepare(ID)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=15:d=6', '-c:v', 'libvpx', '-b:v', '400k', path.join(folder, 'video.webm'))
  await library.save({ formrec: 1, id: ID, title: 'Fade', summary: '', source: 'person', createdAt: '2026-11-10T11:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 6000, chapters: [] })
  await addItems(library, ID, [TEXT])
}, 120_000)

describe('text fades in an export', () => {
  it('writes drawtext with an alpha that rises over the fade and falls over it, and none without a fade', () => {
    const base = { formrec: 1 as const, kind: 'annotate' as const }
    const faded = filterScript({ ...base, items: [TEXT as unknown as Item] }, { width: 640, height: 360, durationMs: 6000 }).script
    expect(faded).toContain(`alpha='min(clip((t-1)/1\\,0\\,1)\\,clip((4-t)/1\\,0\\,1))'`)
    const plain = filterScript({ ...base, items: [{ ...TEXT, fadeMs: 0 } as unknown as Item] }, { width: 640, height: 360, durationMs: 6000 }).script
    expect(plain).not.toContain('alpha=')
  })

  it('is 0 before the start, rises over the fade, holds, falls, and is 0 after the end, as the player\'s opacity says', async () => {
    const job = await (await serviceFor(library).startExport(ID, { format: 'mp4', height: 360 })).done
    expect(job.error).toBeUndefined()
    const file = path.join(library.folder(ID), job.file!)
    expect(describeMedia(file).durationMs).toBeGreaterThan(5700)
    // The plate's padding, left of and above the first glyph: black at 0.62 over grey 128, scaled by the opacity.
    const sampleAt = (sec: number): number => level(file, sec, 344, 208)
    const want = (sec: number): number => 128 * (1 - 0.62 * alpha(TEXT as unknown as Item, sec * 1000))
    const seen: number[] = []
    for (const sec of [0.5, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 3.25, 3.5, 3.75, 4.5]) {
      const got = sampleAt(sec)
      seen.push(got)
      expect(Math.abs(got - want(sec)), `at ${sec}s: ${got} against ${want(sec).toFixed(1)}`).toBeLessThan(7)
    }
    // Before the start the picture is untouched, in the middle the plate is full, and the two fades are opposite slopes.
    expect(seen[0]).toBeGreaterThan(120)
    expect(seen[5]).toBeLessThan(55)
    expect(seen[2]).toBeGreaterThan(seen[3]! + 8)
    expect(seen[3]).toBeGreaterThan(seen[4]! + 8)
    expect(seen[8]).toBeLessThan(seen[9]! - 8)
    expect(seen[9]).toBeLessThan(seen[10]! - 8)
    expect(seen[11]).toBeGreaterThan(120)
  }, 180_000)

  it('keeps the player\'s opacity of the source time when an edit cuts inside the fade (the edit starts at 1.5 s, half way up)', async () => {
    const svc = serviceFor(library)
    await svc.apply(ID, { op: 'trim', startMs: 1500, endMs: 6000 })
    const job = await (await svc.startExport(ID, { format: 'mp4', height: 360 })).done
    expect(job.error).toBeUndefined()
    const file = path.join(library.folder(ID), job.file!)
    // Edited t is source t + 1.5 s: the fade-in is half done at the first frame, full from 0.5 s, falling from 1.5 to 2.5 s.
    for (const edited of [0.1, 0.25, 0.4, 1.0, 2.0, 2.2, 2.4, 3.2]) {
      const source = edited + 1.5
      const want = 128 * (1 - 0.62 * alpha(TEXT as unknown as Item, source * 1000))
      const got = level(file, edited, 344, 208)
      expect(Math.abs(got - want), `edited ${edited}s (source ${source}s): ${got} against ${want.toFixed(1)}`).toBeLessThan(8)
    }
  }, 180_000)
})

/**
 * The bubble frame in edit's export at sizes other than 1080p (R1-20, R1-15): real exports at 720p and 4K of a grey
 * picture with a red camera in a landscape bubble with a thick amber ring. At each size the camera is inside the box
 * where bubbleRect puts it, the ring sits one ring unit (3 px at 1080p, scaled with the height) outside its edge and the
 * grey lies beyond it; in a hidden span neither the camera nor the ring is drawn, in a fill span the camera fills the
 * picture; and two exports of the same edit give the same frame, byte for byte.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { bubbleRect, defaultEffects, type Bubble } from '../src/features/effects/schema.js'
import { serviceFor } from '../src/features/edit/index.js'
import { frameUnit } from '../src/features/edit/bubble-frame.js'
import { ff, FFMPEG } from './edit-helpers.js'
import { tempDir } from './helpers.js'

const ID = 'sizes'
const AMBER: [number, number, number] = [0xf5, 0x9e, 0x0b]
const LAYOUT: Bubble = { shape: 'landscape', size: 3, position: { corner: 'bottom-left' }, frame: { style: 'thick', color: '#f59e0b' } }
let library: Library

type Frame = { raw: Buffer; w: number; h: number; px: (x: number, y: number) => number[]; hash: string }

function frameAt(file: string, sec: number, w: number, h: number): Frame {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 256 * 1024 * 1024 })
  return { raw, w, h, px: (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i]!, raw[i + 1]!, raw[i + 2]!] }, hash: createHash('sha256').update(raw).digest('hex') }
}
const near = (a: number[], b: number[], tol = 30): boolean => a.every((v, i) => Math.abs(v - b[i]!) <= tol)

beforeAll(async () => {
  process.env.FORMREC_EDIT_POSTERS = '0'
  library = new Library(await tempDir('formrec-sizes-'))
  const folder = await library.prepare(ID)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=10:d=4', '-c:v', 'libvpx', '-b:v', '400k', path.join(folder, 'track-h-screen.webm'))
  ff('-f', 'lavfi', '-i', 'color=c=0xff0000:s=160x120:r=10:d=4', '-c:v', 'libvpx', '-b:v', '400k', path.join(folder, 'track-h-camera.webm'))
  const track = (tid: string, kind: 'screen' | 'camera') => ({ id: tid, kind, person: 'Host', host: true, file: `track-${tid}.webm`, offsetMs: 0, durationMs: 4000, bytes: 1, complete: true })
  await library.save({
    formrec: 1, id: ID, title: 'Sizes', summary: '', source: 'person', createdAt: '2026-11-10T12:00:00.000Z', mode: 'screen', video: 'track-h-screen.webm',
    tracks: [track('h-screen', 'screen'), track('h-camera', 'camera')], durationMs: 4000, chapters: [],
  })
  await writeFile(path.join(folder, 'effects.json'), JSON.stringify({
    ...defaultEffects(),
    bubble: LAYOUT,
    spans: [{ startMs: 1500, endMs: 2500, mode: 'hidden' }, { startMs: 3000, endMs: 3800, mode: 'fill' }],
  }))
}, 120_000)

describe('the bubble frame in an export at other sizes', () => {
  for (const [height, width] of [[720, 1280], [2160, 3840]] as const) {
    it(`${height}p: the camera, the ring one unit outside it, hidden and fill spans, and the same frame twice`, async () => {
      const first = await (await serviceFor(library).startExport(ID, { format: 'mp4', height })).done
      expect(first.error).toBeUndefined()
      const file = path.join(library.folder(ID), first.file!)
      const box = bubbleRect(LAYOUT, width, height)
      const u = frameUnit(height)
      const cy = box.y + box.height / 2

      const shown = frameAt(file, 0.7, width, height)
      expect(near(shown.px(box.x + box.width / 2, cy), [255, 0, 0])).toBe(true)
      // The thick ring is two units wide, so one unit out from the edge is its middle; four units out is grey again.
      expect(near(shown.px(box.x - u, cy), AMBER)).toBe(true)
      expect(near(shown.px(box.x + box.width / 2, box.y - u), AMBER)).toBe(true)
      expect(near(shown.px(box.x - 4 * u, cy), [128, 128, 128], 12)).toBe(true)

      const hidden = frameAt(file, 2.0, width, height)
      expect(near(hidden.px(box.x + box.width / 2, cy), [128, 128, 128], 12)).toBe(true)
      expect(near(hidden.px(box.x - u, cy), [128, 128, 128], 12)).toBe(true)

      const fill = frameAt(file, 3.4, width, height)
      expect(near(fill.px(width / 2, height / 2), [255, 0, 0])).toBe(true)
      expect(near(fill.px(width - 20, 20), [255, 0, 0])).toBe(true)

      // Deterministic: a second export of the same edit gives the same pictures.
      const second = await (await serviceFor(library).startExport(ID, { format: 'mp4', height })).done
      expect(second.error).toBeUndefined()
      const again = path.join(library.folder(ID), second.file!)
      for (const [sec, was] of [[0.7, shown], [2.0, hidden], [3.4, fill]] as const) expect(frameAt(again, sec, width, height).hash, `${height}p at ${sec}s`).toBe(was.hash)
    }, 600_000)
  }
})

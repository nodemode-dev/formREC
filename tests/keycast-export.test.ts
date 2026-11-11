/**
 * Keycaps in edit's export (crosses keycast and edit), with real FFmpeg. A recording with keys is exported; the frames are
 * decoded and judged by pixels: at a key's time a dark plate with white text sits where the person chose, at another key's
 * time it is a different width (a different label), and before, between and after the keys there is no plate. Choices move
 * it, "off" removes it, and the share renditions (which the share page draws over live) do not carry it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { serviceFor } from '../src/features/edit/index.js'
import { writePrefs } from '../src/features/keycast/store.js'
import { ff, FFMPEG } from './edit-helpers.js'
import { tempDir } from './helpers.js'

const BASE = 0x60
let library: Library

async function recording(id: string, keys: { atMs: number; label: string }[]): Promise<void> {
  const folder = await library.prepare(id)
  ff('-f', 'lavfi', '-i', `color=c=0x${BASE.toString(16).repeat(3)}:s=320x180:r=10:d=6`, '-c:v', 'libvpx', '-b:v', '400k', path.join(folder, 'track-h-screen.webm'))
  await library.save({
    formrec: 1, id, title: id, summary: '', source: 'person', createdAt: '2026-11-10T12:00:00.000Z', mode: 'screen', video: 'track-h-screen.webm',
    tracks: [{ id: 'h-screen', kind: 'screen', person: 'Host', host: true, file: 'track-h-screen.webm', offsetMs: 0, durationMs: 6000, bytes: 1, complete: true }],
    durationMs: 6000, chapters: [], keys,
  })
}

async function exportOf(id: string, opts: Record<string, unknown> = {}): Promise<string> {
  const folder = library.folder(id)
  const job = await (await serviceFor(library).startExport(id, { format: 'mp4', height: 720, ...opts })).done
  if (job.error) throw new Error(job.error)
  return path.join(folder, job.file!)
}

interface Frame { w: number; h: number; lum(x: number, y: number): number }

function frame(file: string, seconds: number, w: number, h: number): Frame {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 })
  return { w, h, lum: (x, y) => raw[Math.round(y) * w + Math.round(x)]! }
}

/** The box of the dark plate (much darker than the picture) and how many bright text pixels lie inside it. */
function plate(f: Frame): { x0: number; y0: number; x1: number; y1: number; text: number } | undefined {
  let x0 = f.w, y0 = f.h, x1 = -1, y1 = -1
  for (let y = 0; y < f.h; y += 2) for (let x = 0; x < f.w; x += 2) {
    if (f.lum(x, y) < BASE - 40) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y) }
  }
  if (x1 < 0) return undefined
  let text = 0
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (f.lum(x, y) > 200) text++
  return { x0, y0, x1, y1, text }
}

beforeAll(async () => {
  process.env['FORMREC_EDIT_POSTERS'] = '0'
  library = new Library(await tempDir('formrec-keycast-export-'))
  const keys = [{ atMs: 1000, label: 'Ctrl+K' }, { atMs: 3000, label: 'Enter' }]
  for (const id of ['caps', 'moved', 'off', 'share']) await recording(id, keys)
}, 120_000)
afterAll(() => { delete process.env['FORMREC_EDIT_POSTERS'] })

describe('keycaps in an export', () => {
  it('draw a plate with white text at a key\'s time, a different one at the next key, and none between', async () => {
    const file = await exportOf('caps')
    const W = 1280, H = 720
    const first = plate(frame(file, 1.6, W, H))
    const second = plate(frame(file, 3.6, W, H))
    expect(first, 'a keycap at 1.6 s').toBeDefined()
    expect(second, 'a keycap at 3.6 s').toBeDefined()
    // Bottom centre by default: centred on the picture, near its bottom edge.
    for (const p of [first!, second!]) {
      expect(Math.abs((p.x0 + p.x1) / 2 - W / 2)).toBeLessThan(W * 0.02)
      expect(p.y0).toBeGreaterThan(H * 0.78)
      expect(p.y1).toBeLessThan(H * 0.97)
      expect(p.text).toBeGreaterThan(80)
    }
    // "Ctrl+K" and "Enter" are different words: the plates differ in width.
    expect(Math.abs((first!.x1 - first!.x0) - (second!.x1 - second!.x0))).toBeGreaterThan(8)
    // Before the first key, after the first key's time ran out and before the next, and at the end: nothing.
    expect(plate(frame(file, 0.5, W, H))).toBeUndefined()
    expect(plate(frame(file, 2.8, W, H))).toBeUndefined()
    expect(plate(frame(file, 5.5, W, H))).toBeUndefined()
  }, 120_000)

  it('follow the position and the size the person chose', async () => {
    await writePrefs(library, 'moved', { position: 'top-right', size: 5 })
    const file = await exportOf('moved')
    const p = plate(frame(file, 1.6, 1280, 720))
    expect(p, 'a keycap at 1.6 s').toBeDefined()
    expect(p!.x1).toBeGreaterThan(1280 * 0.9)
    expect(p!.y0).toBeLessThan(720 * 0.12)
    // Largest is taller than the default (0.075 of the height gives about 54 px at 720).
    expect(p!.y1 - p!.y0).toBeGreaterThan(720 * 0.09)
  }, 120_000)

  it('are left out when turned off', async () => {
    await writePrefs(library, 'off', { on: false })
    const file = await exportOf('off')
    expect(plate(frame(file, 1.6, 1280, 720))).toBeUndefined()
  }, 120_000)

  it('are left out of the share renditions, which the share page draws over live', async () => {
    const file = await exportOf('share', { avatar: false, height: 360 })
    expect(plate(frame(file, 1.6, 640, 360))).toBeUndefined()
    const withCaps = await exportOf('share', { height: 360 })
    expect(plate(frame(withCaps, 1.6, 640, 360))).toBeDefined()
  }, 120_000)
})

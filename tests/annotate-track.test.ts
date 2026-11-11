/** The annotate track: its schema, the time and space math the player, studio and export share, and the render output. */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { ClickLogSchema, ItemSchema, TrackSchema } from '../src/features/annotate/schema.js'
import { Canvas, drawFrame, encodePng, filterScript, prepareExport, renderOverlay, zoomExpressions } from '../src/features/annotate/render.js'
import {
  FULL, TakeClock, alpha, autoZoom, clicksFromLog, confetti, contentRect, drawnAt, project, ripple, strokeCount, unproject, viewAt,
  type Item, type Track,
} from '../shared/annotate-math.js'
import { TakeDrawing } from '../web/src/annotate-studio.js'
import { tempDir } from './helpers.js'

const track = (items: unknown[]): Track => TrackSchema.parse({ formrec: 1, kind: 'annotate', items }) as Track

describe('the annotate schema', () => {
  it('accepts every kind and fills the defaults', () => {
    const t = track([
      { id: 's', kind: 'stroke', tool: 'pen', color: '#FF0000', width: 0.004, startMs: 0, endMs: 10, points: [[0, 0, 0], [1, 1, 5]] },
      { id: 'b', kind: 'box', x: 0.1, y: 0.1, w: 0.2, h: 0.2, color: '#ffffff', startMs: 0, endMs: 10 },
      { id: 'a', kind: 'arrow', x1: 0, y1: 0, x2: 1, y2: 1, color: '#ffffff', startMs: 0, endMs: 10 },
      { id: 't', kind: 'text', x: 0.1, y: 0.1, text: 'Hello', color: '#ffffff', startMs: 0, endMs: 10 },
      { id: 'hl', kind: 'highlight', x: 0, y: 0, w: 1, h: 1, startMs: 0, endMs: 10 },
      { id: 'c', kind: 'click', x: 0.5, y: 0.5, startMs: 0, endMs: 10 },
      { id: 'cf', kind: 'confetti', startMs: 0, endMs: 10 },
      { id: 'bl', kind: 'blur', x: 0.5, y: 0.5, w: 0.5, h: 0.5, startMs: 0, endMs: 10 },
      { id: 'z', kind: 'zoom', x: 0.5, y: 0.5, scale: 2, startMs: 0, endMs: 10 },
    ])
    expect(t.items).toHaveLength(9)
    expect(t.items.find((i) => i.id === 't')).toMatchObject({ size: 0.045, plate: true, fadeMs: 0 })
    expect(t.items.find((i) => i.id === 'c')).toMatchObject({ button: 'left', source: 'studio', color: '#ffd400' })
    expect(t.items.find((i) => i.id === 'z')).toMatchObject({ easeMs: 600 })
  })

  it('refuses bad times, areas off the picture, markup-like colours, duplicates and unknown kinds', () => {
    const ok = { id: 'b', kind: 'box', x: 0.1, y: 0.1, w: 0.2, h: 0.2, color: '#ffffff', startMs: 0, endMs: 10 }
    expect(ItemSchema.safeParse(ok).success).toBe(true)
    expect(ItemSchema.safeParse({ ...ok, endMs: 0 }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...ok, x: 0.9, w: 0.2 }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...ok, x: 1.2 }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...ok, color: 'red;}' }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...ok, id: '../x' }).success).toBe(false)
    expect(ItemSchema.safeParse({ ...ok, kind: 'script' }).success).toBe(false)
    expect(ItemSchema.safeParse({ id: 't', kind: 'text', x: 0, y: 0, text: '', color: '#ffffff', startMs: 0, endMs: 1 }).success).toBe(false)
    expect(ItemSchema.safeParse({ id: 'z', kind: 'zoom', x: 0, y: 0, scale: 9, startMs: 0, endMs: 1 }).success).toBe(false)
    expect(TrackSchema.safeParse({ formrec: 1, kind: 'annotate', items: [ok, ok] }).success).toBe(false)
  })

  it('reads the desktop agent\'s click log and turns it into clicks on the picture', () => {
    const log = ClickLogSchema.parse({ formrec: 1, kind: 'clicks', screen: { width: 2000, height: 1000 }, origin: { x: 1000, y: 0 },
      clicks: [{ t: 1500, x: 2000, y: 500 }, { t: 1600, x: 500, y: 500, button: 'right' }, { t: 1700, x: 3000, y: 1000, button: 'right' }] })
    const clicks = clicksFromLog(log)
    expect(clicks).toHaveLength(2) // the click on the other display is dropped
    expect(clicks[0]).toMatchObject({ kind: 'click', startMs: 1500, endMs: 2200, x: 0.5, y: 0.5, source: 'desktop', button: 'left' })
    expect(clicks[1]).toMatchObject({ x: 1, y: 1, button: 'right' })
    for (const c of clicks) expect(ItemSchema.safeParse(c).success).toBe(true)
    expect(ClickLogSchema.safeParse({ formrec: 1, kind: 'clicks', screen: { width: 0, height: 1 }, clicks: [] }).success).toBe(false)
  })
})

describe('the time math', () => {
  const box = { id: 'b', kind: 'box', x: 0, y: 0, w: 0.5, h: 0.5, color: '#ffffff', startMs: 1000, endMs: 3000, fadeMs: 1000 } as Item

  it('shows an item from its start to its end and fades it before the end', () => {
    expect(alpha(box, 999)).toBe(0)
    expect(alpha(box, 1000)).toBe(1)
    expect(alpha(box, 2000)).toBe(1)
    expect(alpha(box, 2500)).toBeCloseTo(0.5)
    expect(alpha(box, 3000)).toBe(0)
    expect(drawnAt([box, { ...box, id: 'z', kind: 'zoom', x: 0.5, y: 0.5, scale: 2 } as Item], 1500).map((i) => i.id)).toEqual(['b'])
  })

  it('draws a stroke as it was drawn', () => {
    const s = { id: 's', kind: 'stroke', tool: 'pen', color: '#ffffff', width: 0.01, startMs: 100, endMs: 9000, points: [[0, 0, 0], [0.1, 0, 50], [0.2, 0, 400]] } as Item & { kind: 'stroke' }
    expect(strokeCount(s, 100)).toBe(1)
    expect(strokeCount(s, 160)).toBe(2)
    expect(strokeCount(s, 600)).toBe(3)
  })

  it('zooms in smoothly, holds, zooms out, and never shows past the picture\'s edge', () => {
    const z = { id: 'z', kind: 'zoom', x: 0.95, y: 0.05, scale: 2, easeMs: 1000, startMs: 1000, endMs: 5000 } as Item
    expect(viewAt([z], 500)).toEqual(FULL)
    const mid = viewAt([z], 1500)
    expect(mid.w).toBeGreaterThan(0.5)
    expect(mid.w).toBeLessThan(1)
    const full = viewAt([z], 3000)
    expect(full.w).toBeCloseTo(0.5)
    expect(full.x + full.w).toBeCloseTo(1) // clamped to the right edge
    expect(full.y).toBeCloseTo(0) // and the top
    expect(viewAt([z], 4500).w).toBeCloseTo(mid.w)
    // A later zoom wins over an earlier one where they overlap.
    const z2 = { ...z, id: 'z2', x: 0.5, y: 0.5, scale: 4, startMs: 2000, endMs: 4000, easeMs: 0 } as Item
    expect(viewAt([z, z2], 3000).w).toBeCloseTo(0.25)
    // project and unproject are inverses.
    const [vx, vy] = project(full, 0.8, 0.2)
    expect(unproject(full, vx, vy)).toEqual([expect.closeTo(0.8), expect.closeTo(0.2)])
  })

  it('fits the picture in its box like object-fit: contain', () => {
    expect(contentRect(1600, 900, 1920, 1080)).toEqual({ x: 0, y: 0, w: 1600, h: 900 })
    const tall = contentRect(1600, 900, 1080, 1920)
    expect(tall.h).toBe(900)
    expect(tall.x).toBeCloseTo((1600 - 900 * 1080 / 1920) / 2)
  })

  it('makes ripples that grow and fade, and confetti that is the same every time', () => {
    const c = { id: 'c', kind: 'click', x: 0.5, y: 0.5, startMs: 0, endMs: 700 } as Item & { kind: 'click' }
    expect(ripple(c, 0).a).toBe(1)
    expect(ripple(c, 350).r).toBeGreaterThan(ripple(c, 0).r)
    expect(ripple(c, 700).a).toBe(0)
    const burst = { id: 'f', kind: 'confetti', x: 0.5, y: 0.4, seed: 7, startMs: 0, endMs: 2000 } as Item & { kind: 'confetti' }
    expect(confetti(burst, 500)).toEqual(confetti(burst, 500))
    expect(confetti(burst, 500)).toHaveLength(90)
    expect(confetti(burst, 2000)).toEqual([])
  })

  it('makes zoom keyframes on click areas', () => {
    const click = (id: string, t: number, x: number, y: number): Item => ({ id, kind: 'click', x, y, startMs: t, endMs: t + 700 }) as Item
    const zooms = autoZoom([click('a', 1000, 0.2, 0.2), click('b', 2000, 0.25, 0.22), click('c', 9000, 0.8, 0.8)])
    expect(zooms).toHaveLength(2)
    expect(zooms[0]).toMatchObject({ kind: 'zoom', startMs: 500, endMs: 3500, scale: 2 })
    expect(zooms[0]!.x).toBeCloseTo(0.225)
    expect(zooms[1]).toMatchObject({ startMs: 8500, endMs: 10500 })
    for (const z of zooms) expect(ItemSchema.safeParse(z).success).toBe(true)
    // Clicks already inside a zoom are left alone.
    expect(autoZoom([...zooms, click('d', 9100, 0.8, 0.8)])).toEqual([])
  })

  it('keeps the take\'s clock without the paused time', () => {
    let t = 0
    const clock = new TakeClock(() => t)
    clock.start()
    t = 1000
    clock.pause()
    t = 5000
    expect(clock.ms()).toBe(1000)
    clock.resume()
    t = 5500
    expect(clock.ms()).toBe(1500)
  })

  it('times studio drawings: open items end when the take stops, Clear ends what is shown', () => {
    let t = 0
    const take = new TakeDrawing(() => t)
    take.clock.start()
    take.fade = false
    take.add({ id: 'b1', kind: 'box', x: 0, y: 0, w: 0.2, h: 0.2, color: '#ffffff', startMs: 0, endMs: take.endFor(0) })
    t = 2000
    take.fade = true
    take.add({ id: 'b2', kind: 'box', x: 0, y: 0, w: 0.2, h: 0.2, color: '#ffffff', startMs: 2000, endMs: take.endFor(2000), fadeMs: 1000 })
    expect(take.items[1]!.endMs).toBe(7000)
    t = 3000
    take.clear(take.clock.ms())
    expect(take.items.map((i) => i.endMs)).toEqual([3000, 3000])
    take.add({ id: 'b3', kind: 'box', x: 0, y: 0, w: 0.2, h: 0.2, color: '#ffffff', startMs: 3500, endMs: Number.MAX_SAFE_INTEGER })
    t = 4000
    const saved = take.close(take.clock.ms())
    expect(saved.map((i) => [i.id, i.startMs, i.endMs])).toEqual([['b1', 0, 3000], ['b2', 2000, 3000], ['b3', 3500, 4000]])
    expect(saved[1]!.fadeMs).toBe(0) // Clear removes at once, without the fade
    expect(TrackSchema.safeParse({ formrec: 1, kind: 'annotate', items: saved }).success).toBe(true)
  })

  it('times drawings on the studio\'s take clock, so a slow stop reply cannot push them past the saved duration', () => {
    // The browser clock (t) runs on while the stop request is in flight; the server's take (what the saved duration is
    // made of) stopped at 9860, and the studio's own take clock says so as soon as it has the reply.
    let t = 0
    let studio: number | undefined = 0
    const take = new TakeDrawing(() => t, () => studio)
    take.fade = false
    take.clock.start()
    t = 4000
    studio = 3949.5 // the studio's clock carries a fractional offset to the server; the track's times are whole ms
    expect(take.clock.ms()).toBe(3950)
    take.add({ id: 'b1', kind: 'box', x: 0, y: 0, w: 0.2, h: 0.2, color: '#ffffff', startMs: 3950, endMs: take.endFor(3950) })
    t = 12000
    studio = 9860
    take.clock.pause()
    expect(take.close(take.clock.ms()).map((i) => i.endMs)).toEqual([9860])
  })
})

/** Decode an RGBA PNG written by encodePng (filter byte 0 on every row). */
function decode(png: Buffer): { width: number; height: number; pixel(x: number, y: number): number[] } {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  let at = 8
  const idat: Buffer[] = []
  while (at < png.length) {
    const len = png.readUInt32BE(at)
    const type = png.toString('ascii', at + 4, at + 8)
    if (type === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + len))
    at += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  return { width, height, pixel: (x, y) => [...raw.subarray(y * (width * 4 + 1) + 1 + x * 4, y * (width * 4 + 1) + 1 + x * 4 + 4)] }
}

describe('the export renderer', () => {
  const items = track([
    { id: 'b', kind: 'box', x: 0.25, y: 0.25, w: 0.5, h: 0.5, color: '#ff0000', width: 0.02, startMs: 0, endMs: 500 },
    { id: 'h', kind: 'highlight', x: 0, y: 0, w: 0.1, h: 0.1, color: '#00ff00', startMs: 0, endMs: 500 },
    { id: 'p', kind: 'stroke', tool: 'pen', color: '#0000ff', width: 0.05, startMs: 600, endMs: 900, points: [[0.1, 0.9, 0], [0.9, 0.9, 0]] },
    { id: 't', kind: 'text', x: 0.1, y: 0.1, text: "it's 50% [done]; ok", color: '#ffffff', startMs: 0, endMs: 1000 },
    { id: 'bl', kind: 'blur', x: 0.5, y: 0.5, w: 0.25, h: 0.25, startMs: 0, endMs: 1000 },
    { id: 'z', kind: 'zoom', x: 0.7, y: 0.7, scale: 2, startMs: 200, endMs: 1000, easeMs: 200 },
  ])

  it('rasterises boxes, highlights and strokes where the track puts them', () => {
    const c = new Canvas(100, 50)
    drawFrame(c, items.items, 100)
    const png = decode(encodePng(c))
    expect(png.width).toBe(100)
    expect(png.pixel(25, 25)).toEqual([255, 0, 0, 255]) // the box's left edge
    expect(png.pixel(50, 25)[3]).toBe(0) // inside the box is clear
    expect(png.pixel(2, 2)).toEqual([0, 255, 0, 77]) // the highlight, 30%
    expect(png.pixel(50, 45)[3]).toBe(0) // the stroke has not started
    const later = new Canvas(100, 50)
    drawFrame(later, items.items, 700)
    expect(decode(encodePng(later)).pixel(50, 45)).toEqual([0, 0, 255, 255])
  })

  it('writes one file per distinct picture and an ffconcat with the right durations', async () => {
    const dir = await tempDir('formrec-annotate-')
    const out = await renderOverlay(items, dir, { width: 64, height: 36, durationMs: 1000, fps: 10 })
    expect(out.frames).toBe(10)
    expect(out.files).toEqual(['overlay-0.png', 'overlay-1.png', 'overlay-2.png'])
    const concat = await readFile(out.concat, 'utf8')
    expect(concat).toBe('ffconcat version 1.0\nfile overlay-0.png\nduration 0.500000\nfile overlay-1.png\nduration 0.100000\nfile overlay-2.png\nduration 0.300000\nfile overlay-1.png\nduration 0.100000\nfile overlay-1.png\n')
    expect((await readdir(dir)).sort()).toEqual(['overlay-0.png', 'overlay-1.png', 'overlay-2.png', 'overlay.ffconcat'])
    await expect(renderOverlay(items, dir, { width: 1, height: 36, durationMs: 1000 })).rejects.toThrow(/size/)
  })

  it('writes an FFmpeg graph with timed blur, drawtext from files, and the player\'s zoom easing', () => {
    const { script, textFiles } = filterScript(items, { width: 640, height: 360, durationMs: 1000, fps: 25 })
    expect(textFiles).toEqual([{ name: 'text-0.txt', text: "it's 50% [done]; ok" }])
    expect(script).toContain("boxblur=")
    expect(script).toContain("enable='between(t\\,0\\,1)'")
    expect(script).toContain('drawtext=textfile=text-0.txt:expansion=none')
    expect(script).not.toContain('50%') // text never enters the graph
    expect(script).toContain('zoompan=')
    expect(script.trim().endsWith('[annotated]')).toBe(true)
    expect(zoomExpressions([])).toBeUndefined()
  })

  it.skipIf(!hasFfmpeg())('exports a video FFmpeg accepts, zoomed and annotated', async () => {
    const dir = await tempDir('formrec-annotate-ff-')
    const ex = await prepareExport(items, dir, { width: 160, height: 90, durationMs: 1000, fps: 10 })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:size=160x90:rate=10:duration=1', '-y', 'src.mp4'], { cwd: dir })
    const args = ex.args.map((a) => (a === '{input}' ? 'src.mp4' : a === '{output}' ? 'out.mp4' : a))
    execFileSync('ffmpeg', ['-v', 'error', ...args], { cwd: dir })
    const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'csv=p=0', 'out.mp4'], { cwd: dir, encoding: 'utf8' }).trim()
    expect(probe).toBe('160,90,10')
    expect(existsSync(path.join(dir, 'text-0.txt'))).toBe(true)
  })
})

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

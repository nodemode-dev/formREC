/**
 * The camera bubble's frame and the landscape shape in edit's export match the player (docs/parity/effects.md, rows
 * R1-15 and R1-20). Real FFmpeg exports at 1080p of a grey picture with a red camera, one per frame style (on a rounded
 * square) and one landscape bubble; the player's frame is drawn in Chromium by the real web/styles/effects.css on a
 * 1920x1080 stage from the same layout (shared bubbleVars), and the two pictures are compared: the ring's colour at its
 * midpoint, the camera inside, where the outer edge of the frame lies on rays out of the centre (within 2 px), and, for
 * the glow, its fade along them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { Library } from '../src/store/library.js'
import { defaultEffects, bubbleRect, type Bubble } from '../src/features/effects/schema.js'
import { serviceFor } from '../src/features/edit/index.js'
import { frameLayer } from '../src/features/edit/bubble-frame.js'
import { bubbleVars } from '../shared/effects-layout.js'
import { describeMedia, ff, FFMPEG } from './edit-helpers.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const W = 1920
const H = 1080
const GREEN = '#22c55e'
const GREY = 128

type Pixels = (x: number, y: number) => [number, number, number]

function decode(args: string[], w: number, h: number): Pixels {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 256 * 1024 * 1024 })
  return (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i]!, raw[i + 1]!, raw[i + 2]!] }
}

const LAYOUTS: Record<string, Bubble> = {
  none: { shape: 'rounded', size: 4, position: { corner: 'top-left' }, frame: { style: 'none', color: GREEN } },
  ring: { shape: 'rounded', size: 4, position: { corner: 'top-left' }, frame: { style: 'ring', color: GREEN } },
  thick: { shape: 'rounded', size: 4, position: { x: 0.5, y: 0.5 }, frame: { style: 'thick', color: '#ef4444' } },
  glow: { shape: 'circle', size: 4, position: { corner: 'bottom-right' }, frame: { style: 'glow', color: '#3b82f6' } },
  double: { shape: 'square', size: 4, position: { corner: 'top-right' }, frame: { style: 'double', color: '#ffffff' } },
  landscape: { shape: 'landscape', size: 3, position: { corner: 'bottom-left' }, frame: { style: 'thick', color: '#f59e0b' } },
}

let library: Library
let browser: Browser
const exported = new Map<string, Pixels>()
const player = new Map<string, Pixels>()

async function playerFrame(layout: Bubble): Promise<Pixels> {
  const css = await readFile(path.join(ROOT, 'web', 'styles', 'effects.css'), 'utf8')
  const vars = Object.entries(bubbleVars(layout)).map(([k, v]) => `${k}:${v}`).join(';')
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 })
  await page.setContent(`<!doctype html><style>${css}
    html,body{margin:0;background:#808080}
    .stage{position:relative;width:${W}px;height:${H}px;background:#808080}
    .composed{position:absolute;inset:0}
    .bubble{background:#ff0000}
  </style><div class="rv"><div class="stage" data-effects-bubble="${layout.shape}" data-effects-frame="${layout.frame.style}" style="${vars};--fx-frame-color:${layout.frame.color}"><div class="composed"><div class="bubble"></div></div></div></div>`)
  const png = path.join(await tempDir('formrec-frame-'), 'player.png')
  await page.screenshot({ path: png })
  await page.close()
  return decode(['-i', png], W, H)
}

beforeAll(async () => {
  process.env.FORMREC_EDIT_POSTERS = '0'
  const dir = await tempDir('formrec-frame-lib-')
  library = new Library(dir)
  browser = await chromium.launch()
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    const id = `frame-${name}`
    const folder = await library.prepare(id)
    ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=10:d=2', '-c:v', 'libvpx', '-b:v', '400k', path.join(folder, 'track-h-screen.webm'))
    ff('-f', 'lavfi', '-i', 'color=c=0xff0000:s=160x120:r=10:d=2', '-c:v', 'libvpx', '-b:v', '400k', path.join(folder, 'track-h-camera.webm'))
    const track = (tid: string, kind: 'screen' | 'camera') => ({ id: tid, kind, person: 'Host', host: true, file: `track-${tid}.webm`, offsetMs: 0, durationMs: 2000, bytes: 1, complete: true })
    await library.save({
      formrec: 1, id, title: name, summary: '', source: 'person', createdAt: '2026-11-10T12:00:00.000Z', mode: 'screen', video: 'track-h-screen.webm',
      tracks: [track('h-screen', 'screen'), track('h-camera', 'camera')], durationMs: 2000, chapters: [],
    })
    await writeFile(path.join(folder, 'effects.json'), JSON.stringify({ ...defaultEffects(), bubble: layout }))
    const job = await (await serviceFor(library).startExport(id, { format: 'mp4', height: 1080 })).done
    if (job.error) throw new Error(job.error)
    const file = path.join(folder, job.file!)
    const dims = /(\d{3,5})x(\d{3,5})/.exec(describeMedia(file).video ?? '')!
    expect([Number(dims[1]), Number(dims[2])]).toEqual([W, H])
    exported.set(name, decode(['-ss', '1', '-i', file], W, H))
    player.set(name, await playerFrame(layout))  }
}, 900_000)

afterAll(async () => { await browser?.close() })

const differs = (a: [number, number, number], b: [number, number, number], by = 40): boolean => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) > by

/** How far from the centre, along a ray at angle `deg`, the picture first leaves the grey (the frame's or the bubble's outer edge). */
function reach(px: Pixels, cx: number, cy: number, deg: number, from: number, to: number): number {
  const a = (deg * Math.PI) / 180
  for (let r = from; r < to; r += 0.5) {
    if (differs(px(cx + Math.cos(a) * r, cy + Math.sin(a) * r), [GREY, GREY, GREY], 24)) return r
  }
  return to
}

const hex = (c: string): [number, number, number] => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)]

describe('the bubble frame in an export matches the player', () => {
  for (const name of ['none', 'ring', 'thick', 'glow', 'double', 'landscape']) {
    it(`${name}: the camera inside, the frame colour at the ring, and the outer edge where the player has it`, () => {
      const layout = LAYOUTS[name]!
      const box = bubbleRect(layout, W, H)
      const cx = box.x + box.width / 2
      const cy = box.y + box.height / 2
      const out = exported.get(name)!
      const ref = player.get(name)!
      // The camera is inside, in both.
      expect(differs(out(cx, cy), [255, 0, 0], 30)).toBe(false)
      expect(differs(ref(cx, cy), [255, 0, 0], 30)).toBe(false)
      // The edge of the whole thing (camera plus frame) on rays toward the four sides and the diagonals.
      const edges: number[] = []
      for (const deg of [0, 90, 180, 270, 45, 135, 225, 315]) {
        const a = reach(out, cx, cy, deg, 4, 700)
        const b = reach(ref, cx, cy, deg, 4, 700)
        edges.push(a - b)
        // The camera's own picture may sit at a pixel or two of the box (the export keeps its sizes even); the frame
        // around it is drawn at the player's width, so the outer edge is within 2 px (the glow's tail within 4).
        expect(Math.abs(a - b), `${name} at ${deg} degrees: export ${a}, player ${b}`).toBeLessThanOrEqual(name === 'glow' ? 4 : 2)
      }
      expect(edges.length).toBe(8)
      if (layout.frame.style === 'none') {
        // No frame: the picture just outside the box stays grey.
        const px = out(box.x + box.width + 3, cy)
        expect(differs(px, [GREY, GREY, GREY], 12)).toBe(false)
        return
      }
      // The frame's colour at the middle of the ring, to the right of the box (a ring), or a pixel past it (glow).
      const midOut = layout.frame.style === 'thick' ? 3 : layout.frame.style === 'double' ? 1 : layout.frame.style === 'glow' ? 2 : 1
      const sample = (px: Pixels) => px(cx + (name === 'landscape' || layout.shape !== 'circle' ? box.width / 2 : box.width / 2) + midOut + 0.5, cy)
      // 4:2:0 video smears a thin ring's colour, so the export's pixel is judged as nearer the frame's colour than the grey,
      // and for the glow as close to the player's.
      const dist = (p: [number, number, number], q: [number, number, number]): number => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
      const want = layout.frame.style === 'glow' ? sample(ref) : hex(layout.frame.color)
      expect(dist(sample(out), want), `${name}: ${sample(out)} against ${want}`).toBeLessThan(dist(sample(out), [GREY, GREY, GREY]))
      if (layout.frame.style === 'glow') expect(dist(sample(out), want)).toBeLessThan(40)
    })
  }

  it('the glow fades with distance as the player\'s blur does', () => {
    const layout = LAYOUTS['glow']!
    const box = bubbleRect(layout, W, H)
    const cx = box.x + box.width / 2
    const cy = box.y + box.height / 2
    const out = exported.get('glow')!
    const ref = player.get('glow')!
    const blue = hex('#3b82f6')
    // Mix of blue over grey: the share of blue read back from the red channel, 0 (grey) to 1 (blue).
    const share = (p: [number, number, number]): number => (GREY - p[0]) / (GREY - blue[0])
    let last = 2
    for (const d of [2, 6, 10, 14, 18, 22, 26]) {
      const x = cx - box.width / 2 - d
      const a = out(x, cy)
      const b = ref(x, cy)
      expect(Math.abs(share(a) - share(b)), `glow ${d} px out: export ${a}, player ${b}`).toBeLessThan(0.14)
      expect(share(a)).toBeLessThanOrEqual(last + 0.03)
      last = share(a)
    }
    expect(share(out(cx - box.width / 2 - 2, cy))).toBeGreaterThan(0.5)
    expect(share(out(cx - box.width / 2 - 28, cy))).toBeLessThan(0.1)
  })

  it('the landscape bubble is 16:9 with its own size steps', () => {
    const box = bubbleRect(LAYOUTS['landscape']!, W, H)
    expect(box.width).toBe(Math.round(W * 0.27))
    expect(Math.abs(box.width / box.height - 16 / 9)).toBeLessThan(0.02)
    const out = exported.get('landscape')!
    // Just inside each side of the box the camera shows; just outside the frame (3 px at 1080p) the grey.
    expect(differs(out(box.x + 8, box.y + box.height / 2), [255, 0, 0], 30)).toBe(false)
    expect(differs(out(box.x + box.width / 2, box.y + 6), [255, 0, 0], 30)).toBe(false)
    expect(differs(out(box.x + box.width / 2, box.y - 12), [GREY, GREY, GREY], 14)).toBe(false)
  })

  it('makes the same frame layer every time', () => {
    const box = { width: 400, height: 225, radius: 24 }
    expect(frameLayer(box, 'double', '#ffffff', 1080)).toEqual(frameLayer(box, 'double', '#ffffff', 1080))
    expect(frameLayer(box, 'none', '#ffffff', 1080)).toBeUndefined()
  })
})

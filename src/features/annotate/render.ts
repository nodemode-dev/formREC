/**
 * The annotate track for export: what the edit feature's export calls to put annotations into a rendered video.
 * The track is never burnt into the source; an export draws it on its own copy. See docs/parity/annotate.md.
 *
 * Two parts, used together:
 * - renderOverlay: transparent PNG frames (strokes, highlighter, boxes, arrows, highlights, click ripples, confetti) at
 *   the export's size and frame rate, written once per distinct picture and listed in an ffconcat file with their
 *   durations, so a long recording with a few drawings writes a few files, not one per frame.
 * - filterScript: an FFmpeg filter graph (for -filter_complex_script) that blurs the blur areas (crop, boxblur,
 *   overlay, timed with enable), lays the PNG overlay on, writes the text callouts (drawtext from text files, never
 *   from text pasted into the graph) and zooms (zoompan with the same easing as the player).
 *
 * The frame math is shared/annotate-math.ts, the file the player and studio draw with, so the export matches.
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import {
  CONFETTI_COLORS, alpha, arrowHead, confetti, drawnAt, ripple, strokeCount, type Item, type Track, type Zoom,
} from '../../../shared/annotate-math.js'

export interface RenderOptions {
  /** The export's picture size in pixels. */
  width: number
  height: number
  durationMs: number
  /** Frames per second of the overlay (default 30). */
  fps?: number
}

export interface Overlay {
  /** The ffconcat file listing the PNG frames and how long each shows (an FFmpeg input: -f concat -safe 0 -i <it>). */
  concat: string
  /** The PNG files written (overlay-<n>.png), each a distinct picture. */
  files: string[]
  /** How many frames the overlay spans at fps. */
  frames: number
}

// ---------------------------------------------------------------------------------------------------------------
// A small RGBA rasteriser: enough for strokes, boxes, arrows, rings and confetti, antialiased at the edges.

type RGB = [number, number, number]
const rgb = (hex: string): RGB => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]

export class Canvas {
  readonly data: Uint8Array
  constructor(readonly width: number, readonly height: number) {
    this.data = new Uint8Array(width * height * 4)
  }

  /** Blend a colour over pixel (x, y) with coverage a (0..1), "source over" in straight alpha. */
  blend(x: number, y: number, c: RGB, a: number): void {
    if (a <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return
    const i = (y * this.width + x) * 4
    const d = this.data
    const da = d[i + 3]! / 255
    const oa = a + da * (1 - a)
    if (oa <= 0) return
    for (let k = 0; k < 3; k++) d[i + k] = Math.round((c[k]! * a + d[i + k]! * da * (1 - a)) / oa)
    d[i + 3] = Math.round(oa * 255)
  }

  /** Visit the pixels of a box, clipped to the canvas. */
  private each(x0: number, y0: number, x1: number, y1: number, fn: (x: number, y: number) => void): void {
    const ax = Math.max(0, Math.floor(x0)), ay = Math.max(0, Math.floor(y0))
    const bx = Math.min(this.width - 1, Math.ceil(x1)), by = Math.min(this.height - 1, Math.ceil(y1))
    for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) fn(x, y)
  }

  /** A thick line with round ends (a capsule). */
  line(x1: number, y1: number, x2: number, y2: number, r: number, c: RGB, a: number): void {
    const dx = x2 - x1, dy = y2 - y1
    const len2 = dx * dx + dy * dy
    this.each(Math.min(x1, x2) - r - 1, Math.min(y1, y2) - r - 1, Math.max(x1, x2) + r + 1, Math.max(y1, y2) + r + 1, (x, y) => {
      const px = x + 0.5, py = y + 0.5
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2))
      const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
      this.blend(x, y, c, a * Math.max(0, Math.min(1, r - d + 0.5)))
    })
  }

  /** A polyline drawn so overlapping segments do not darken (highlighter): coverage is the max over segments. */
  polyline(points: [number, number][], r: number, c: RGB, a: number): void {
    if (points.length === 1) points = [points[0]!, points[0]!]
    const xs = points.map((p) => p[0]), ys = points.map((p) => p[1])
    const x0 = Math.min(...xs) - r - 1, y0 = Math.min(...ys) - r - 1
    const x1 = Math.max(...xs) + r + 1, y1 = Math.max(...ys) + r + 1
    this.each(x0, y0, x1, y1, (x, y) => {
      const px = x + 0.5, py = y + 0.5
      let best = Infinity
      for (let i = 1; i < points.length; i++) {
        const [ax, ay] = points[i - 1]!, [bx, by] = points[i]!
        const dx = bx - ax, dy = by - ay
        const len2 = dx * dx + dy * dy
        const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
        best = Math.min(best, Math.hypot(px - (ax + t * dx), py - (ay + t * dy)))
      }
      this.blend(x, y, c, a * Math.max(0, Math.min(1, r - best + 0.5)))
    })
  }

  fillRect(x: number, y: number, w: number, h: number, c: RGB, a: number): void {
    this.each(x, y, x + w - 1, y + h - 1, (px, py) => this.blend(px, py, c, a))
  }

  /** A ring: pixels whose distance from the centre is within half of t of r. */
  ring(cx: number, cy: number, r: number, t: number, c: RGB, a: number): void {
    this.each(cx - r - t, cy - r - t, cx + r + t, cy + r + t, (x, y) => {
      const d = Math.abs(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - r)
      this.blend(x, y, c, a * Math.max(0, Math.min(1, t / 2 - d + 0.5)))
    })
  }

  disc(cx: number, cy: number, r: number, c: RGB, a: number): void {
    this.each(cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1, (x, y) => {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy)
      this.blend(x, y, c, a * Math.max(0, Math.min(1, r - d + 0.5)))
    })
  }

  triangle(p: [number, number][], c: RGB, a: number): void {
    const [A, B, C] = p as [[number, number], [number, number], [number, number]]
    const side = (P: [number, number], Q: [number, number], x: number, y: number): number => (Q[0] - P[0]) * (y - P[1]) - (Q[1] - P[1]) * (x - P[0])
    const area = side(A, B, C[0], C[1])
    this.each(Math.min(A[0], B[0], C[0]), Math.min(A[1], B[1], C[1]), Math.max(A[0], B[0], C[0]), Math.max(A[1], B[1], C[1]), (x, y) => {
      const px = x + 0.5, py = y + 0.5
      const s1 = side(A, B, px, py), s2 = side(B, C, px, py), s3 = side(C, A, px, py)
      const inside = area >= 0 ? s1 >= 0 && s2 >= 0 && s3 >= 0 : s1 <= 0 && s2 <= 0 && s3 <= 0
      if (inside) this.blend(x, y, c, a)
    })
  }

  /** A rotated square (a confetti piece). */
  piece(cx: number, cy: number, s: number, rot: number, c: RGB, a: number): void {
    const cos = Math.cos(rot), sin = Math.sin(rot)
    this.each(cx - s, cy - s, cx + s, cy + s, (x, y) => {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy
      const u = dx * cos + dy * sin, v = -dx * sin + dy * cos
      if (Math.abs(u) <= s / 2 && Math.abs(v) <= s / 4) this.blend(x, y, c, a)
    })
  }

  empty(): boolean {
    for (let i = 3; i < this.data.length; i += 4) if (this.data[i] !== 0) return false
    return true
  }
}

/** Draw the items of the track that the PNG overlay carries, as they are at ms. Text, blur and zoom go to FFmpeg. */
export function drawFrame(canvas: Canvas, items: readonly Item[], ms: number): void {
  const W = canvas.width, H = canvas.height
  for (const item of drawnAt(items, ms)) {
    const a = alpha(item, ms)
    if (a <= 0) continue
    switch (item.kind) {
      case 'stroke': {
        const pts = item.points.slice(0, strokeCount(item, ms)).map((p): [number, number] => [p[0] * W, p[1] * H])
        const r = Math.max(0.75, (item.width * W) / 2)
        canvas.polyline(pts, r, rgb(item.color), a * (item.tool === 'highlighter' ? 0.38 : 1))
        break
      }
      case 'box': {
        const r = Math.max(0.75, ((item.width ?? 0.004) * W) / 2)
        const [x0, y0, x1, y1] = [item.x * W, item.y * H, (item.x + item.w) * W, (item.y + item.h) * H]
        const c = rgb(item.color)
        if (item.fill) canvas.fillRect(x0, y0, x1 - x0, y1 - y0, c, a * 0.18)
        canvas.polyline([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]], r, c, a)
        break
      }
      case 'arrow': {
        const r = Math.max(0.75, ((item.width ?? 0.005) * W) / 2)
        const [x1, y1, x2, y2] = [item.x1 * W, item.y1 * H, item.x2 * W, item.y2 * H]
        const head = Math.max(r * 5, 8)
        const [l, rr] = arrowHead(x1, y1, x2, y2, head)
        const c = rgb(item.color)
        const back = Math.hypot(x2 - x1, y2 - y1) > head ? [x2 - (x2 - x1) * (head * 0.6) / Math.hypot(x2 - x1, y2 - y1), y2 - (y2 - y1) * (head * 0.6) / Math.hypot(x2 - x1, y2 - y1)] : [x2, y2]
        canvas.line(x1, y1, back[0]!, back[1]!, r, c, a)
        canvas.triangle([[x2, y2], l, rr], c, a)
        break
      }
      case 'highlight':
        canvas.fillRect(item.x * W, item.y * H, item.w * W, item.h * H, rgb(item.color ?? '#ffd400'), a * 0.3)
        break
      case 'click': {
        const { r, a: ra } = ripple(item, ms)
        const c = rgb(item.color ?? '#ffd400')
        canvas.disc(item.x * W, item.y * H, 0.012 * H, c, a * ra * 0.55)
        canvas.ring(item.x * W, item.y * H, r * H, Math.max(2, 0.006 * H), c, a * ra)
        break
      }
      case 'confetti':
        for (const p of confetti(item, ms)) canvas.piece(p.x * W, p.y * H, Math.max(4, 0.014 * H), p.rot, rgb(CONFETTI_COLORS[p.color]!), p.a * a)
        break
      default:
        break
    }
  }
}

/** A PNG (8-bit RGBA, no interlace) of the canvas. */
export function encodePng(canvas: Canvas): Buffer {
  const { width, height, data } = canvas
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0
    raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1)
  }
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(body.length, 0)
    head.write(type, 4, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0)
    return Buffer.concat([head, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function checkSize(opts: RenderOptions): Required<RenderOptions> {
  const fps = opts.fps ?? 30
  if (!Number.isInteger(opts.width) || !Number.isInteger(opts.height) || opts.width < 2 || opts.height < 2 || opts.width > 7680 || opts.height > 4320) {
    throw new Error('the export size must be whole pixels between 2 and 7680 x 4320')
  }
  if (!(fps > 0 && fps <= 120)) throw new Error('fps must be between 1 and 120')
  if (!(opts.durationMs > 0)) throw new Error('durationMs must be above 0')
  return { ...opts, fps }
}

/** Items the PNG overlay draws (not text, blur or zoom). */
const PNG_KINDS = new Set(['stroke', 'box', 'arrow', 'highlight', 'click', 'confetti'])

/**
 * Write the PNG overlay frames into outDir (overlay-<n>.png and overlay.ffconcat). Frames with nothing on them share
 * one transparent file; identical consecutive frames are one entry with a longer duration.
 */
export async function renderOverlay(track: Track, outDir: string, options: RenderOptions): Promise<Overlay> {
  const opts = checkSize(options)
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  const items = track.items.filter((i) => PNG_KINDS.has(i.kind))
  const frames = Math.max(1, Math.ceil((opts.durationMs / 1000) * opts.fps))
  const step = 1 / opts.fps
  const byHash = new Map<string, string>()
  const files: string[] = []
  const entries: { file: string; frames: number }[] = []
  const store = async (canvas: Canvas): Promise<string> => {
    const hash = createHash('sha1').update(canvas.data).digest('hex')
    const known = byHash.get(hash)
    if (known) return known
    const name = `overlay-${files.length}.png`
    await writeFile(path.join(outDir, name), encodePng(canvas), { mode: 0o600 })
    files.push(name)
    byHash.set(hash, name)
    return name
  }
  let emptyName: string | undefined
  for (let f = 0; f < frames; f++) {
    const ms = Math.round((f * 1000) / opts.fps)
    let name: string
    if (drawnAt(items, ms).length === 0) {
      emptyName ??= await store(new Canvas(opts.width, opts.height))
      name = emptyName
    } else {
      const canvas = new Canvas(opts.width, opts.height)
      drawFrame(canvas, items, ms)
      name = await store(canvas)
    }
    const last = entries[entries.length - 1]
    if (last && last.file === name) last.frames++
    else entries.push({ file: name, frames: 1 })
  }
  const lines = ['ffconcat version 1.0']
  for (const e of entries) lines.push(`file ${e.file}`, `duration ${(e.frames * step).toFixed(6)}`)
  // The concat demuxer drops the last entry's duration unless the file is listed once more.
  lines.push(`file ${entries[entries.length - 1]!.file}`)
  const concat = path.join(outDir, 'overlay.ffconcat')
  await writeFile(concat, `${lines.join('\n')}\n`, { mode: 0o600 })
  return { concat, files, frames }
}

// ---------------------------------------------------------------------------------------------------------------
// The FFmpeg filter graph.

const num = (v: number): string => (Math.round(v * 1e6) / 1e6).toString()
const sec = (ms: number): string => num(ms / 1000)
const between = (i: { startMs: number; endMs: number }): string => `between(t\\,${sec(i.startMs)}\\,${sec(i.endMs)})`

/** The zoom as an FFmpeg expression of `it` (the input frame's time): 1 outside zooms, eased like viewAt. */
export function zoomExpressions(items: readonly Item[]): { z: string; x: string; y: string } | undefined {
  const zooms = items.filter((i): i is Zoom => i.kind === 'zoom').sort((a, b) => a.startMs - b.startMs)
  if (zooms.length === 0) return undefined
  // k(t) for one zoom: smoothstep of min((t-s)/e, (e2-t)/e), clipped to 0..1.
  const k = (z: Zoom): string => {
    const e = Math.max(0.001, Math.min(z.easeMs ?? 600, (z.endMs - z.startMs) / 2) / 1000)
    const u = `clip(min((it-${sec(z.startMs)})/${num(e)}\\,(${sec(z.endMs)}-it)/${num(e)})\\,0\\,1)`
    return `(${u}*${u}*(3-2*${u}))`
  }
  // Later zooms win where they overlap, as in viewAt: nest from the last.
  const pick = (f: (z: Zoom) => string, rest: string): string => zooms.reduce((acc, z) => `if(between(it\\,${sec(z.startMs)}\\,${sec(z.endMs)})\\,${f(z)}\\,${acc})`, rest)
  const z = pick((zz) => `(1+${num(zz.scale - 1)}*${k(zz)})`, '1')
  const cx = pick((zz) => `(0.5+${num(zz.x - 0.5)}*${k(zz)})`, '0.5')
  const cy = pick((zz) => `(0.5+${num(zz.y - 0.5)}*${k(zz)})`, '0.5')
  return {
    z,
    x: `clip(${cx}*iw-iw/zoom/2\\,0\\,iw-iw/zoom)`,
    y: `clip(${cy}*ih-ih/zoom/2\\,0\\,ih-ih/zoom)`,
  }
}

export interface FilterOptions extends RenderOptions {
  /** A font for drawtext (a .ttf or .otf path); FFmpeg's fontconfig default is used when absent. */
  fontFile?: string
  /** The overlay input's index in the FFmpeg command (default 1: the source is 0, the ffconcat overlay is 1). */
  overlayInput?: number
}

export interface Filter {
  /** The graph for -filter_complex_script, reading [0:v] and writing [annotated]. */
  script: string
  /** The text callouts' files the graph's drawtext reads (name relative to outDir, and the text). */
  textFiles: { name: string; text: string }[]
}

/**
 * drawtext's alpha (it covers the plate too) as the player's `alpha` for a text item: up over fadeMs after the start,
 * down over fadeMs before the end, whichever is lower. Nothing when the item has no fade.
 */
function textAlpha(t: { startMs: number; endMs: number; fadeMs?: number }): string {
  const fade = t.fadeMs ?? 0
  if (fade <= 0) return ''
  const f = num(fade / 1000)
  return `:alpha='min(clip((t-${sec(t.startMs)})/${f}\\,0\\,1)\\,clip((${sec(t.endMs)}-t)/${f}\\,0\\,1))'`
}

const fontOpt = (f: string | undefined): string => (f ? `:fontfile='${f.replace(/[\\':]/g, (c) => `\\${c}`)}'` : '')

/** The FFmpeg filter graph for the track. Text files are referenced by bare name: run FFmpeg with outDir as its cwd. */
export function filterScript(track: Track, options: FilterOptions): Filter {
  const opts = { ...options, ...checkSize(options) }
  const W = opts.width, H = opts.height
  const px =(v: number, of: number): number => Math.round(v * of)
  const even = (v: number): number => Math.max(2, v - (v % 2))
  const steps: string[] = [`[0:v]scale=${W}:${H},setsar=1,format=yuv420p[s0]`]
  let cur = 's0'
  let n = 0
  const next = (): string => `s${++n}`
  for (const b of track.items.filter((i) => i.kind === 'blur')) {
    if (b.kind !== 'blur') continue
    const w = even(px(b.w, W)), h = even(px(b.h, H))
    const radius = Math.max(1, Math.min(Math.floor(Math.min(w, h) / 2) - 1, Math.round((b.strength ?? 0.6) * 0.04 * H)))
    const a = next(), c = next(), out = next()
    steps.push(`[${cur}]split[${a}][${c}]`)
    steps.push(`[${c}]crop=${w}:${h}:${px(b.x, W)}:${px(b.y, H)},boxblur=${radius}:2[${c}b]`)
    steps.push(`[${a}][${c}b]overlay=${px(b.x, W)}:${px(b.y, H)}:enable='${between(b)}'[${out}]`)
    cur = out
  }
  const overlay = next()
  steps.push(`[${opts.overlayInput ?? 1}:v]format=rgba,setpts=PTS-STARTPTS[ov]`)
  steps.push(`[${cur}][ov]overlay=0:0:eof_action=pass:format=auto[${overlay}]`)
  cur = overlay
  const textFiles: { name: string; text: string }[] = []
  for (const t of track.items) {
    if (t.kind !== 'text') continue
    const name = `text-${textFiles.length}.txt`
    textFiles.push({ name, text: t.text })
    const size = Math.max(8, Math.round((t.size ?? 0.045) * H))
    const plate = t.plate === false ? '' : `:box=1:boxcolor=0x000000@0.62:boxborderw=${Math.round(size * 0.35)}`
    const out = next()
    steps.push(`[${cur}]drawtext=textfile=${name}:expansion=none${fontOpt(opts.fontFile)}:fontsize=${size}:fontcolor=0x${t.color.slice(1)}:x=${px(t.x, W)}:y=${px(t.y, H)}${plate}${textAlpha(t)}:enable='${between(t)}'[${out}]`)
    cur = out
  }
  const zoom = zoomExpressions(track.items)
  if (zoom) {
    const out = next()
    steps.push(`[${cur}]zoompan=z='${zoom.z}':x='${zoom.x}':y='${zoom.y}':d=1:s=${W}x${H}:fps=${opts.fps}[${out}]`)
    cur = out
  }
  steps.push(`[${cur}]null[annotated]`)
  return { script: `${steps.join(';\n')}\n`, textFiles }
}

export interface Export {
  dir: string
  overlay: Overlay
  /** The filter graph file (-filter_complex_script). */
  filter: string
  /** FFmpeg's arguments; put the source path where '{input}' is and the output where '{output}' is, run in dir. */
  args: string[]
}

/**
 * Everything an export needs, written into outDir: the PNG overlay, the text files, the filter graph, and FFmpeg's
 * arguments. Run `ffmpeg` with cwd = outDir. The source's audio is copied as it is.
 */
export async function prepareExport(track: Track, outDir: string, options: FilterOptions): Promise<Export> {
  const overlay = await renderOverlay(track, outDir, options)
  const { script, textFiles } = filterScript(track, options)
  for (const t of textFiles) await writeFile(path.join(outDir, t.name), t.text, { mode: 0o600 })
  const filter = path.join(outDir, 'annotate.filter')
  await writeFile(filter, script, { mode: 0o600 })
  return {
    dir: outDir,
    overlay,
    filter,
    args: [
      '-y', '-i', '{input}', '-f', 'concat', '-safe', '0', '-i', 'overlay.ffconcat',
      '-filter_complex_script', 'annotate.filter', '-map', '[annotated]', '-map', '0:a?',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', sec(options.durationMs), '{output}',
    ],
  }
}

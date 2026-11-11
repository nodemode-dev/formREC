/**
 * Take what the freshness check keeps of one step (wtdiff): find the element the step points at, fingerprint its
 * region (fingerprint.ts), screenshot the region and hash the picture. The same code runs when a walkthrough is
 * recorded (the baseline) and when it is checked, so the two are comparable.
 *
 * The picture is hashed in a browser page of its own (a canvas can scale and read pixels; Node has no image decoder
 * without a dependency): a 9x8 grey grid gives a 64-bit difference hash, and a 4x4 colour grid catches a change of
 * colour the hash cannot see. Places the recorder's overlay covered at record time (the caption bar, the cursor, the
 * ring) are painted over in grey before hashing, at record time and again at check time, so the overlay is never
 * mistaken for a change.
 */
import type { Browser, Page } from 'playwright'
import type { Step, Target } from '../model/walkthrough.js'
import { locate } from '../runner/locate.js'
import { withDeadline } from '../runner/headless.js'
import { scrubText } from '../runner/redact.js'
import { FINGERPRINT_SCRIPT, FingerprintSchema, scriptFunction, type Box, type Fingerprint } from './fingerprint.js'
import type { Now } from './compare.js'

export const FIND_TIMEOUT_MS = 2_500
export const SNAP_DEADLINE_MS = 15_000
export const SHOT_MAX = { width: 800, height: 500 }
/** Pixels of the surroundings kept around the element in its picture. */
export const PICTURE_MARGIN = 16

/** A place in the picture that is not compared, relative to the picture's top left. */
export type Ignore = Box

export interface Snapshot extends Now {
  stepId: string
  /** The region's picture (PNG), when one could be taken. */
  png?: Buffer
  width?: number
  height?: number
  /** Where the overlay was, to be left out again when this step is checked. */
  ignore: Ignore[]
}

/** The element a step is about: its highlight or its action's target; the whole page when it has none. */
export function focusOf(step: Step): Target | undefined {
  const action = step.action
  // A waitFor is about something that is not there yet (or goes away): its failure is the action's, not the target's.
  if (action?.kind === 'waitFor') return step.highlight
  return step.highlight ?? (action && 'target' in action ? action.target : undefined)
}

const HASH_SCRIPT = String.raw`async ({ b64, ignore }) => {
  const img = new Image()
  img.src = 'data:image/png;base64,' + b64
  await img.decode()
  const w = img.naturalWidth, h = img.naturalHeight
  const full = document.createElement('canvas'); full.width = w; full.height = h
  const fc = full.getContext('2d', { willReadFrequently: true })
  fc.drawImage(img, 0, 0)
  fc.fillStyle = '#808080'
  for (const r of ignore) fc.fillRect(r.x, r.y, r.width, r.height)
  const small = (cols, rows) => {
    const c = document.createElement('canvas'); c.width = cols; c.height = rows
    const x = c.getContext('2d', { willReadFrequently: true })
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'
    x.drawImage(full, 0, 0, w, h, 0, 0, cols, rows)
    return x.getImageData(0, 0, cols, rows).data
  }
  const g = small(9, 8)
  const lum = (i) => 0.299 * g[i * 4] + 0.587 * g[i * 4 + 1] + 0.114 * g[i * 4 + 2]
  let bits = ''
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += lum(y * 9 + x) > lum(y * 9 + x + 1) ? '1' : '0'
  let hash = ''
  for (let i = 0; i < 64; i += 4) hash += parseInt(bits.slice(i, i + 4), 2).toString(16)
  const t = small(4, 4)
  const tiles = []
  for (let i = 0; i < 16; i++) tiles.push(t[i * 4], t[i * 4 + 1], t[i * 4 + 2])
  return { hash, tiles }
}`

const hashFn = scriptFunction<{ b64: string; ignore: Ignore[] }, Promise<{ hash: string; tiles: number[] }>>(HASH_SCRIPT)
const fingerprintFn = scriptFunction<Element, unknown>(FINGERPRINT_SCRIPT)

/** Hashes pictures in a blank page of its own context; one per run. */
export class Snapshotter {
  private page: Promise<Page> | undefined

  constructor(private readonly browser: Browser) {}

  private hashPage(): Promise<Page> {
    this.page ??= this.browser.newContext().then((c) => c.newPage())
    return this.page
  }

  async hash(png: Buffer, ignore: readonly Ignore[]): Promise<{ hash: string; tiles: number[] }> {
    const page = await this.hashPage()
    return page.evaluate(hashFn, { b64: png.toString('base64'), ignore: [...ignore] })
  }

  async close(): Promise<void> {
    const page = await this.page?.catch(() => undefined)
    await page?.context().close().catch(() => undefined)
    this.page = undefined
  }

  /**
   * Snapshot the step on page. `ignore`: places to paint over (a check passes the baseline's); `overlay`: at record
   * time, also ask the page's overlay where it is drawn and keep that as the places to ignore.
   */
  async snap(page: Page, step: Step, opts: { ignore?: readonly Ignore[]; overlay?: boolean } = {}): Promise<Snapshot> {
    const out: Snapshot = { stepId: step.id, url: page.url(), found: true, ignore: [] }
    try {
      return await withDeadline(this.take(page, step, out, opts), SNAP_DEADLINE_MS, 'the step took too long to look at')
    } catch (error) {
      return { ...out, found: out.found, error: out.error ?? (error as Error).message.split('\n')[0] }
    }
  }

  private async take(page: Page, step: Step, out: Snapshot, opts: { ignore?: readonly Ignore[]; overlay?: boolean }): Promise<Snapshot> {
    const target = focusOf(step)
    const where = target ? locate(page, target) : page.locator('body')
    const present = await where.waitFor({ state: 'attached', timeout: FIND_TIMEOUT_MS }).then(() => true, () => false)
    if (!present) return { ...out, found: false }
    const fp = scrubbed(FingerprintSchema.parse(await where.evaluate(fingerprintFn)))
    const rects = opts.overlay ? await overlayRects(page) : []
    // The picture is the element with a margin of its surroundings: what the viewer is shown, and a change of the
    // element's own colour stays a large part of it (a whole region would dilute it).
    const clip = clipOf(pad(target ? fp.box : fp.regionBox, PICTURE_MARGIN), await viewportOf(page))
    const png = await page.screenshot({ clip, type: 'png', animations: 'allow', caret: 'initial', timeout: 8_000 }).catch(() => undefined)
    const ignore = [...(opts.ignore ?? []), ...rects.map((r) => relative(r, clip))].filter(inside(clip))
    if (!png) return { ...out, fp, ignore }
    const { hash, tiles } = await this.hash(png, ignore)
    return { ...out, fp, png, width: clip.width, height: clip.height, hash, tiles, ignore }
  }
}

/**
 * The fingerprint as it may be kept: the page's text with keys, card numbers and emails replaced by fixed words, in
 * the baseline and in every check alike, so a secret the page shows never reaches the recording's files and the two
 * stay comparable.
 */
export function scrubbed(fp: Fingerprint): Fingerprint {
  return { ...fp, name: scrubText(fp.name), text: scrubText(fp.text), regionText: scrubText(fp.regionText) }
}

async function viewportOf(page: Page): Promise<{ width: number; height: number }> {
  return page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => ({ width: 1280, height: 800 }))
}

/** The part of the region on screen, at most SHOT_MAX, whole pixels; the whole screen when the region is off it. */
export function clipOf(region: Box, view: { width: number; height: number }): Box {
  const x = Math.max(0, Math.floor(region.x))
  const y = Math.max(0, Math.floor(region.y))
  const width = Math.min(Math.ceil(region.x + region.width) - x, view.width - x, SHOT_MAX.width)
  const height = Math.min(Math.ceil(region.y + region.height) - y, view.height - y, SHOT_MAX.height)
  if (width < 8 || height < 8) return { x: 0, y: 0, width: Math.min(view.width, SHOT_MAX.width), height: Math.min(view.height, SHOT_MAX.height) }
  return { x, y, width, height }
}

function pad(b: Box, by: number): Box {
  return { x: b.x - by, y: b.y - by, width: b.width + by * 2, height: b.height + by * 2 }
}

function relative(r: Box, clip: Box): Box {
  return { x: r.x - clip.x, y: r.y - clip.y, width: r.width, height: r.height }
}

function inside(clip: Box): (r: Box) => boolean {
  return (r) => r.x < clip.width && r.y < clip.height && r.x + r.width > 0 && r.y + r.height > 0
}

/** Where the overlay is drawn now; never fails and never waits long (the page can replace the overlay). */
async function overlayRects(page: Page): Promise<Box[]> {
  const ask = page.evaluate(() => {
    const api = (window as unknown as { __formrec?: { rects?: () => unknown } }).__formrec
    const list = typeof api?.rects === 'function' ? api.rects() : []
    return Array.isArray(list) ? list.slice(0, 20) : []
  })
  const list = await withDeadline(ask, 2_000, 'overlay timed out').catch(() => [] as unknown[])
  return list.flatMap((r) => {
    const o = r as Partial<Box>
    return [o.x, o.y, o.width, o.height].every((n) => typeof n === 'number' && Number.isFinite(n))
      ? [{ x: o.x!, y: o.y!, width: o.width!, height: o.height! }]
      : []
  })
}

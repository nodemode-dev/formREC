/**
 * Proof in Chromium (fake camera and microphone) for five studio rows that had no automated test:
 * R1-35 hide controls, R1-43 the teleprompter, R1-57 the Slides layout, R1-37 the self-set limit and R3-01 copy
 * the link after saving. Each takes a real studio take against the real server. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const run = promisify(execFile)
const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'p'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'studio-logic.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

/** Each test gets its own context and always closes it. */
async function withStudio(settings: Record<string, unknown>, work: (page: Page) => Promise<void>, permissions: string[] = []): Promise<void> {
  const context: BrowserContext = await browser.newContext({ permissions: ['camera', 'microphone', ...permissions], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  try {
    const page = await context.newPage()
    const errors: Error[] = []
    page.on('pageerror', (e) => errors.push(e))
    await page.addInitScript((s) => { localStorage.setItem('formrec.studio', JSON.stringify(s)) }, { countdownS: 0, ...settings })
    await page.goto(`${base}/?token=${TOKEN}#/record`)
    await page.locator('[data-view="studio"]').waitFor()
    await work(page)
    expect(errors.map((e) => e.message)).toEqual([])
  } finally {
    await context.close()
  }
}

const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)
const status = (page: Page) => page.locator('[data-studio-status]')
const attr = (loc: Locator, name: string, timeout = 10_000) => expect.poll(() => loc.getAttribute(name), { timeout })
const state = (page: Page, timeout = 10_000) => attr(page.locator('[data-view="studio"]'), 'data-state', timeout)

async function ready(page: Page, dataMode: string): Promise<void> {
  await page.locator(`[data-mode="${dataMode}"]`).click()
  await act(page, 'ready').click()
  await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
}

/** Save a stopped take and return its recording. */
async function save(page: Page): Promise<any> {
  await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
  await act(page, 'save').click()
  await page.waitForURL(/#\/f\//, { timeout: 30_000 })
  return api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)
}

async function stopAndSave(page: Page): Promise<any> {
  await act(page, 'stop').click()
  return save(page)
}

const observeShift = (page: Page) => page.evaluate(() => {
  ;(window as any).__cls = 0
  ;(window as any).__shifts = []
  new PerformanceObserver((list) => {
    for (const e of list.getEntries() as any[]) {
      if (e.hadRecentInput) continue
      ;(window as any).__cls += e.value
      ;(window as any).__shifts.push({ value: e.value, at: Math.round(e.startTime), nodes: e.sources.map((s: any) => `${s.node?.nodeName} ${JSON.stringify(s.node?.textContent)} in ${s.node?.parentElement?.outerHTML?.slice(0, 120)} ${JSON.stringify(s.previousRect)} -> ${JSON.stringify(s.currentRect)}`) })
    }
  }).observe({ type: 'layout-shift', buffered: true })
})

/** A solid-colour PNG, 64 by 36, made with zlib only. */
function solidPng(rgb: [number, number, number]): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const w = 64
  const hgt = 36
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(hgt, 4); head[8] = 8; head[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())])
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: hgt }, () => row)))), chunk('IEND', Buffer.alloc(0))])
}

/** The newest studio screenshot (the composed stage when there is a compositor) as PNG bytes, after pressing the Screenshot tool. */
async function stageShot(page: Page): Promise<Buffer> {
  const before = (await api('/api/studio/screenshots')).screenshots.length
  await act(page, 'screenshot').click()
  await expect.poll(async () => (await api('/api/studio/screenshots')).screenshots.length, { timeout: 10_000 }).toBe(before + 1)
  const newest = (await api('/api/studio/screenshots')).screenshots[0]
  const res = await fetch(`${base}/api/studio/screenshots/${newest.id}/image?token=${TOKEN}`)
  return Buffer.from(await res.arrayBuffer())
}

/** Decode PNG bytes in the page and read pixels at points. */
function pixelsAt(page: Page, png: Buffer, points: [number, number][]): Promise<{ w: number; h: number; px: number[][] }> {
  return page.evaluate(async ({ b64, pts }) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))], { type: 'image/png' }))
    const c = new OffscreenCanvas(bmp.width, bmp.height)
    const g = c.getContext('2d')!
    g.drawImage(bmp, 0, 0)
    return { w: bmp.width, h: bmp.height, px: pts.map(([x, y]) => [...g.getImageData(x, y, 1, 1).data].slice(0, 3)) }
  }, { b64: png.toString('base64'), pts: points })
}

/** How many pixels of a rectangle differ between two PNGs by more than `tol` in any channel. */
function diffPixels(page: Page, a: Buffer, b: Buffer, rect: { x: number; y: number; w: number; h: number }, tol = 24): Promise<{ differing: number; total: number }> {
  return page.evaluate(async ({ a64, b64, r, t }) => {
    const read = async (s: string) => {
      const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0))], { type: 'image/png' }))
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const g = c.getContext('2d')!
      g.drawImage(bmp, 0, 0)
      return g.getImageData(r.x, r.y, r.w, r.h).data
    }
    const [da, db] = [await read(a64), await read(b64)]
    let differing = 0
    for (let i = 0; i < da.length; i += 4) if (Math.abs(da[i]! - db[i]!) > t || Math.abs(da[i + 1]! - db[i + 1]!) > t || Math.abs(da[i + 2]! - db[i + 2]!) > t) differing++
    return { differing, total: da.length / 4 }
  }, { a64: a.toString('base64'), b64: b.toString('base64'), r: rect, t: tol })
}

const near = (got: number[], want: number[], tol = 14) => got.every((v, i) => Math.abs(v - want[i]!) <= tol)

describe('R1-35 hide controls', () => {
  it('hides the record bar while counting down and recording without moving anything, and shows it again when paused and stopped', async () => {
    await withStudio({ hideControls: true, countdownS: 2 }, async (page) => {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      try {
        await page.reload()
        await page.locator('[data-view="studio"]').waitFor()
        await observeShift(page)
        await ready(page, 'audio')
        const bar = page.locator('[data-recbar]')
        const geometry = () => page.evaluate(() => {
          const box = (sel: string) => { const r = document.querySelector(sel)!.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100) }
          return Object.fromEntries(['[data-recbar]', '[data-studio-action="record"]', '[data-studio-action="pause"]', '[data-studio-action="stop"]', '[data-studio-action="save"]', '[data-studio-clock]', '[data-studio-tools]', '[data-studio-tiles]', '[data-studio-source]'].map((s) => [s, box(s)]))
        })
        const visibility = (name: string) => act(page, name).evaluate((el) => getComputedStyle(el).visibility)
        await attr(bar, 'data-hide').toBe('false')
        expect(await visibility('ready')).toBe('visible')
        expect(await page.locator('[data-studio-hidden-hint]').evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden')
        const resting = await geometry()
        await act(page, 'record').click()
        await state(page).toBe('countdown')
        await attr(bar, 'data-hide').toBe('true')
        for (const name of ['ready', 'record', 'pause', 'stop', 'save']) expect(await visibility(name), name).toBe('hidden')
        const counting = await geometry()
        await state(page).toBe('recording')
        // The encoders need the CPU: the rest of the take runs unthrottled, the observer keeps counting.
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
        await attr(bar, 'data-hide').toBe('true')
        for (const name of ['ready', 'record', 'pause', 'stop', 'save']) expect(await visibility(name), name).toBe('hidden')
        // The clock and the status stay visible while the buttons are hidden.
        expect(await page.locator('[data-studio-clock]').evaluate((el) => getComputedStyle(el).visibility)).toBe('visible')
        expect(await page.locator('[data-studio-hidden-hint]').evaluate((el) => getComputedStyle(el).visibility)).toBe('visible')
        await page.waitForTimeout(1200)
        const recording = await geometry()
        expect(counting).toEqual(resting)
        expect(recording).toEqual(resting)
        // Shortcuts still work with the bar hidden: Alt+Shift+P pauses and the bar is back.
        await page.locator('body').click({ position: { x: 5, y: 5 } })
        await page.keyboard.press('Alt+Shift+P')
        await state(page).toBe('paused')
        await attr(bar, 'data-hide').toBe('false')
        for (const name of ['pause', 'stop']) expect(await visibility(name), name).toBe('visible')
        expect(await geometry()).toEqual(resting)
        await page.keyboard.press('Alt+Shift+P')
        await state(page).toBe('recording')
        await attr(bar, 'data-hide').toBe('true')
        await page.waitForTimeout(600)
        await page.keyboard.press('Alt+Shift+S')
        await state(page).toBe('stopped')
        await attr(bar, 'data-hide').toBe('false')
        expect(await visibility('save')).toBe('visible')
        expect(await geometry()).toEqual(resting)
        const cls = await page.evaluate(() => (window as any).__cls as number)
        expect(cls, JSON.stringify(await page.evaluate(() => (window as any).__shifts))).toBe(0)
        const rec = await save(page)
        expect(rec.tracks.map((t: any) => t.kind)).toEqual(['mic'])
      } finally {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
      }
    })
  }, 120_000)

  it('keeps the bar visible while recording when the setting is off', async () => {
    await withStudio({ hideControls: false }, async (page) => {
      await ready(page, 'audio')
      await act(page, 'record').click()
      await state(page).toBe('recording')
      await attr(page.locator('[data-recbar]'), 'data-hide').toBe('false')
      expect(await act(page, 'stop').evaluate((el) => getComputedStyle(el).visibility)).toBe('visible')
      await page.waitForTimeout(800)
      await stopAndSave(page)
    })
  }, 60_000)
})

describe('R1-43 teleprompter', () => {
  const NOTES = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of the script I want to read`).join('\n')
  /** Turn "Teleprompter on the stage" on by clicking its switch (the input itself is visually hidden). */
  const teleprompter = (page: Page) => page.locator('[data-studio-prompt-toggle]').click()

  it('shows the notes in the prompter band, scrolls it while recording at the speed setting, stops on pause and keeps it out of the picture', async () => {
    await withStudio({ notes: NOTES, promptSpeed: 10 }, async (page) => {
      await page.locator('[data-studio-scene] summary').click()
      await page.locator('[data-mode="canvas"]').click()
      await page.locator('[data-studio-backdrop]').selectOption('plain')
      await page.locator('[data-studio-camera-place]').selectOption('none')
      await page.locator('[data-studio-heading]').fill('Quarterly update')
      await page.locator('[data-studio-words]').fill('Three things changed.')
      await page.locator('[data-studio-notes-panel] summary').click()
      expect(await page.locator('[data-studio-notes]').inputValue()).toBe(NOTES)
      const band = page.locator('[data-studio-prompter]')
      const text = page.locator('[data-studio-prompter-text]')
      const top = () => band.evaluate((el) => el.scrollTop)
      await attr(band, 'data-shown').toBe('false')
      await ready(page, 'canvas')
      const without = await stageShot(page)
      await teleprompter(page)
      await attr(band, 'data-shown').toBe('true')
      expect(await text.textContent()).toBe(NOTES)
      expect(await band.evaluate((el) => getComputedStyle(el).visibility)).toBe('visible')
      // Idle: nothing scrolls before the take starts.
      await page.waitForTimeout(700)
      expect(await top()).toBe(0)
      await act(page, 'record').click()
      await state(page).toBe('recording')
      const t0 = await top()
      await page.waitForTimeout(1500)
      const t1 = await top()
      await page.waitForTimeout(1500)
      const t2 = await top()
      // Speed 10 is 60 px a second: about 90 px every 1.5 s, steadily.
      expect(t1 - t0).toBeGreaterThan(40)
      expect(t1 - t0).toBeLessThan(160)
      expect(t2 - t1).toBeGreaterThan(40)
      expect(t2 - t1).toBeLessThan(160)
      // The band is DOM over the stage: the composed picture does not contain it.
      const during = await stageShot(page)
      const bandBox = await band.boundingBox()
      expect(bandBox).not.toBeNull()
      const same = await diffPixels(page, without, during, { x: 0, y: 0, w: 1920, h: 1080 })
      expect(same.differing).toBeLessThan(same.total * 0.002)
      // Pause stops the scrolling; resume starts it again.
      await act(page, 'pause').click()
      await state(page).toBe('paused')
      await page.waitForTimeout(200)
      const p0 = await top()
      await page.waitForTimeout(1200)
      expect(await top()).toBe(p0)
      await act(page, 'pause').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(1200)
      expect(await top()).toBeGreaterThan(p0 + 30)
      await act(page, 'stop').click()
      await state(page).toBe('stopped')
      const stopped = await top()
      await page.waitForTimeout(800)
      expect(await top()).toBe(stopped)
      const rec = await save(page)
      expect(rec.tracks.map((t: any) => t.id).sort()).toEqual(['host-camera', 'host-mic', 'host-screen'])
    })
  }, 120_000)

  it('scrolls slower at a lower speed setting', async () => {
    await withStudio({ notes: NOTES, promptSpeed: 2 }, async (page) => {
      await ready(page, 'audio')
      await page.locator('[data-studio-notes-panel] summary').click()
      await teleprompter(page)
      const band = page.locator('[data-studio-prompter]')
      await attr(band, 'data-shown').toBe('true')
      await act(page, 'record').click()
      await state(page).toBe('recording')
      const t0 = await band.evaluate((el) => el.scrollTop)
      await page.waitForTimeout(2500)
      const moved = (await band.evaluate((el) => el.scrollTop)) - t0
      // 12 px a second: about 30 px in 2.5 s, well under the 60 px a second of the top speed.
      expect(moved).toBeGreaterThan(10)
      expect(moved).toBeLessThan(60)
      await stopAndSave(page)
    })
  }, 60_000)
})

describe('R1-57 Slides layout', () => {
  const COLOURS: [number, number, number][] = [[220, 40, 40], [40, 60, 220], [230, 190, 30]]
  // At 1920 x 1080 with the camera at the side: the slide fills 1280 x 720 centred in the left 70 percent; the camera sits in the right.
  const SLIDE_AT: [number, number] = [683, 540]
  const CAMERA = { x: 1380, y: 360, w: 480, h: 360 }

  /** The middle pixel of a frame of the saved screen track at an offset (seconds from the start, or negative from the end). */
  async function frameColour(file: string, at: number): Promise<number[]> {
    const seek = at >= 0 ? ['-ss', String(at)] : ['-sseof', String(at)]
    const { stdout } = await run('ffmpeg', ['-v', 'error', ...seek, '-i', file, '-frames:v', '1', '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: 1 << 20 })
    const i = (18 * 64 + 22) * 3
    return [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!]
  }

  it('draws the current slide with the camera beside it, steps with next and previous, and records what it drew', async () => {
    await withStudio({}, async (page) => {
      await page.locator('[data-studio-scene] summary').click()
      await page.locator('[data-mode="presentation"]').click()
      await page.locator('[data-studio-slides-file]').setInputFiles(COLOURS.map((c, i) => ({ name: `slide-${i + 1}.png`, mimeType: 'image/png', buffer: solidPng(c) })))
      const count = page.locator('[data-studio-slide-count]')
      await expect.poll(() => count.textContent()).toBe('Slide 1 of 3')
      expect(await page.locator('[data-studio-camera-place]').inputValue()).toBe('side')
      await act(page, 'ready').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      const slideRegion = { x: 100, y: 200, w: 1100, h: 600 }
      await page.waitForTimeout(500)
      // The composed picture: slide 1 in the left, the camera in the right.
      const withCamera = await stageShot(page)
      const first = await pixelsAt(page, withCamera, [SLIDE_AT, [60, 60]])
      expect([first.w, first.h]).toEqual([1920, 1080])
      expect(first.px[0], `slide pixel ${JSON.stringify(first.px)}`).toSatisfy((p: number[]) => near(p, COLOURS[0]!))
      expect(near(first.px[1]!, COLOURS[0]!)).toBe(false)
      // The camera beside it: switching the camera off redraws that box and leaves the slide alone.
      await act(page, 'camera').click()
      await attr(page.locator('[data-view="studio"]'), 'data-camera').toBe('off')
      await page.waitForTimeout(300)
      const noCamera = await stageShot(page)
      const cam = await diffPixels(page, withCamera, noCamera, CAMERA)
      expect(cam.differing).toBeGreaterThan(cam.total * 0.3)
      expect((await diffPixels(page, withCamera, noCamera, slideRegion)).differing).toBe(0)
      await act(page, 'camera').click()
      await attr(page.locator('[data-view="studio"]'), 'data-camera').toBe('on')

      await act(page, 'record').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(2500)
      await page.locator('[data-studio-slide="next"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 2 of 3')
      await page.waitForTimeout(2500)
      await page.locator('[data-studio-slide="next"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 3 of 3')
      await page.waitForTimeout(400)
      expect(near((await pixelsAt(page, await stageShot(page), [SLIDE_AT])).px[0]!, COLOURS[2]!)).toBe(true)
      // Next stops at the last slide; previous steps back.
      await page.locator('[data-studio-slide="next"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 3 of 3')
      await page.locator('[data-studio-slide="prev"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 2 of 3')
      await page.waitForTimeout(400)
      expect(near((await pixelsAt(page, await stageShot(page), [SLIDE_AT])).px[0]!, COLOURS[1]!)).toBe(true)
      await page.waitForTimeout(1800)
      const rec = await stopAndSave(page)
      const meta = await api(`/api/studio/takes/${rec.id}`)
      expect(meta).toMatchObject({ layout: 'presentation', composedCamera: true })
      expect(rec.tracks.map((t: any) => t.id).sort()).toEqual(['host-camera', 'host-mic', 'host-screen'])
      // The saved picture follows the slides: red early, blue at the end.
      const file = path.join(app.features.library.folder(rec.id), rec.video)
      expect(near(await frameColour(file, 1), COLOURS[0]!, 30)).toBe(true)
      expect(near(await frameColour(file, -0.7), COLOURS[1]!, 30)).toBe(true)
    })
  }, 120_000)
})

describe('R1-37 self-set limit', () => {
  it('offers the limit in Settings', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      const page = await context.newPage()
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      await page.evaluate(() => (document.querySelector('[data-settings]') as HTMLDialogElement).showModal())
      await page.locator('[data-settings-tab="studio"]').click()
      const values = await page.locator('[data-studio-setting-limit] option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))
      expect(values).toEqual(['0', '5', '15', '30', '60'])
      await page.locator('[data-studio-setting-limit]').selectOption('5')
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('formrec.studio') ?? '{}').limitMin)).toBe(5)
    } finally {
      await context.close()
    }
  }, 60_000)

  it('stops a take by itself at the limit and saves it', async () => {
    // The Settings menu starts at 5 minutes; the stored value is minutes and is read as any number, so 0.1 is six seconds.
    await withStudio({ limitMin: 0.1 }, async (page) => {
      await ready(page, 'audio')
      await page.evaluate(() => {
        ;(window as any).__says = []
        const el = document.querySelector('[data-studio-status]')!
        new MutationObserver(() => (window as any).__says.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true })
      })
      await act(page, 'record').click()
      await state(page).toBe('recording')
      const started = Date.now()
      // The timer counts down to the limit.
      await expect.poll(() => page.locator('[data-studio-timer]').textContent()).toMatch(/^-0:0[1-6]$/)
      expect((await api('/api/studio/state')).limitMs).toBe(6000)
      // Nobody presses Stop: the take ends at the limit.
      await state(page, 20_000).toBe('stopped')
      const took = Date.now() - started
      expect(took).toBeGreaterThan(4500)
      expect(took).toBeLessThan(15_000)
      expect(await page.evaluate(() => (window as any).__says as string[])).toContain('The time limit is reached; the take has stopped.')
      const rec = await save(page)
      expect(rec.durationMs).toBeGreaterThan(5500)
      expect(rec.durationMs).toBeLessThan(9500)
    })
  }, 90_000)

  it('keeps recording past that time when no limit is set', async () => {
    await withStudio({ limitMin: 0 }, async (page) => {
      await ready(page, 'audio')
      await act(page, 'record').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(7000)
      await state(page).toBe('recording')
      expect(await page.locator('[data-studio-timer]').textContent()).toMatch(/^0:0[6-9]$/)
      await stopAndSave(page)
    })
  }, 60_000)
})

describe('R3-01 copy the link after saving', () => {
  const PERMISSIONS = ['clipboard-read', 'clipboard-write']

  async function takeAndSave(page: Page): Promise<string> {
    await page.bringToFront()
    await page.evaluate(() => navigator.clipboard.writeText('before saving'))
    await ready(page, 'audio')
    await act(page, 'record').click()
    await state(page).toBe('recording')
    await page.waitForTimeout(1500)
    const rec = await stopAndSave(page)
    return rec.id
  }

  it('shares the saved take with the defaults and copies its link when the setting is on', async () => {
    const set = await api('/api/share/settings', 'PUT', { autoCopy: true, listener: { enabled: true, port: 0 }, defaults: { privacy: 'link', speed: 1.5 } })
    expect(set.settings.autoCopy).toBe(true)
    await withStudio({}, async (page) => {
      const id = await takeAndSave(page)
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 15_000 }).not.toBe('before saving')
      const view = await api(`/api/share/recordings/${id}`)
      expect(view.share).toMatchObject({ privacy: 'link', speed: 1.5 })
      expect(view.links.length).toBeGreaterThan(0)
      const copied = await page.evaluate(() => navigator.clipboard.readText())
      expect(copied).toBe(view.links[0])
      expect(copied).toMatch(/^https:\/\/[\d.]+:\d+\/v\/[\w-]+$/)
      expect(copied.endsWith(`/v/${view.share.shareId}`)).toBe(true)
    }, PERMISSIONS)
  }, 120_000)

  it('shares nothing and copies nothing when the setting is off', async () => {
    const set = await api('/api/share/settings', 'PUT', { autoCopy: false })
    expect(set.settings.autoCopy).toBe(false)
    await withStudio({}, async (page) => {
      const id = await takeAndSave(page)
      await page.waitForTimeout(2500)
      expect((await api(`/api/share/recordings/${id}`)).share).toBeNull()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('before saving')
    }, PERMISSIONS)
  }, 120_000)
})

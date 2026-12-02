/**
 * R1-57 in Chromium (fake camera and microphone): each slide change while recording adds a mark at the take time, so the
 * saved recording's chapters follow the slides (titled by file name without extension, else "Slide N"); PageDown, ArrowRight
 * and Space step forward, PageUp and ArrowLeft back, only in the Slides layout and never from a text field; the composed
 * track follows; no layout shift at 4x CPU throttling. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const run = promisify(execFile)
const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 's'.repeat(40)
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

async function api(p: string): Promise<any> {
  const res = await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  return res.json()
}

const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)
const status = (page: Page) => page.locator('[data-studio-status]')
const attr = (loc: Locator, name: string, timeout = 10_000) => expect.poll(() => loc.getAttribute(name), { timeout })
const state = (page: Page) => attr(page.locator('[data-view="studio"]'), 'data-state')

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

/** The middle pixel of a frame of the saved screen track, seconds from the start. */
async function frameColour(file: string, at: number): Promise<number[]> {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: 1 << 20 })
  const i = (18 * 64 + 22) * 3
  return [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!]
}
const near = (got: number[], want: number[], tol = 30) => got.every((v, i) => Math.abs(v - want[i]!) <= tol)

const RED: [number, number, number] = [220, 40, 40]
const BLUE: [number, number, number] = [40, 60, 220]
const YELLOW: [number, number, number] = [230, 190, 30]
// The third slide has no name before its extension, so its chapter is titled "Slide 3".
const SLIDES = [{ name: 'intro.png', rgb: RED }, { name: 'middle.png', rgb: BLUE }, { name: '.png', rgb: YELLOW }]

describe('R1-57 slide chapters and keys', () => {
  it('adds a chapter for each slide change while recording, ignores keys in text fields, and shifts nothing at 4x throttling', async () => {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      const errors: Error[] = []
      page.on('pageerror', (e) => errors.push(e))
      await page.addInitScript((s) => { localStorage.setItem('formrec.studio', JSON.stringify(s)) }, { countdownS: 0 })
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      await page.evaluate(() => {
        ;(window as any).__cls = 0
        ;(window as any).__shifts = []
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as any[]) {
            if (e.hadRecentInput) continue
            ;(window as any).__cls += e.value
            ;(window as any).__shifts.push({ value: e.value, nodes: e.sources.map((s: any) => `${s.node?.nodeName} ${JSON.stringify(s.previousRect)} -> ${JSON.stringify(s.currentRect)}`) })
          }
        }).observe({ type: 'layout-shift', buffered: true })
      })
      const cdp = await context.newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      const count = page.locator('[data-studio-slide-count]')
      const keyTo = async (key: string, want: string) => { await page.keyboard.press(key); await expect.poll(() => count.textContent()).toBe(want) }

      // Outside the Slides layout the keys do nothing (the layout starts as another).
      await page.locator('[data-inspector-tab="scene"]').click()
      await page.locator('[data-studio-slides-file]').setInputFiles(SLIDES.map((s) => ({ name: s.name, mimeType: 'image/png', buffer: solidPng(s.rgb) })))
      await page.locator('[data-mode="audio"]').click()
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await page.keyboard.press('PageDown')
      await page.locator('[data-mode="presentation"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 1 of 3')
      await page.locator('body').click({ position: { x: 5, y: 5 } })

      // Keys step before recording too, and stop at both ends; then the take starts on slide 1.
      await keyTo('PageDown', 'Slide 2 of 3')
      await keyTo('ArrowRight', 'Slide 3 of 3')
      await keyTo('ArrowRight', 'Slide 3 of 3')
      await keyTo('PageUp', 'Slide 2 of 3')
      await keyTo('ArrowLeft', 'Slide 1 of 3')
      await keyTo('ArrowLeft', 'Slide 1 of 3')
      await keyTo('Space', 'Slide 2 of 3')
      await keyTo('PageUp', 'Slide 1 of 3')
      // Typed into the title field, the keys belong to the field.
      await page.locator('[data-inspector-tab="source"]').click()
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await page.locator('[data-studio-title]').fill('Deck')
      await page.keyboard.press('ArrowLeft')
      await page.keyboard.type(' x')
      await page.keyboard.press('PageDown')
      expect(await page.locator('[data-studio-title]').inputValue()).toBe('Dec xk')
      expect(await count.textContent()).toBe('Slide 1 of 3')
      await page.locator('[data-studio-title]').fill('Deck')

      await act(page, 'ready').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await act(page, 'record').click()
      await state(page).toBe('recording')
      const t0 = Date.now()
      const stamps = [0]
      // The encoders need the CPU: the rest of the take runs unthrottled, the observer keeps counting.
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

      await page.waitForTimeout(2500)
      await keyTo('PageDown', 'Slide 2 of 3')
      stamps.push(Date.now() - t0)
      await page.waitForTimeout(2500)
      await keyTo('ArrowRight', 'Slide 3 of 3')
      stamps.push(Date.now() - t0)
      await page.waitForTimeout(2500)
      await page.locator('[data-inspector-tab="scene"]').click()
      await page.locator('[data-studio-slide="prev"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 2 of 3')
      stamps.push(Date.now() - t0)
      await page.waitForTimeout(2500)
      // Keys typed in the title field during the take change no slide and add no mark.
      await page.locator('[data-inspector-tab="source"]').click()
      await page.locator('[data-studio-title]').focus()
      for (const key of ['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown']) await page.keyboard.press(key)
      await page.keyboard.type(' ')
      expect(await count.textContent()).toBe('Slide 2 of 3')
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await keyTo('Space', 'Slide 3 of 3')
      stamps.push(Date.now() - t0)
      await page.waitForTimeout(2500)

      await act(page, 'stop').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
      expect(await page.evaluate(() => (window as any).__cls as number), JSON.stringify(await page.evaluate(() => (window as any).__shifts))).toBe(0)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)

      // One chapter per slide change, the first at the start of the take, each at the time of its change.
      const chapters = [...rec.chapters].sort((a: any, b: any) => a.startMs - b.startMs)
      expect(chapters.map((c: any) => c.title)).toEqual(['intro', 'middle', 'Slide 3', 'middle', 'Slide 3'])
      expect(chapters[0].startMs).toBe(0)
      // The take clock starts a little before the page sees the state, so compare to the page's own stamps with a tolerance.
      for (const [i, want] of stamps.entries()) expect(Math.abs(chapters[i].startMs - want), `chapter ${i} at ${chapters[i].startMs}, stamped ${want}`).toBeLessThan(1000)

      // The composed track follows: each chapter's middle shows that slide's colour.
      const file = path.join(app.features.library.folder(rec.id), rec.video)
      const colours = [RED, BLUE, YELLOW, BLUE, YELLOW]
      for (const [i, want] of colours.entries()) {
        const from = chapters[i].startMs
        const to = i + 1 < chapters.length ? chapters[i + 1].startMs : from + 2500
        expect(near(await frameColour(file, (from + to) / 2000), want), `frame in chapter ${i}`).toBe(true)
      }
      expect(errors.map((e) => e.message)).toEqual([])
    } finally {
      await context.close()
    }
  }, 180_000)

  it('adds the chapter for a slide changed while paused, and leaves the keys to a dialog, a held key and the countdown', async () => {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      await page.addInitScript((s) => { localStorage.setItem('formrec.studio', JSON.stringify(s)) }, { countdownS: 0 })
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      const count = page.locator('[data-studio-slide-count]')
      await page.locator('[data-inspector-tab="scene"]').click()
      await page.locator('[data-studio-slides-file]').setInputFiles(SLIDES.map((s) => ({ name: s.name, mimeType: 'image/png', buffer: solidPng(s.rgb) })))
      await page.locator('[data-mode="presentation"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 1 of 3')
      await act(page, 'ready').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await act(page, 'record').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(2000)
      await act(page, 'pause').click()
      await state(page).toBe('paused')

      // A dialog's own controls keep the arrow keys, and a held key steps one slide, not many.
      await page.evaluate(() => {
        const box = document.createElement('div')
        box.setAttribute('role', 'dialog')
        const b = document.createElement('button')
        b.dataset['probe'] = ''
        box.append(b)
        document.querySelector('[data-view="studio"]')!.append(box)
        b.focus()
      })
      await page.keyboard.press('ArrowRight')
      expect(await count.textContent()).toBe('Slide 1 of 3')
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await page.keyboard.down('PageDown')
      await page.keyboard.down('PageDown')
      await page.keyboard.down('PageDown')
      await page.keyboard.up('PageDown')
      await expect.poll(() => count.textContent()).toBe('Slide 2 of 3')

      await act(page, 'pause').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(1000)
      await act(page, 'stop').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)
      const chapters = [...rec.chapters].sort((a: any, b: any) => a.startMs - b.startMs)
      // The paused change is a chapter at the moment the take paused (about 2 s), not lost and not at the end.
      expect(chapters.map((c: any) => c.title)).toEqual(['intro', 'middle'])
      expect(chapters[1].startMs).toBeGreaterThan(1000)
      expect(chapters[1].startMs).toBeLessThan(3500)
    } finally {
      await context.close()
    }
  }, 180_000)

  it('a Live Rewind that trims off a slide change starts the kept footage with the slide still shown', async () => {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      await page.addInitScript((s) => { localStorage.setItem('formrec.studio', JSON.stringify(s)) }, { countdownS: 0 })
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      const count = page.locator('[data-studio-slide-count]')
      await page.locator('[data-inspector-tab="scene"]').click()
      await page.locator('[data-studio-slides-file]').setInputFiles(SLIDES.map((s) => ({ name: s.name, mimeType: 'image/png', buffer: solidPng(s.rgb) })))
      await page.locator('[data-mode="presentation"]').click()
      await expect.poll(() => count.textContent()).toBe('Slide 1 of 3')
      await act(page, 'ready').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await act(page, 'record').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(3000)
      // Step to the second slide, then rewind past that change: its chapter goes with the trimmed footage, but the
      // picture still shows the second slide, so the kept footage after the trim must be the second slide's chapter.
      await page.keyboard.press('PageDown')
      await expect.poll(() => count.textContent()).toBe('Slide 2 of 3')
      await page.waitForTimeout(1500)
      await act(page, 'rewind').click()
      await expect.poll(() => page.locator('[data-studio-rewind-sheet]').getAttribute('data-shown')).toBe('true')
      await page.locator('[data-studio-rewind-range]').fill('2.5')
      await page.locator('[data-studio-rewind="trim"]').click()
      await state(page).toBe('recording')
      await page.waitForTimeout(1500)
      await act(page, 'stop').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)
      const chapters = [...rec.chapters].sort((a: any, b: any) => a.startMs - b.startMs)
      expect(chapters.map((c: any) => c.title)).toEqual(['intro', 'middle'])
      // The second chapter starts where the kept footage resumes, after the trimmed part (about 4.5 s of take time).
      expect(chapters[1].startMs).toBeGreaterThan(3500)
    } finally {
      await context.close()
    }
  }, 180_000)
})

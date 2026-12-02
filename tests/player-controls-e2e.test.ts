/**
 * The app's player and demos in Chromium and Firefox (web/src/player-controls.ts): the picture fits its box at the
 * recording's shape and nothing of it is cut off, the control bar sits whole under it inside the window, the captions
 * sit low on the picture, Firefox's own "Pop out this video" toggle is gone, and the bar plays, pauses, seeks, mutes,
 * changes speed and turns captions off by mouse and by key. Measured at the window of the report that asked for it
 * (1190 by 628) and at 1440 by 900. Layout shift is measured in Chromium at 4x CPU throttling. Needs `npm run build`;
 * the Firefox half skips when Playwright's Firefox is not installed (`npx playwright install firefox`).
 * FORMREC_SHOTS=<dir> also saves screenshots there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, firefox, type Browser, type BrowserType, type Page } from 'playwright'
import { execFileSync } from 'node:child_process'
import { createApp, type App } from '../src/app.js'
import { findFfmpeg } from '../src/features/transcripts/engine.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'p'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let base: string
const browsers: Partial<Record<'chromium' | 'firefox', Browser>> = {}

const installed = (engine: BrowserType): boolean => { try { return existsSync(engine.executablePath()) } catch { return false } }
const FIREFOX = installed(firefox)
if (!FIREFOX) console.warn('player-controls-e2e: Firefox skipped, Playwright\'s Firefox is not installed (npx playwright install firefox)')

const SRT = [
  '1\n00:00:00,200 --> 00:00:03,000\nThe first line of a screen recording, said by a person.',
  '2\n00:00:03,000 --> 00:00:08,800\nA second line, long enough to wrap onto two lines when the player is small.',
].join('\n\n')
let FFMPEG = false

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'player-controls.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  // A person's screen recording (16:9, no captions in its picture) with a transcript, for the captions over the picture.
  FFMPEG = Boolean(await findFfmpeg())
  if (FFMPEG) {
    const dir = await app.features.library.prepare('bar-take')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=10:duration=9', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '150k', path.join(dir, 'video.webm')])
    await app.features.library.save({ formrec: 1, id: 'bar-take', title: 'Bar take', summary: '', source: 'person', mode: 'screen', createdAt: new Date().toISOString(), durationMs: 9000, video: 'video.webm', chapters: [] })
    const res = await fetch(`${base}/api/transcripts/bar-take/import`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: SRT }) })
    expect(res.status).toBe(200)
  } else console.warn('player-controls-e2e: the captions checks skipped, FFmpeg is not installed')
  browsers.chromium = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  if (FIREFOX) browsers.firefox = await firefox.launch({ firefoxUserPrefs: { 'media.autoplay.default': 0 } })
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
}, 90_000)
afterAll(async () => {
  await browsers.chromium?.close()
  await browsers.firefox?.close()
  await app?.close()
})

async function open(engine: 'chromium' | 'firefox', size: { width: number; height: number }, opts: { throttle?: boolean; dark?: boolean; hash?: string } = {}): Promise<Page> {
  const context = await browsers[engine]!.newContext({ viewport: size, deviceScaleFactor: 1, colorScheme: opts.dark ? 'dark' : 'light' })
  const page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { throw e })
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] }
    w.__cls = 0
    w.__shifts = []
    if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes('layout-shift')) return
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources: { node?: Node }[] }[]) {
        if (e.hadRecentInput) continue
        if (!e.sources.some((s) => s.node instanceof Element && s.node.closest('.rv'))) continue
        w.__cls += e.value
        w.__shifts.push(e.sources.map((s) => (s.node instanceof Element ? `${s.node.tagName}.${s.node.className}` : String(s.node?.nodeName))).join(','))
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  if (opts.throttle && engine === 'chromium') {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  }
  await page.goto(`${base}/?token=${TOKEN}#${opts.hash ?? '/demo/self-tour'}`)
  await page.locator('[data-player-controls]').waitFor()
  await page.waitForFunction(() => (document.querySelector('[data-player-stage] video') as HTMLVideoElement | null)?.readyState! >= 2)
  return page
}

const cls = async (page: Page): Promise<number> => {
  const { value, shifts } = await page.evaluate(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] }
    return { value: w.__cls, shifts: w.__shifts }
  })
  if (value > 0) console.log('layout shifts:', shifts)
  return value
}
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) }

interface Box { x: number; y: number; w: number; h: number; right: number; bottom: number }
async function boxes(page: Page): Promise<Record<'stage' | 'video' | 'bar' | 'caption' | 'statusbar', Box | null> & { vw: number; vh: number }> {
  return page.evaluate(() => {
    const r = (sel: string): Box | null => {
      const el = document.querySelector(sel)
      if (!el || (el as HTMLElement).hidden) return null
      const b = el.getBoundingClientRect()
      return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom }
    }
    return { stage: r('[data-player-stage]'), video: r('[data-player-stage] video'), bar: r('[data-player-controls]'), caption: r('[data-transcripts-captions]'), statusbar: r('.statusbar'), vw: innerWidth, vh: innerHeight }
  })
}

const video = (page: Page) => page.locator('[data-player-stage] video')
const state = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => ({ t: v.currentTime, paused: v.paused, muted: v.muted, rate: v.playbackRate, d: v.duration }))
const ENGINES = (['chromium', 'firefox'] as const).filter((e) => e === 'chromium' || FIREFOX)
const SIZES = [{ width: 1190, height: 628 }, { width: 1440, height: 900 }]

describe.each(ENGINES)('the player in %s', { timeout: 240_000 }, (engine) => {
  it.each(SIZES)('shows the whole picture, the whole bar and low captions at $width by $height', async (size) => {
    const page = await open(engine, size, { dark: true })
    await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 12 })
    await page.waitForTimeout(500)
    const b = await boxes(page)
    // The picture is inside its box: the 16:10 walkthrough no longer spills out of a 16:9 box.
    expect(b.video!.y).toBeGreaterThanOrEqual(b.stage!.y - 1)
    expect(b.video!.bottom).toBeLessThanOrEqual(b.stage!.bottom + 1)
    expect(b.video!.right).toBeLessThanOrEqual(b.stage!.right + 1)
    // The box has the recording's shape (its viewport, 1280 by 800).
    expect(b.stage!.w / b.stage!.h).toBeCloseTo(1.6, 1)
    // The bar is under the picture, as wide, and inside the window above the status bar.
    expect(b.bar!.y).toBeGreaterThan(b.stage!.bottom)
    expect(Math.abs(b.bar!.w - b.stage!.w)).toBeLessThan(2)
    expect(b.bar!.bottom).toBeLessThanOrEqual((b.statusbar?.y ?? b.vh) + 0.5)
    // A walkthrough's picture carries its own caption bar, now whole at its foot; the same words are not laid over it.
    expect(b.caption).toBeNull()
    // The browser draws no controls and no picture-in-picture toggle of its own over the picture.
    expect(await video(page).getAttribute('controls')).toBeNull()
    expect(await video(page).getAttribute('disablepictureinpicture')).toBe('true')
    const pipApi = await page.evaluate(() => Boolean(document.pictureInPictureEnabled))
    expect(await page.locator('[data-pc-pip]').count()).toBe(pipApi ? 1 : 0)
    await shot(page, `player-${engine}-${size.width}x${size.height}`)
    await page.context().close()
  })

  it('plays, pauses, seeks, mutes, changes speed and turns captions off, by mouse and by key', async () => {
    const page = await open(engine, { width: 1440, height: 900 })
    const frame = page.locator('[data-player-frame]')
    // The big play button starts it; the bar's button shows Pause.
    await page.locator('[data-pc-bigplay]').click()
    await expect.poll(() => frame.getAttribute('data-playing')).toBe('')
    expect(await page.locator('[data-pc-play]').getAttribute('aria-label')).toBe('Pause (K)')
    await expect.poll(async () => (await state(page)).t).toBeGreaterThan(0.3)
    await shot(page, `player-${engine}-playing`)
    // K pauses (the page has the focus, not a field).
    await page.locator('h1').click()
    await page.keyboard.press('k')
    await expect.poll(async () => (await state(page)).paused).toBe(true)
    await expect.poll(() => frame.getAttribute('data-playing')).toBeNull()
    // A click half way along the scrubber goes there and stays paused.
    const seek = (await page.locator('[data-pc-seek]').boundingBox())!
    await page.mouse.click(seek.x + seek.width / 2, seek.y + seek.height / 2)
    const half = await state(page)
    expect(half.paused).toBe(true)
    // The self tour is remade with each release, so its length comes from the demo's own recording.json.
    const tourSeconds = (JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'demos', 'self-tour', 'recording.json'), 'utf8')) as { durationMs: number }).durationMs / 1000
    expect(Math.abs(half.t - tourSeconds / 2)).toBeLessThan(2)
    // Hovering names the time and the chapter there.
    await page.mouse.move(seek.x + seek.width * 0.6, seek.y + seek.height / 2)
    await expect.poll(() => page.locator('[data-pc-tip]').isVisible()).toBe(true)
    expect(await page.locator('.rv-pc-tip-time').textContent()).toMatch(/^0:5\d$/)
    expect((await page.locator('.rv-pc-tip-title').textContent())!.length).toBeGreaterThan(0)
    await shot(page, `player-${engine}-scrub`)
    // The scrubber is a slider: arrows step five seconds and say where it is.
    await page.locator('[data-pc-seek]').focus()
    const before = (await state(page)).t
    await page.keyboard.press('ArrowRight')
    await expect.poll(async () => (await state(page)).t - before).toBeGreaterThan(4)
    const tourLength = `${Math.floor(tourSeconds / 60)}:${String(Math.floor(tourSeconds % 60)).padStart(2, '0')}`
    expect(await page.locator('[data-pc-seek]').getAttribute('aria-valuetext')).toMatch(new RegExp(`^0:\\d\\d of ${tourLength}`))
    // M mutes and the button says so; the speed menu sets the rate; > goes faster.
    await page.locator('h1').click()
    await page.keyboard.press('m')
    await expect.poll(async () => (await state(page)).muted).toBe(true)
    // The element's muted flag changes at once; the bar draws it when the browser delivers volumechange, a task later.
    await expect.poll(() => page.locator('[data-pc-mute]').getAttribute('aria-pressed')).toBe('true')
    await page.locator('[data-pc-mute]').click()
    await expect.poll(async () => (await state(page)).muted).toBe(false)
    await page.locator('[data-pc-speed]').selectOption('1.5')
    expect((await state(page)).rate).toBe(1.5)
    await page.locator('h1').click()
    await page.keyboard.press('>')
    expect((await state(page)).rate).toBe(1.7)
    // The captions button is in the bar, in demos too.
    expect(await page.locator('[data-player-controls] [data-transcripts-cc]').count()).toBe(1)
    // A click on the picture plays, another pauses.
    const stage = (await page.locator('[data-player-stage]').boundingBox())!
    await page.mouse.click(stage.x + stage.width * 0.25, stage.y + stage.height * 0.3)
    await expect.poll(() => frame.getAttribute('data-playing')).toBe('')
    await page.mouse.click(stage.x + stage.width * 0.25, stage.y + stage.height * 0.3)
    await expect.poll(() => frame.getAttribute('data-playing')).toBeNull()
    // A chapter plays from its start (its heading: the code under it keeps its clicks for its links).
    await page.locator('[data-chapter] .rv-chapter-head').nth(2).click()
    await expect.poll(() => frame.getAttribute('data-playing')).toBe('')
    await expect.poll(() => page.locator('[data-chapter]').nth(2).getAttribute('class')).toMatch(/\bnow\b/)
    // Full screen shows the picture and the bar, and leaves again.
    if (await page.evaluate(() => document.fullscreenEnabled)) {
      await page.locator('[data-pc-full]').click()
      await expect.poll(() => frame.getAttribute('data-full')).toBe('')
      const full = await boxes(page)
      expect(full.bar!.bottom).toBeLessThanOrEqual(full.vh + 0.5)
      expect(full.video!.bottom).toBeLessThanOrEqual(full.stage!.bottom + 1)
      await shot(page, `player-${engine}-fullscreen`)
      await page.locator('[data-pc-full]').click()
      await expect.poll(() => frame.getAttribute('data-full')).toBeNull()
    }
    await page.context().close()
  })
})

describe.each(ENGINES)('captions over the picture in %s', { timeout: 240_000 }, (engine) => {
  it.each(SIZES)('sit low on a recording with no captions in its picture, and the bar\'s CC and C turn them off and on, at $width by $height', async (size) => {
    if (!FFMPEG) return
    const page = await open(engine, size, { dark: true, hash: '/f/bar-take' })
    await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 4 })
    await expect.poll(() => page.locator('[data-transcripts-caption-line]').textContent()).toMatch(/second line/)
    const b = await boxes(page)
    expect(b.caption).not.toBeNull()
    // In the lowest fifth of the picture, the box inside it, centred.
    expect(b.caption!.y + b.caption!.h / 2).toBeGreaterThan(b.stage!.y + b.stage!.h * 0.8)
    expect(b.caption!.bottom).toBeLessThanOrEqual(b.stage!.bottom - 4)
    expect(Math.abs(b.caption!.x + b.caption!.w / 2 - (b.stage!.x + b.stage!.w / 2))).toBeLessThan(2)
    // Sized by the picture: a taller picture has larger captions.
    const fs = await page.locator('[data-transcripts-captions]').evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    expect(fs).toBeGreaterThanOrEqual(12)
    expect(fs).toBeLessThanOrEqual(b.stage!.h * 0.05)
    await shot(page, `player-captions-${engine}-${size.width}x${size.height}`)
    const cc = page.locator('[data-player-controls] [data-transcripts-cc]')
    expect(await cc.getAttribute('aria-pressed')).toBe('true')
    await cc.click()
    await expect.poll(() => page.locator('[data-transcripts-captions]').isHidden()).toBe(true)
    expect(await cc.getAttribute('aria-pressed')).toBe('false')
    await page.locator('h1').click()
    await page.keyboard.press('c')
    await expect.poll(() => page.locator('[data-transcripts-captions]').isVisible()).toBe(true)
    await page.context().close()
  })
})

describe('the player in Chromium at 4x CPU throttling', { timeout: 240_000 }, () => {
  it('draws the bar in the first frame and moves nothing while it loads, plays and is scrubbed', async () => {
    const page = await open('chromium', { width: 1190, height: 628 }, { throttle: true })
    await page.waitForTimeout(800)
    await page.locator('[data-pc-bigplay]').click()
    await page.waitForTimeout(1500)
    const seek = (await page.locator('[data-pc-seek]').boundingBox())!
    await page.mouse.move(seek.x + seek.width * 0.3, seek.y + seek.height / 2)
    await page.mouse.move(seek.x + seek.width * 0.7, seek.y + seek.height / 2, { steps: 6 })
    await page.waitForTimeout(500)
    expect(await cls(page)).toBe(0)
    await page.context().close()
  })
})

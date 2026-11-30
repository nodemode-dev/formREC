/**
 * The share page's quality control in Chromium (R3-33): the menu lists Auto and the heights, switching keeps the
 * time, the play or pause state and the speed, the last frame stays up (a canvas over the picture) while the new
 * source loads, the choice is remembered in this browser, Auto follows the player's size and the connection, and the
 * layout shift measured during switches under 4x CPU throttling (CDP Emulation.setCPUThrottlingRate) is 0.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { queueFor } from '../src/features/share/renditions.js'
import { autoQuality, readQuality } from '../web/src/share-view.js'
import { qualityLine } from '../web/src/features/share.js'
import { ff } from './edit-helpers.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'b'.repeat(40)
const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-share-shots')
const ID = 'switch-2026-11-10-abcdef'
let app: App
let browser: Browser
let page1: string

const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`

async function context(scale = 1): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: scale })
  await ctx.addInitScript(CLS)
  return ctx
}

async function throttled(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  page.setDefaultTimeout(60_000)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

const cls = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)
const state = (page: Page) => page.evaluate(() => {
  const v = document.querySelector('[data-sv-video]') as HTMLVideoElement
  return { t: v.currentTime, paused: v.paused, rate: v.playbackRate, height: v.dataset['svHeight'], src: v.currentSrc, ready: v.readyState }
})
const loaded = (page: Page, q: string) => page.waitForFunction((want) => {
  const v = document.querySelector('[data-sv-video]') as HTMLVideoElement
  return v.currentSrc.includes(`q=${want}`) && v.readyState >= 2 && document.querySelector<HTMLCanvasElement>('[data-sv-hold]')!.hidden === true
}, q)

describe('Auto picks a height', () => {
  const list = [{ height: 360, width: 640, kbps: 600 }, { height: 720, width: 1280, kbps: 2200 }, { height: 1080, width: 1920, kbps: 4800 }, { height: 2160, width: 3840, kbps: 14000 }]
  it('takes the highest that fits the player height times the pixel ratio', () => {
    expect(autoQuality(list, { boxHeight: 300, dpr: 1 })).toBe(360)
    expect(autoQuality(list, { boxHeight: 400, dpr: 2 })).toBe(720)
    expect(autoQuality(list, { boxHeight: 540, dpr: 2 })).toBe(1080)
    expect(autoQuality(list, { boxHeight: 1080, dpr: 2 })).toBe(2160)
    // a 700 px player on a plain screen still gets 720p (5% to spare)
    expect(autoQuality(list, { boxHeight: 700, dpr: 1 })).toBe(720)
    // nothing fits: the smallest
    expect(autoQuality(list, { boxHeight: 100, dpr: 1 })).toBe(360)
  })
  it('stays within what the connection carries', () => {
    expect(autoQuality(list, { boxHeight: 1080, dpr: 2, kbps: 20_000 })).toBe(2160)
    expect(autoQuality(list, { boxHeight: 1080, dpr: 2, kbps: 6000 })).toBe(1080)
    expect(autoQuality(list, { boxHeight: 1080, dpr: 2, kbps: 3000 })).toBe(720)
    expect(autoQuality(list, { boxHeight: 1080, dpr: 2, kbps: 500 })).toBe(360)
    expect(autoQuality([], { boxHeight: 500, dpr: 1 })).toBe(0)
  })
  it('reads the saved choice as auto when there is no storage', () => {
    expect(readQuality()).toBe('auto')
  })
})

describe('the share dialog line', () => {
  const share = {} as never
  it('says what is being prepared, in fixed patterns', () => {
    expect(qualityLine({ share, preparing: { state: 'running', height: 720, percent: 40.4 } })).toBe('Preparing qualities: 720p 40%')
    expect(qualityLine({ share, preparing: { state: 'running', height: 0, percent: 5 } })).toBe('Preparing qualities: main export 5%')
    expect(qualityLine({ share, preparing: { state: 'queued' } })).toBe('Preparing qualities: waiting')
    expect(qualityLine({ share, preparing: { state: 'idle' }, qualities: [{ height: 360, width: 640, kbps: 1 }, { height: 720, width: 1280, kbps: 2 }] })).toBe('Qualities on the share page: Auto, 360p, 720p')
    expect(qualityLine({ share, preparing: { state: 'idle' }, qualities: [] })).toBe('Qualities: the original only')
    expect(qualityLine({ share: null })).toBe('')
  })
})

describe('the quality control on the share page', () => {
  beforeAll(async () => {
    if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
    await mkdir(SHOTS, { recursive: true })
    app = createApp({ dataDir: await tempDir('formrec-renditions-browser-'), token: TOKEN, webDir: WEB })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> =>
      (await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })).json()
    const folder = await app.features.library.prepare(ID)
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=24:d=12', '-f', 'lavfi', '-i', 'sine=f=440:d=12', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(folder, 'video.mp4'))
    await app.features.library.save({ formrec: 1, id: ID, title: 'Switch', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'video.mp4', durationMs: 12_000, chapters: [] })
    const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
    const made = await owner(`/api/share/recordings/${ID}`, 'PUT', { privacy: 'link' })
    await queueFor(app.features.library).idle()
    page1 = `https://127.0.0.1:${on.listener.port}/v/${made.share.shareId}`
    browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  }, 240_000)

  afterAll(async () => {
    await browser?.close()
    queueFor(app.features.library).stop()
    await runtimeFor(app.features).stop()
    await app.close()
  })

  it('lists Auto and each available height at the bottom right of the player', async () => {
    const ctx = await context()
    const page = await ctx.newPage()
    await page.goto(page1)
    const select = page.locator('[data-sv-quality]')
    await select.waitFor()
    expect(await select.locator('option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value))).toEqual(['auto', '360', '720', '1080'])
    expect(await select.locator('option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).textContent))).toEqual(expect.arrayContaining(['360p', '720p', '1080p']))
    const order = await page.evaluate(() => Array.from(document.querySelectorAll('[data-sv-bar] > *')).map((e) => Object.keys((e as HTMLElement).dataset).find((k) => k.startsWith('sv') || k.startsWith('pc')) ?? ''))
    // The control bar's own controls, then the quality among the controls the share page adds, before the speed and full screen.
    expect(order.indexOf('svQuality')).toBeGreaterThan(order.indexOf('pcSeek'))
    expect(order.indexOf('svQuality')).toBeLessThan(order.indexOf('pcSpeed'))
    expect(order.at(-1)).toBe('pcFull')
    await ctx.close()
  })

  it('switching keeps the time, the playing state and the speed, with a layout shift of 0 under 4x CPU throttling', async () => {
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(page1)
    await page.locator('[data-sv-quality]').waitFor()
    await page.locator('[data-pc-speed]').selectOption('1.5')
    await page.locator('[data-sv-quality]').selectOption('360')
    await loaded(page, '360')
    await page.locator('[data-pc-play]').click()
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime > 1.5)
    const before = await state(page)
    expect(before.paused).toBe(false)
    expect(before.rate).toBe(1.5)
    const shiftBefore = await cls(page)

    // while playing: 360 -> 1080; the held frame must have been up at some point (it is what hides the swap)
    await page.evaluate(() => {
      const hold = document.querySelector<HTMLCanvasElement>('[data-sv-hold]')!
      ;(window as unknown as { __held: number }).__held = 0
      new MutationObserver(() => { if (!hold.hidden) (window as unknown as { __held: number }).__held++ }).observe(hold, { attributes: true, attributeFilter: ['hidden'] })
    })
    await page.locator('[data-sv-quality]').selectOption('1080')
    await loaded(page, '1080')
    await page.waitForFunction(() => !(document.querySelector('[data-sv-video]') as HTMLVideoElement).paused)
    const after = await state(page)
    expect(after.height).toBe('1080')
    expect(await page.evaluate(() => (window as unknown as { __held: number }).__held)).toBeGreaterThan(0)
    expect(after.paused).toBe(false)
    expect(after.rate).toBe(1.5)
    expect(after.t).toBeGreaterThanOrEqual(before.t - 0.2)
    expect(after.t).toBeLessThan(before.t + 8)
    await page.waitForTimeout(800)
    expect(await cls(page)).toBe(shiftBefore)

    // while paused: stays paused at the same time
    await page.locator('[data-pc-play]').click()
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).paused)
    const paused = await state(page)
    await page.locator('[data-sv-quality]').selectOption('720')
    await loaded(page, '720')
    const still = await state(page)
    expect(still.paused).toBe(true)
    expect(Math.abs(still.t - paused.t)).toBeLessThan(0.3)
    expect(still.rate).toBe(1.5)
    expect(await page.locator('[data-sv-frame]').getAttribute('data-playing')).toBeNull()
    await page.waitForTimeout(800)
    const total = await cls(page)
    console.log(`layout shift, quality switches at 4x CPU throttling: ${total.toFixed(4)}`)
    expect(total).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'share-quality.png') })
    await ctx.close()
  }, 240_000)

  it('a pause or a play pressed while a quality loads is the one that holds when it has loaded', async () => {
    const ctx = await context()
    const page = await ctx.newPage()
    page.setDefaultTimeout(60_000)
    // The new quality's file is held back until the test lets it go, so the press lands inside the swap every time.
    let letGo: () => void = () => undefined
    const gate = (): Promise<void> => new Promise((r) => { letGo = r })
    let held = gate()
    await page.route(/media\/video\?q=(1080|720)/, async (route) => { await held; await route.continue() })
    await page.goto(page1)
    await page.locator('[data-sv-quality]').selectOption('360')
    await loaded(page, '360')
    await page.locator('[data-pc-play]').click()
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime > 0.5)

    // Playing, a swap starts, and the person pauses during it: paused once the new source shows.
    await page.locator('[data-sv-quality]').selectOption('1080')
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).dataset['svHeight'] === '1080')
    await page.locator('[data-pc-play]').click()
    letGo()
    await loaded(page, '1080')
    await page.waitForTimeout(600)
    expect((await state(page)).paused).toBe(true)

    // Paused, a swap starts, and the person presses play during it: playing once the new source shows.
    held = gate()
    await page.locator('[data-sv-quality]').selectOption('720')
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).dataset['svHeight'] === '720')
    await page.locator('[data-pc-play]').click()
    letGo()
    await loaded(page, '720')
    await page.waitForFunction(() => !(document.querySelector('[data-sv-video]') as HTMLVideoElement).paused)
    const t = (await state(page)).t
    await page.waitForFunction((from) => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime > from + 0.3, t)
    await ctx.close()
  }, 240_000)

  it('remembers the choice in this browser, and works when storage refuses', async () => {
    const ctx = await context()
    const page = await ctx.newPage()
    await page.goto(page1)
    await page.locator('[data-sv-quality]').selectOption('720')
    await page.waitForFunction(() => localStorage.getItem('formrec.share.quality') === '720')
    await page.reload()
    await page.locator('[data-sv-quality]').waitFor()
    expect(await page.locator('[data-sv-quality]').inputValue()).toBe('720')
    await ctx.close()

    const blocked = await context()
    await blocked.addInitScript(`Object.defineProperty(window, 'localStorage', { get() { throw new Error('denied') } })`)
    const page2 = await blocked.newPage()
    const errors: string[] = []
    page2.on('pageerror', (e) => errors.push(e.message))
    await page2.goto(page1)
    await page2.locator('[data-sv-quality]').waitFor()
    await page2.locator('[data-sv-quality]').selectOption('360')
    await page2.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentSrc.includes('q=360'))
    expect(errors).toEqual([])
    await blocked.close()
  })

  it('Auto follows the player size and the connection', async () => {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 3 })
    const page = await ctx.newPage()
    await page.addInitScript(`Object.defineProperty(navigator, 'connection', { value: { downlink: 50 } })`)
    await page.goto(page1)
    await page.locator('[data-sv-quality]').waitFor()
    // a tall player on a dense screen: Auto takes 1080
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).dataset['svHeight'] === '1080')
    expect(await page.locator('[data-sv-quality] option[value="auto"]').textContent()).toBe('Auto (1080p)')
    // the player shrinks (a narrow window): Auto looks again and takes less
    await page.setViewportSize({ width: 500, height: 800 })
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).dataset['svHeight'] === '720', null, { timeout: 15_000 })
    await ctx.close()

    const slow = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 3 })
    const p2 = await slow.newPage()
    await p2.addInitScript(`Object.defineProperty(navigator, 'connection', { value: { downlink: 1 } })`)
    await p2.goto(page1)
    await p2.locator('[data-sv-quality]').waitFor()
    await p2.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).dataset['svHeight'] === '360')
    await slow.close()
  }, 120_000)

  it('the embed player has the control too', async () => {
    const ctx = await context()
    const page = await ctx.newPage()
    await page.goto(page1.replace('/v/', '/e/'))
    expect(await page.locator('[data-sv-quality] option').count()).toBe(4)
    await ctx.close()
  })
})

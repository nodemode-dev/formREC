/**
 * The Clips action and the #/clips/<id> view in Chromium at 4x CPU throttling with the layout-shift observer: the
 * action in the player's More menu opens the view, the list shows the clips with their spans, shapes and links in rows
 * of one fixed height, making a clip through the page (a real render) and deleting one move nothing (layout shift 0,
 * and the boxes keep their sizes). Needs `npm run build`, FFmpeg with flite and a Chromium.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { ffmpegInfo } from '../src/features/edit/media.js'
import { fingerprint, speechTake, startApp, TOKEN, WEB, type Fixture, type TestApp } from './clips-kit.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-clips-shots')
const CLS = `window.__cls = 0; window.__shifts = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) { window.__cls += e.value; window.__shifts.push({ at: Math.round(e.startTime), value: e.value, nodes: e.sources.map((s) => (s.node && (s.node.className || s.node.nodeName)) + '') }) } } }).observe({ type: 'layout-shift', buffered: true })`

let canRun = false
let fx: Fixture
let t: TestApp
let browser: Browser
let before: Record<string, string>

const shift = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)

async function open(hash: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  page.setDefaultTimeout(120_000)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.goto(`${t.base}/?token=${TOKEN}${hash}`, { waitUntil: 'domcontentloaded' })
  return page
}

const box = async (page: Page, sel: string) => (await page.locator(sel).boundingBox())!

beforeAll(async () => {
  const info = await ffmpegInfo()
  let flite = false
  try { flite = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).includes('flite') } catch { /* no ffmpeg */ }
  canRun = info.found && info.subtitles && flite && existsSync(path.join(WEB, 'app.js'))
  if (!canRun) return
  await mkdir(SHOTS, { recursive: true })
  fx = await speechTake()
  t = await startApp(fx.dir)
  const first = await t.call(`/api/clips/${fx.id}`, 'POST', { count: 1, shapes: ['1:1'] })
  expect(first.status, JSON.stringify(first.body)).toBe(201)
  before = await fingerprint(path.join(fx.dir, 'recordings', fx.id))
  browser = await chromium.launch()
}, 300_000)

afterAll(async () => {
  await browser?.close()
  if (t) await t.app.close()
})

describe('Clips in the browser', () => {
  it('the player\'s More menu has the Clips action, which opens the view', async () => {
    if (!canRun) return
    const page = await open(`#/f/${fx.id}`)
    await page.waitForSelector('[data-player-more]')
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-player-more] summary')?.click())
    await page.click('[data-recording-action="clips"]')
    await page.waitForSelector('[data-view="clips"]')
    expect(await page.evaluate(() => location.hash)).toBe(`#/clips/${fx.id}`)
    await page.context().close()
  })

  it('lists the clips in fixed rows, makes one through the page and deletes one, with layout shift 0 at 4x', async () => {
    if (!canRun) return
    // Opening the player (the test above) lets the app write the recording's per-video settings; making clips must add nothing.
    before = await fingerprint(path.join(fx.dir, 'recordings', fx.id))
    const page = await open(`#/clips/${fx.id}`)
    await page.waitForSelector('[data-clips-list] [data-clip]')
    const row = page.locator('[data-clips-list] [data-clip]').first()
    expect(await row.getAttribute('data-shape')).toBe('1:1')
    expect(await row.locator('[data-clip-span]').innerText()).toMatch(/^\d+:\d\d - \d+:\d\d$/)
    expect(await row.locator('[data-clip-length]').innerText()).toMatch(/^0:[1-5]\d$|^1:00$/)
    expect(await row.locator('[data-clip-open]').getAttribute('href')).toMatch(/^#\/f\/.+/)
    expect(await page.locator('[data-clips-empty]').isHidden()).toBe(true)
    const sizes = async () => ({ list: await box(page, '[data-clips-list]'), status: await box(page, '[data-clips-status]'), tools: await box(page, '.clips-tools') })
    const start = await sizes()
    expect((await row.boundingBox())!.height).toBe(52)

    // Make a 16:9 clip through the page: a real render, with the page polling for progress while it runs.
    await page.click('[data-clips-shape="16:9"]')
    await page.click('[data-clips-shape="9:16"]')
    expect(await page.locator('[data-clips-shape][aria-pressed="true"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-clips-shape')))).toEqual(['16:9'])
    await page.selectOption('[data-clips-count]', '1')
    await page.click('[data-clips-make]')
    await page.waitForFunction(() => document.querySelectorAll('[data-clips-list] [data-clip]').length >= 2 && !document.querySelector<HTMLButtonElement>('[data-clips-make]')!.disabled, null, { timeout: 280_000 })
    expect(await page.locator('[data-clips-status]').getAttribute('data-tone')).toBe('ok')
    expect(await page.locator('[data-clips-list] [data-clip][data-shape="16:9"]').count()).toBe(1)
    const rows = await page.locator('[data-clips-list] [data-clip]').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))
    expect(new Set(rows)).toEqual(new Set([52]))
    expect(await sizes()).toEqual(start)

    await page.screenshot({ path: path.join(SHOTS, 'clips-view.png') })
    await page.click('[data-clips-delete]')
    await page.waitForSelector('[data-clips-list] [data-clip][data-deleted]')
    expect(await page.locator('[data-clips-list] [data-clip]:not([data-deleted])').count()).toBe(1)
    expect((await t.call(`/api/clips/${fx.id}`)).body.clips).toHaveLength(1)
    expect(await sizes()).toEqual(start)
    const shifts = await page.evaluate(() => (window as unknown as { __shifts: unknown[] }).__shifts)
    expect(shifts, JSON.stringify(shifts)).toEqual([])
    expect(await shift(page)).toBe(0)
    await page.context().close()
    expect(await fingerprint(path.join(fx.dir, 'recordings', fx.id))).toEqual(before)
  }, 300_000)

  it('shows the empty state in the same box for a recording without clips, and says what is missing when asked', async () => {
    if (!canRun) return
    const other = await fx.library.save({ formrec: 1, id: 'second-tour', title: 'Second tour', summary: '', source: 'person', createdAt: '2026-11-10T12:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 40_000, chapters: [] })
    expect(other.id).toBe('second-tour')
    const page = await open(`#/clips/second-tour`)
    await page.waitForSelector('[data-clips-empty]')
    expect(await page.locator('[data-clips-empty]').isVisible()).toBe(true)
    const list = await box(page, '.clips-box')
    expect(list.height).toBe(52 * 6)
    expect(await shift(page)).toBe(0)
    await page.context().close()
  })
})

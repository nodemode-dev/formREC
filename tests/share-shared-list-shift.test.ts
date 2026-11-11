/**
 * The owner's Shared list (#/shared) moves nothing while it loads: from a cold load of the list's own address and from the
 * player's page, at 4x, 8x and 16x CPU throttling with a second page burning the CPU. A failure names what moved.
 * Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'w'.repeat(40)
let app: App
let browser: Browser
let base: string

const WATCH = `window.__shift = 0; window.__src = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__shift += e.value; window.__src.push({ v: e.value, t: Math.round(e.startTime), s: (e.sources || []).map((s) => (s.node && s.node.nodeType === 1 ? s.node.tagName + '.' + s.node.className + '[' + (s.node.getAttribute('data-shared-row') || s.node.getAttribute('data-shared-settings') || '') + ']' : '?') + JSON.stringify(s.previousRect) + '->' + JSON.stringify(s.currentRect)) }) } }).observe({ type: 'layout-shift', buffered: true })`

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-shared-shift-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  await lib.prepare('tour')
  await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder('tour'), 'video.webm'))
  await lib.save({ ...rec, id: 'tour', video: 'video.webm' })
  await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  await owner('/api/share/recordings/tour', 'PUT', { privacy: 'link' })
  browser = await chromium.launch()
}, 120_000)

afterAll(async () => {
  await browser?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

/** A page that keeps the renderer pool busy. */
async function burner(ctx: BrowserContext): Promise<void> {
  const page = await ctx.newPage()
  await page.setContent('<script>setInterval(() => { const t = performance.now(); while (performance.now() - t < 40); }, 45)</script>')
}

async function open(rate: number): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(WATCH)
  await burner(ctx)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate })
  return { ctx, page }
}

/** 'none', or the layout shift with each moved element's rects, so a failure names what moved. */
async function moved(page: Page): Promise<string> {
  const text = await page.evaluate(() => {
    const w = window as unknown as { __shift: number; __src: unknown[] }
    return w.__shift === 0 ? 'none' : `${w.__shift} ${JSON.stringify(w.__src)}`
  })
  if (text !== 'none') process.stdout.write(`MOVED ${text}\n`)
  return text
}

describe.each([4, 8, 16])('the Shared list at %ix CPU throttling', (rate) => {
  it('moves nothing on a cold load of its address', async () => {
    const { ctx, page } = await open(rate)
    await page.goto(`${base}/?token=${TOKEN}#/shared`)
    await page.locator('[data-shared-row="tour"]').waitFor({ timeout: 90_000 })
    await page.waitForTimeout(1500)
    expect(await moved(page)).toBe('none')
    await ctx.close()
  }, 180_000)

  it('moves nothing when opened from the player', async () => {
    const { ctx, page } = await open(rate)
    await page.goto(`${base}/?token=${TOKEN}#/f/tour`)
    await page.locator('[data-share-open]').waitFor({ timeout: 90_000 })
    await page.waitForTimeout(1000)
    await page.goto(`${base}/#/shared`)
    await page.locator('[data-shared-row="tour"]').waitFor({ timeout: 90_000 })
    await page.waitForTimeout(1500)
    expect(await moved(page)).toBe('none')
    await ctx.close()
  }, 180_000)
})

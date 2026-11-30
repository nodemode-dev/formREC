/**
 * Audit of the interactive demo in real browsers: the share page's player walks in Chromium and Firefox (Firefox has
 * no layout-shift entries, so its page elements are sampled every frame instead), and pressing Build then Rebuild in
 * the app's editor moves nothing at 4x CPU throttling. Needs `npm run build` and FFmpeg; the Firefox half skips when
 * Playwright's Firefox is not installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, firefox, type Browser, type Page } from 'playwright'
import { TOKEN, world, type World } from './viewer-auth-helpers.js'

const ID = 'ib-2026-11-10-aaaaaa'
const FRESH = 'ib-2026-11-10-bbbbbb'
let w: World
let shareId = ''
let chrome: Browser
let fox: Browser
let appUrl = ''
const FOX = ((): boolean => { try { return existsSync(firefox.executablePath()) } catch { return false } })()
if (!FOX) console.warn('interactive-audit-browser: the Firefox walks skip, Playwright Firefox is not installed')

beforeAll(async () => {
  w = await world()
  const lib = w.app.features.library
  for (const id of [ID, FRESH]) {
    const dir = await lib.prepare(id)
    await copyFile(path.resolve('demos/self-tour/video.webm'), path.join(dir, 'video.webm'))
    await lib.save({
      formrec: 1, id, title: 'Browser demo', summary: 'About it', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
      viewport: { width: 1280, height: 720 },
      chapters: [
        { stepId: 'a', title: 'Opening', say: 'Hello there', startMs: 0, endMs: 6000, code: [], action: 'click', actionMs: 1000, box: { x: 100, y: 100, width: 200, height: 80 } },
        { stepId: 'b', title: 'Second', say: 'And then this', startMs: 6000, endMs: 12_000, code: [], action: 'click', actionMs: 7000, box: { x: 300, y: 200, width: 100, height: 40 } },
        { stepId: 'c', title: 'Third', say: 'Last one', startMs: 12_000, endMs: 19_000, code: [], action: 'click', actionMs: 13_000 },
      ],
    })
  }
  expect((await w.owner(`/api/interactive/${ID}/build`, 'POST')).status).toBe(200)
  shareId = await w.share(ID, { privacy: 'link' })
  appUrl = `http://127.0.0.1:${(w.app.server.address() as AddressInfo).port}/?token=${TOKEN}#/interactive/${FRESH}`
  chrome = await chromium.launch()
  if (FOX) fox = await firefox.launch()
}, 120_000)
afterAll(async () => {
  await chrome?.close()
  await fox?.close()
  await w?.close()
})

const CLS = 'window.__cls = 0; window.__src = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) { window.__cls += e.value; window.__src.push(e.sources.map((s) => (s.node.className || s.node.nodeName) + " " + JSON.stringify(s.previousRect) + ">" + JSON.stringify(s.currentRect))) } } }).observe({ type: "layout-shift", buffered: true })'
const shift = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)

/** Boxes of the page's own elements, read every frame: the largest movement of any of them is the shift. */
const SAMPLER = `window.__moved = 0; window.__last = null;
const names = ['.iv-stage', '.iv-callout', '.iv-bar', '.iv-title'];
const tick = () => { const now = names.map((n) => { const e = document.querySelector(n); if (!e) return null; const r = e.getBoundingClientRect(); return [r.x + scrollX, r.y + scrollY, r.width, r.height] });
  if (window.__last) now.forEach((b, i) => { const a = window.__last[i]; if (a && b) { const d = Math.max(...a.map((v, k) => Math.abs(v - b[k]))); if (d > window.__moved) { window.__moved = d; window.__what = names[i] + ' ' + JSON.stringify(a) + ' > ' + JSON.stringify(b) + ' at ' + document.readyState } } });
  window.__last = now; requestAnimationFrame(tick) }; requestAnimationFrame(tick)`

async function walk(page: Page, url: string): Promise<void> {
  await page.goto(url)
  await page.locator('[data-iv-root] [data-iv-title]').waitFor()
  await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>('.iv-img[data-active]'); return Boolean(img && img.complete && img.naturalWidth > 0) })
  const index = (): Promise<string | null> => page.locator('[data-iv-root]').getAttribute('data-iv-index')
  expect(await index()).toBe('0')
  await page.keyboard.press('ArrowRight')
  expect(await index()).toBe('1')
  expect(await page.locator('[data-iv-hotspot]').getAttribute('data-iv-has')).toBe('true')
  await page.keyboard.press('Space')
  expect(await index()).toBe('2')
  await page.keyboard.press('Backspace')
  expect(await index()).toBe('1')
  await page.keyboard.press('End')
  expect(await index()).toBe('2')
  await page.keyboard.press('Home')
  expect(await index()).toBe('0')
  await page.locator('[data-iv-next]').click()
  expect(await index()).toBe('1')
  await page.locator('[data-iv-back]').click()
  expect(await index()).toBe('0')
  await page.locator('[data-iv-hotspot]').dispatchEvent('click')
  expect(await index()).toBe('1')
  expect(await page.locator('video[controls], [controls]').count()).toBe(0)
}

describe('the player', () => {
  it('walks in Chromium and does not shift at 4x', async () => {
    const context = await chrome.newContext({ viewport: { width: 1200, height: 800 } })
    const page = await context.newPage()
    await page.addInitScript(CLS)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await walk(page, `${w.origin}/i/${shareId}`)
    expect(await shift(page)).toBe(0)
    await context.close()
  }, 90_000)

  it.skipIf(!FOX)('walks in Firefox and no element of the page moves', async () => {
    const context = await fox.newContext({ viewport: { width: 1200, height: 800 } })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.addInitScript(SAMPLER)
    await walk(page, `${w.origin}/i/${shareId}`)
    expect(errors).toEqual([])
    expect(await page.evaluate(() => (window as unknown as { __moved: number; __what: string }).__what ?? '')).toBe('')
    await context.close()
  }, 90_000)

  it.skipIf(!FOX)('the embed walks in Firefox too', async () => {
    const context = await fox.newContext({ viewport: { width: 900, height: 700 } })
    const page = await context.newPage()
    await walk(page, `${w.origin}/i/${shareId}?embed=1`)
    await context.close()
  }, 90_000)
})

describe('the owner builds', () => {
  it('Build, then Rebuild, shift nothing at 4x', async () => {
    const context = await chrome.newContext({ viewport: { width: 1400, height: 900 } })
    const page = await context.newPage()
    await page.addInitScript(CLS)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(appUrl)
    const root = page.locator('[data-interactive-view]')
    await root.waitFor()
    await page.locator('[data-ive-empty]').waitFor()
    await page.waitForTimeout(500)
    expect(await shift(page)).toBe(0)
    await page.locator('[data-ive-build]').click()
    await page.waitForFunction(() => document.querySelector('[data-interactive-view]')?.getAttribute('data-ive-state') === 'built', undefined, { timeout: 60_000 })
    await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>('.iv-img[data-active]'); return Boolean(img && img.complete && img.naturalWidth > 0) })
    await page.waitForTimeout(500)
    const afterBuild = await shift(page)
    await page.locator('[data-ive-build]').click()
    await page.waitForFunction(() => !document.querySelector('[data-interactive-view]')!.hasAttribute('data-ive-busy'))
    await page.waitForTimeout(800)
    const afterRebuild = await shift(page)
    expect({ afterBuild, afterRebuild, sources: await page.evaluate(() => (window as unknown as { __src: string[] }).__src) }).toEqual({ afterBuild: 0, afterRebuild: 0, sources: [] })
    await context.close()
  }, 120_000)
})

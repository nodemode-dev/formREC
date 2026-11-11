/**
 * The Zoom block of Settings, Integrations and the Library's Zoom meetings filter in Chromium (4x CPU throttling, the
 * layout-shift observer): connect, load the cloud meetings (30 a page, then the rest), import a picked one, turn
 * auto-import on, and filter the library to the imported meetings. Layout shift must be 0. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { connectS2S, makeMedia, startFakeZoom, startTestApp, stopTestApp, TOKEN, WEB, type FakeMeeting, type FakeZoom, type TestApp } from './zoom-kit.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-zoom-shots')
const now = Date.now()
const meetings: FakeMeeting[] = Array.from({ length: 34 }, (_, i) => ({ uuid: `u-${i}`, id: 500 + i, topic: `Team call ${i}`, start: new Date(now - (i * 0.4 + 0.1) * 86_400_000).toISOString(), minutes: 25, withVtt: i === 0 }))
const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`

let z: FakeZoom
let t: TestApp
let browser: Browser

const shift = async (page: Page): Promise<number> => {
  await page.waitForTimeout(1500)
  return page.evaluate(() => (window as unknown as { __cls: number }).__cls)
}

async function open(hash: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  page.setDefaultTimeout(60_000)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.goto(`${t.base}/?token=${TOKEN}${hash}`, { waitUntil: 'domcontentloaded' })
  return page
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'app.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  z = await startFakeZoom(await makeMedia(), meetings)
  t = await startTestApp()
  expect((await connectS2S(t, z)).status).toBe(200)
  browser = await chromium.launch()
}, 120_000)

afterAll(async () => {
  await browser?.close()
  if (t) await stopTestApp(t)
  await z.close()
})

describe('Zoom in the browser', () => {
  it('Settings, Integrations, Zoom: connected, lists 30 then the rest, imports one, switches auto-import, no layout shift', async () => {
    const page = await open('')
    await page.waitForFunction(() => !!document.querySelector('[data-settings-open]'))
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
    await page.click('[data-settings-tab="integrations"]')
    await page.locator('[data-zoom-settings]').waitFor()
    await page.waitForFunction(() => /Connected/.test(document.querySelector('[data-zoom-status]')?.textContent ?? ''))
    expect(await page.locator('[data-zoom-field="clientId"]').inputValue()).toBe('client_abc')
    expect(await page.locator('[data-zoom-field="clientSecret"]').inputValue()).toBe('')
    expect(await page.locator('[data-zoom-field="clientSecret"]').getAttribute('placeholder')).toMatch(/^Set/)

    await page.click('[data-zoom-load]')
    await page.waitForFunction(() => document.querySelectorAll('[data-zoom-item]').length === 30)
    expect(await page.locator('[data-zoom-more]').isEnabled()).toBe(true)
    await page.click('[data-zoom-more]')
    await page.waitForFunction(() => document.querySelectorAll('[data-zoom-item]').length === 34)
    expect(await page.locator('[data-zoom-more]').isEnabled()).toBe(false)

    await page.locator('[data-zoom-item="u-0"] [data-zoom-pick]').check()
    await page.click('[data-zoom-import]')
    await page.waitForFunction(() => document.querySelector('[data-zoom-item="u-0"]')?.getAttribute('data-imported') === 'true', undefined, { timeout: 90_000 })

    await page.locator('[data-zoom-auto]').evaluate((el: HTMLInputElement) => el.click())
    await page.waitForFunction(() => /Auto-import|New recordings/.test(document.querySelector('[data-zoom-note]')?.textContent ?? ''))
    expect((await t.owner('/api/zoom')).body.autoImport).toBe(true)
    await page.waitForFunction(() => document.querySelector('[data-zoom-last-check]')?.textContent !== 'Never')

    const cls = await shift(page)
    console.log(`layout shift, Zoom settings: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'zoom-settings.png') })
    await page.context().close()
  }, 180_000)

  it('the Library filters to Zoom meetings without shifting', async () => {
    await t.owner('/api/zoom/import', 'POST', { uuids: ['u-1'] })
    await t.app.features.library.save({ formrec: 1, id: 'plain-one-2026-11-10-aaaaaa', title: 'Plain one', summary: '', source: 'person', createdAt: new Date().toISOString(), mode: 'screen', durationMs: 1000, chapters: [] })
    const page = await open('#/library')
    await page.locator('[data-library-cards] .card').first().waitFor()
    expect(await page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(3)
    await page.locator('[data-library-filter="zoom"]').check()
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('[data-library-cards] [data-recording]')].filter((c) => c.offsetParent !== null).length === 2)
    await page.locator('[data-library-filter="zoom"]').uncheck()
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('[data-library-cards] [data-recording]')].filter((c) => c.offsetParent !== null).length === 3)
    await page.locator('[data-library-filter="zoom"]').check()
    const cls = await shift(page)
    console.log(`layout shift, Library Zoom filter: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'zoom-library.png') })
    await page.context().close()
  }, 120_000)

  it('the Zoom filter follows a meeting imported while the Library is open', async () => {
    const count = 'n => [...document.querySelectorAll("[data-library-cards] [data-recording]")].filter((c) => c.offsetParent !== null).length === n'
    const page = await open('#/library')
    await page.locator('[data-library-cards] .card').first().waitFor()
    await page.locator('[data-library-filter="zoom"]').check()
    await page.waitForFunction(count, 2)
    // Another meeting arrives (as auto-import would bring it) while the page stays open. Archiving the plain recording
    // reloads the cards in place (the new meeting's card appears); turning the filter on again must list it too, so the
    // filter cannot keep the list it read when the view was built.
    expect((await t.owner('/api/zoom/import', 'POST', { uuids: ['u-2'] })).status).toBe(200)
    await page.locator('[data-library-filter="zoom"]').uncheck()
    await page.waitForFunction(count, 3)
    const plain = page.locator('[data-recording="plain-one-2026-11-10-aaaaaa"]')
    await plain.hover()
    await plain.locator('[data-library-select]').check()
    await page.locator('[data-library-bulk="archive"]').click()
    await page.waitForFunction(count, 3)
    await page.locator('[data-library-filter="zoom"]').check()
    await page.waitForFunction(count, 3)
    await page.waitForTimeout(500)
    expect(await page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(3)
    await page.context().close()
  }, 120_000)
})

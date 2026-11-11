/**
 * The freshness check and re-record through the running app and a browser (needs `npm run build`): a walkthrough
 * recorded by the runner, the site changed, the check run through the app's route, the library card's badge, the
 * player's Freshness panel with the recorded and the current picture side by side, a re-record from the panel, and the
 * share page's "Updated on". Layout shift is measured from the first frame to the end and must be 0.
 * Screenshots go to FORMREC_SHOTS (default: the OS temp folder).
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
import { recordWalkthrough } from '../src/runner/headless.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { tempDir } from './helpers.js'
import { shopWalkthrough, startShop, type Shop } from './fixtures/wtdiff-site.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'w'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-wtdiff-shots')
const CLS = `window.__cls = 0; window.__clsDom = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__clsDom += e.value } }).observe({ type: 'layout-shift', buffered: true })`
let app: App
let base: string
let browser: Browser
let shop: Shop
let id = ''

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'wtdiff.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  shop = await startShop()
  app = createApp({ dataDir: await tempDir('formrec-wtdiff-e2e-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await shop?.close()
  await runtimeFor(app.features).stop()
  await app?.close()
})

async function fresh(): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return { ctx, page }
}

/** A poll that waits as long as a throttled browser needs. */
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 30_000 })

const shift = (page: Page): Promise<{ all: number; dom: number }> =>
  page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } })

describe.skipIf(!ffmpegAvailable())('walkthroughs that keep themselves current, in the app', () => {
  it('records, finds the site changed, badges the card, shows the Freshness panel, re-records and says Updated on the share page', async () => {
    const parsed = parseWalkthrough(shopWalkthrough(shop.url))
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
    const rec = await recordWalkthrough(parsed.walkthrough, { library: app.features.library, browser })
    id = rec.id

    shop.state.heading = 'Autumn shop'
    shop.state.saveColour = '#c22'
    const report = await owner(`/api/wtdiff/recordings/${id}/check`, 'POST')
    expect(report.status).toBe('stale')
    expect(report.steps.filter((s: { status: string }) => s.status !== 'same').map((s: { stepId: string }) => s.stepId)).toEqual(expect.arrayContaining(['heading', 'save']))

    const { ctx, page } = await fresh()
    // The library card carries the badge, drawn in its first frame and only filled in.
    await page.goto(`${base}/?token=${TOKEN}#/library`)
    const badge = page.locator(`[data-recording="${id}"] [data-library-fresh]`)
    await expect.poll(() => badge.getAttribute('data-fresh'), { timeout: 30_000 }).toBe('stale')
    expect(await badge.textContent()).toBe('Out of date')
    await page.screenshot({ path: path.join(SHOTS, 'wtdiff-library-badge.png') })

    // The player's Freshness panel: a row per step, the recorded picture and the current one side by side.
    await page.goto(`${base}/?token=${TOKEN}#/f/${id}`)
    await page.click('[data-player-tab="freshness"]')
    const panel = page.locator('[data-wtdiff-panel]')
    await panel.waitFor()
    await poll(() => panel.locator('[data-wtdiff-state]').getAttribute('data-wtdiff-state')).toBe('stale')
    const row = (step: string) => panel.locator(`[data-wtdiff-step="${step}"]`)
    await poll(() => row('heading').getAttribute('data-status')).toBe('changed')
    expect(await row('heading').locator('[data-wtdiff-why]').textContent()).toMatch(/Spring/)
    expect(await row('name').getAttribute('data-status')).toBe('same')
    for (const kind of ['recorded', 'now']) {
      const img = row('heading').locator(`[data-wtdiff-shot="${kind}"] img`)
      await poll(() => img.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0)).toBe(true)
    }
    await page.screenshot({ path: path.join(SHOTS, 'wtdiff-freshness-panel.png') })

    // Check from the panel: the status line says it is working; the rows stay where they are.
    const before = await row('heading').boundingBox()
    await panel.locator('[data-wtdiff-check]').click()
    await poll(() => panel.locator('[data-wtdiff-status-line]').textContent()).toMatch(/Checking/)
    await expect.poll(() => panel.locator('[data-wtdiff-status-line]').textContent(), { timeout: 60_000 }).toBe('')
    expect(await row('heading').boundingBox()).toEqual(before)

    // Choose a schedule: it is kept with the recording.
    await panel.locator('[data-wtdiff-schedule]').selectOption('daily')
    await poll(async () => (await owner(`/api/wtdiff/recordings/${id}`)).schedule.mode).toBe('daily')

    // Everything the card and the panel do up to here moves no page element (the browser's own media controls, which
    // have no element of the page in them, are counted apart, as in the share tests).
    const during = await shift(page)
    expect(during.dom).toBe(0)
    expect(during.all).toBeLessThan(0.01)

    // Record the changed steps again from the panel: a new version of the same recording.
    await panel.locator('[data-wtdiff-rerecord="changed"]').click()
    await expect.poll(async () => (await owner(`/api/recordings/${id}`)).version, { timeout: 120_000 }).toBe(2)
    await page.waitForFunction(() => /Version 2/.test(document.querySelector('[data-wtdiff-line]')?.textContent ?? ''), undefined, { timeout: 30_000 })
    await page.click('[data-player-tab="freshness"]')
    await poll(() => page.locator('[data-wtdiff-panel] [data-wtdiff-state]').getAttribute('data-wtdiff-state')).toBe('fresh')
    await page.screenshot({ path: path.join(SHOTS, 'wtdiff-freshness-after.png') })
    const s = await shift(page)
    process.stdout.write(`wtdiff layout shift: ${JSON.stringify(s)}\n`)
    // After the re-record the player is drawn again for the new video; the only shift allowed is the browser's own
    // media controls (no page element in it), as in the other players' tests.
    expect(s.dom).toBe(0)
    expect(s.all).toBeLessThan(0.01)

    // The library no longer marks it.
    await page.goto(`${base}/?token=${TOKEN}#/library`)
    await page.locator(`[data-recording="${id}"]`).waitFor()
    await poll(() => page.locator(`[data-recording="${id}"] [data-library-fresh]`).getAttribute('data-fresh')).toBe('')

    // The share page says when it was updated.
    const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
    const made = await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })
    const viewer = await ctx.newPage()
    await viewer.goto(`https://127.0.0.1:${on.listener.port}/v/${made.share.shareId}`)
    const meta = (await viewer.locator('[data-sv-meta]').textContent()) ?? ''
    expect(meta).toMatch(/Updated on \w{3} \d{1,2}, \d{4}/)
    await viewer.screenshot({ path: path.join(SHOTS, 'wtdiff-share-updated.png') })
    await ctx.close()
  }, 400_000)
})

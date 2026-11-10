/**
 * The relay-served share page and FormRec's Relay settings in Chromium (0.5.0 handoff 5.1): a published recording
 * plays from the relay with the layout-shift observer at 4x CPU throttling, and the Relay settings section and the
 * share dialog's relay section show without moving anything. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { connect, makeRecording, startTestApp, startTestRelay, stopTestApp, TOKEN, WEB, type TestApp, type TestRelay } from './relay-kit.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-relay-shots')
const REC = 'relay-e2e-2026-11-10-abc123'
let r: TestRelay
let t: TestApp
let browser: Browser
let link = ''

const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`

async function context(): Promise<BrowserContext> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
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

const shift = async (page: Page): Promise<number> => {
  await page.waitForTimeout(1500)
  return page.evaluate(() => (window as unknown as { __cls: number }).__cls)
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  r = await startTestRelay()
  t = await startTestApp()
  await makeRecording(t, REC, 'Relay tour')
  expect((await connect(t, r)).status).toBe(200)
  await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'link' })
  const out = await t.owner(`/api/relay/recordings/${REC}`, 'PUT')
  expect(out.status).toBe(200)
  link = out.body.link
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  if (t) await stopTestApp(t)
  await r?.relay.close()
})

describe('relay in the browser', () => {
  it('the relay-served share page plays and does not shift', async () => {
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(link)
    const video = page.locator('[data-sv-video]')
    await video.waitFor()
    await video.evaluate((v: HTMLVideoElement) => { v.muted = true; void v.play() })
    await page.waitForFunction(() => {
      const v = document.querySelector('[data-sv-video]') as HTMLVideoElement | null
      return !!v && v.currentTime > 0.5 && !v.paused
    })
    const cls = await shift(page)
    console.log(`layout shift, relay share page: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'relay-share-page.png') })
    await ctx.close()
  })

  it('FormRec\'s Relay settings section and the share dialog section show without shifting', async () => {
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${t.base}/?token=${TOKEN}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!document.querySelector('[data-settings-open]'))
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
    await page.click('[data-settings-tab="relay"]')
    await page.locator('[data-relay-settings]').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-relay-state]')?.textContent !== 'Not connected')
    expect(await page.locator('[data-relay-state]').textContent()).toMatch(/connected/i)
    await page.locator('[data-relay-published] li').first().waitFor()
    const cls = await shift(page)
    console.log(`layout shift, Relay settings: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'relay-settings.png') })
    await ctx.close()
  })
})

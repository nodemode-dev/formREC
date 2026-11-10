/**
 * The chapters editor's "Suggest chapters from screen changes" button in Chromium: it asks for the suggestions, shows them
 * in a confirm, and saves them as the person's edit only when accepted (declining saves nothing). Layout shift is measured
 * with the layout-shift observer at 4x CPU throttling for the AI panel's own elements and must be 0. Needs `npm run build`
 * (serves dist/web) and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { has } from '../src/features/ai/media.js'
import { tempDir } from './helpers.js'
import { syntheticVideo } from './fixtures/scenes-video.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'd'.repeat(40)
const ffmpeg = await has('ffmpeg')
const withFfmpeg = ffmpeg ? it : it.skip
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!ffmpeg) return
  if (!existsSync(path.join(WEB, 'ai-panel.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-scenes-e2e-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [], provider: 'local' }) })
  const lib = app.features.library
  await lib.save({ formrec: 1, id: 'screens', title: 'Three screens', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 18_000, chapters: [] })
  syntheticVideo(lib.file('screens', 'video.webm'))
  browser = await chromium.launch()
}, 180_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('scene chapters in the AI panel', () => {
  withFfmpeg('suggests, asks, saves only when accepted, and moves nothing at 4x CPU throttling', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.addInitScript(() => {
      const w = window as unknown as { __ai: number; __all: number }
      w.__ai = 0
      w.__all = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; sources: { node?: Node }[] }[]) {
          w.__all += e.value
          const nodes = e.sources.map((s) => (s.node instanceof Element ? s.node : s.node?.parentElement) ?? null)
          if (nodes.some((n) => n?.closest('[data-ai-panel]'))) w.__ai += e.value
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    const dialogs: string[] = []
    let accept = false
    page.on('dialog', (d) => { dialogs.push(d.message()); void (accept ? d.accept() : d.dismiss()) })
    await page.goto(`${base}/?token=${TOKEN}#/f/screens`)
    await page.waitForSelector('[data-ai-panel] [data-ai-note]', { state: 'attached' })
    await page.waitForFunction(() => document.querySelector('[data-ai-note]')?.textContent !== 'Loading...')
    await page.click('[data-player-tab="ai"]')
    const box = async (): Promise<DOMRect> => page.$eval('[data-ai-editor="chapters"]', (e) => e.getBoundingClientRect())
    const before = await box()

    await page.click('[data-ai-scenes]')
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-ai-scenes]')?.disabled === false && (document.querySelector('[data-ai-note]')?.textContent ?? '').length > 0)
    await page.waitForTimeout(300)
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0]).toMatch(/Use these 3 chapters/)
    expect(await page.inputValue('[data-ai-out="chapters"]')).toBe('')

    accept = true
    await page.click('[data-ai-scenes]')
    await page.waitForFunction(() => /^0:00 .+\n0:0[56] .+\n0:1[12] .+$/.test(document.querySelector<HTMLTextAreaElement>('[data-ai-out="chapters"]')?.value ?? ''))
    await page.waitForFunction(() => document.querySelector('[data-ai-by="chapters"]')?.textContent === 'By you')
    await page.waitForTimeout(400)
    const after = await box()
    const shifts = await page.evaluate(() => { const w = window as unknown as { __ai: number; __all: number }; return { own: w.__ai, all: w.__all } })
    console.log(`scene chapters layout shift (the AI panel's own): ${shifts.own.toFixed(4)}; every shift on the page: ${shifts.all.toFixed(4)}`)
    expect(shifts.own).toBe(0)
    expect(after.height).toBe(before.height)
    expect(after.width).toBe(before.width)
    await context.close()
  }, 120_000)
})

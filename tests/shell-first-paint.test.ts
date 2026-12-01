/**
 * The app's first frame is the whole shell: Chrome paints nothing until the page's HTML is parsed to its end, so a
 * slow parse (CPU load, a slow disk) never shows a half-made title bar that then moves. The page is served with a
 * pause in the middle of the View menu's button, where a paint would show that button empty.
 * Needs `npm run build`.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import http from 'node:http'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'p'.repeat(40)
const PAUSE_MS = 1500
let app: App
let slow: http.Server
let base: string
let browser: Browser

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'index.html'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-first-paint-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const up = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  // In front of the app: everything passes through, except that the page stops for a while inside the View button.
  slow = http.createServer((req, res) => {
    void (async () => {
      const r = await fetch(up + (req.url ?? '/'), { headers: { cookie: req.headers.cookie ?? '' } })
      const body = Buffer.from(await r.arrayBuffer())
      const type = r.headers.get('content-type') ?? ''
      const cookie = r.headers.get('set-cookie')
      res.writeHead(r.status, { 'Content-Type': type, ...(cookie ? { 'Set-Cookie': cookie } : {}) })
      const mark = '<span class="menu-bar-label">View'
      const at = type.includes('text/html') ? body.indexOf(mark) : -1
      if (at < 0) return void res.end(body)
      const cut = at + mark.length - 'View'.length
      res.write(body.subarray(0, cut))
      await new Promise((d) => setTimeout(d, PAUSE_MS))
      res.end(body.subarray(cut))
    })().catch(() => res.destroy())
  })
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 60_000)

afterAll(async () => {
  await browser?.close()
  slow?.close()
  await app?.close()
})

it('paints nothing until the shell is parsed to its end', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.goto(`${base}/?token=${TOKEN}#/shared`, { timeout: 60_000 })
  await page.waitForFunction(() => performance.getEntriesByType('paint').length > 0)
  const t = await page.evaluate(() => ({
    paint: performance.getEntriesByType('paint')[0]!.startTime,
    parsed: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).domInteractive,
  }))
  expect(t.parsed).toBeGreaterThan(PAUSE_MS - 100)
  expect(t.paint).toBeGreaterThanOrEqual(t.parsed - 50)
  await page.close()
}, 120_000)

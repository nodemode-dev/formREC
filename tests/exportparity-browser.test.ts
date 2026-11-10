/**
 * The landscape bubble (16:9) in Chromium, at 4x CPU throttling with layout shift 0: chosen in the effects panel of the
 * studio's check view, laid out in the player from a stored layout (box, rounded corners, the frame's shadow), and drawn
 * by the desktop app's floating bubble page (docs/parity/effects.md, row R1-15). Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { bubbleRect } from '../src/features/effects/schema.js'
import { bubbleFromPrefs } from '../src/features/extension/gate.js'
import { parsePrefs } from '../shared/effects-layout.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'studio-guest')
const TOKEN = 'd'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'effects-pipeline.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-swiftshader'] })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function measuredPage(throttle = 4): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number }
    w.__cls = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) w.__cls += e.value
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const page = await context.newPage()
  const errors: Error[] = []
  page.on('pageerror', (e) => errors.push(e))
  ;(page as unknown as { errors: Error[] }).errors = errors
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
  return page
}

const shift = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)

describe('the landscape bubble in a browser', () => {
  it('is a shape in the studio\'s effects panel: chosen, remembered, 16:9 at the landscape sizes, rounded, with layout shift 0', async () => {
    const page = await measuredPage()
    await page.goto(`${base}/?token=${TOKEN}#/effects`)
    await page.locator('[data-effects-panel]').waitFor()
    expect(await page.locator('[data-effects-shape] [data-value]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['value']))).toEqual(['circle', 'rounded', 'square', 'portrait', 'landscape'])
    await page.locator('[data-effects-shape] [data-value="landscape"]').click()
    await page.locator('[data-effects-try]').click()
    await expect.poll(() => page.locator('[data-effects-preview-video]').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 60_000 }).toBeGreaterThan(0)
    const stage = page.locator('[data-effects-check-stage]')
    expect(await stage.getAttribute('data-effects-bubble')).toBe('landscape')
    const geo = await page.evaluate(() => {
      const box = document.querySelector('[data-effects-check-stage] .rv-stage-screen')!.getBoundingClientRect()
      const bubble = document.querySelector('[data-effects-check-bubble]')!
      const b = bubble.getBoundingClientRect()
      return { box: { w: box.width, h: box.height }, b: { x: b.x - box.x, y: b.y - box.y, w: b.width, h: b.height }, radius: getComputedStyle(bubble).borderTopLeftRadius }
    })
    const want = bubbleRect({ shape: 'landscape', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } }, geo.box.w, geo.box.h)
    expect(Math.abs(geo.b.w - want.width)).toBeLessThan(2)
    expect(Math.abs(geo.b.h - want.height)).toBeLessThan(2)
    expect(Math.abs(geo.b.x - want.x)).toBeLessThan(2)
    expect(Math.abs(geo.b.y - want.y)).toBeLessThan(2)
    expect(Math.abs(geo.b.w / geo.b.h - 16 / 9)).toBeLessThan(0.05)
    // Wider than a square bubble of the same step (0.27 against 0.2 of the picture's width).
    expect(geo.b.w / geo.box.w).toBeCloseTo(0.27, 2)
    expect(parseFloat(geo.radius)).toBeGreaterThan(0)
    expect(parseFloat(geo.radius)).toBeLessThan(geo.b.h / 2)
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('formrec.effects') ?? '{}'))
    expect(stored.bubble.shape).toBe('landscape')
    await page.locator('[data-effects-size]').fill('5')
    await expect.poll(() => page.locator('[data-effects-check-bubble]').evaluate((e) => e.getBoundingClientRect().width / e.closest('.rv-stage-screen')!.getBoundingClientRect().width)).toBeCloseTo(0.42, 2)
    const cls = await shift(page)
    console.log(`landscape in the effects check view, layout shift at 4x CPU throttling: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await page.context().close()
  }, 240_000)

  it('is laid out by the player from a stored layout, with its frame, and the schema takes it', async () => {
    const library = app.features.library
    const id = 'landscape-take'
    const folder = await library.prepare(id)
    const demo = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8')) as { tracks: { kind: string; host: boolean; file: string }[] }
    await copyFile(path.join(DEMO, demo.tracks.find((t) => t.kind === 'camera' && t.host)!.file), path.join(folder, 'track-host-screen.webm'))
    await copyFile(path.join(DEMO, demo.tracks.find((t) => t.kind === 'camera' && !t.host)!.file), path.join(folder, 'track-host-camera.webm'))
    await library.save({
      formrec: 1, id, title: 'Landscape take', summary: '', source: 'person', createdAt: new Date().toISOString(), mode: 'screen',
      video: 'track-host-screen.webm', durationMs: 20000, chapters: [],
      tracks: [
        { id: 'host-screen', kind: 'screen', person: 'Host', host: true, file: 'track-host-screen.webm', offsetMs: 0, durationMs: 20000, bytes: 50507, complete: true },
        { id: 'host-camera', kind: 'camera', person: 'Host', host: true, file: 'track-host-camera.webm', offsetMs: 0, durationMs: 20000, bytes: 58136, complete: true },
      ],
    })
    const layout = { shape: 'landscape', size: 4, position: { corner: 'top-left' }, frame: { style: 'double', color: '#22c55e' } }
    const put = await fetch(`${base}/api/effects/${id}`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ bubble: layout }) })
    expect(put.status).toBe(200)
    const bad = await fetch(`${base}/api/effects/${id}`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ bubble: { shape: 'wide' } }) })
    expect(bad.status).toBe(400)
    const page = await measuredPage()
    await page.goto(`${base}/?token=${TOKEN}#/f/${id}`)
    await page.locator('[data-effects-bubble="landscape"]').waitFor({ timeout: 15_000 })
    const g = await page.evaluate(() => {
      const box = document.querySelector('[data-player-stage] .rv-stage-screen')!.getBoundingClientRect()
      const bubble = document.querySelector('[data-player-stage] video.bubble')!
      const r = bubble.getBoundingClientRect()
      const style = getComputedStyle(bubble)
      return { box: { w: box.width, h: box.height }, b: { x: r.x - box.x, y: r.y - box.y, w: r.width, h: r.height }, shadow: style.boxShadow, radius: style.borderTopLeftRadius }
    })
    const want = bubbleRect(layout as never, g.box.w, g.box.h)
    expect(Math.abs(g.b.x - want.x)).toBeLessThan(2)
    expect(Math.abs(g.b.y - want.y)).toBeLessThan(2)
    expect(Math.abs(g.b.w - want.width)).toBeLessThan(2)
    expect(Math.abs(g.b.h - want.height)).toBeLessThan(2)
    expect(g.shadow).toContain('rgb(34, 197, 94)')
    // 6 percent of the width, across and down (the computed value keeps the percentages).
    const [across, down] = g.radius.split(' ').map((v) => (parseFloat(v) / 100))
    expect(Math.abs(across! * g.b.w - want.width * 0.06)).toBeLessThan(1.5)
    expect(Math.abs((down ?? across!) * g.b.h - want.width * 0.06)).toBeLessThan(1.5)
    const cls = await shift(page)
    console.log(`landscape in the player, layout shift at 4x CPU throttling: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await page.context().close()
  }, 240_000)

  it('is drawn 16:9 by the desktop app\'s bubble page and sized for the extension\'s', async () => {
    const put = await fetch(`${base}/api/effects/-/prefs`, {
      method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bubble: { shape: 'landscape', size: 3, position: { corner: 'bottom-left' }, frame: { style: 'ring', color: '#ffffff' } }, mirror: false }),
    })
    expect(put.status).toBe(200)
    const context = await browser.newContext({ viewport: { width: 240, height: 240 }, deviceScaleFactor: 1, permissions: ['camera'] })
    const page = await context.newPage()
    await page.addInitScript(() => { (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke: () => Promise.resolve(null) } })
    await page.goto(`${base}/desktop-bubble.html?token=${TOKEN}`)
    await expect.poll(() => page.locator('[data-desktop-bubble]').getAttribute('data-shape')).toBe('landscape')
    const r = await page.locator('[data-desktop-bubble]').evaluate((e) => { const b = e.getBoundingClientRect(); return { w: b.width, h: b.height, y: b.y } })
    expect(Math.abs(r.w / r.h - 16 / 9)).toBeLessThan(0.06)
    expect(Math.abs(r.y + r.h / 2 - 120)).toBeLessThan(2)
    await context.close()
    const prefs = parsePrefs(JSON.stringify({ bubble: { shape: 'landscape', size: 4, position: { corner: 'top-right' }, frame: { style: 'none', color: '#ffffff' } } }))
    expect(bubbleFromPrefs(prefs as never)).toMatchObject({ shape: 'landscape', size: 340, corner: 'top-right', border: false })
  }, 120_000)
})

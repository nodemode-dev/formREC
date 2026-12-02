/**
 * The native display feed in the studio, in Chromium against a real server whose display is a real X server (Xvfb with
 * two screens of different sizes and colours): the choice sits in the Display panel from the first paint (layout
 * shift 0 at 4x CPU throttling), a take with the choice never opens the browser's screen picker, pause and Live
 * Rewind work on the native track as on a browser one, and the saved recording plays in the player with the second
 * monitor's size and colour. Needs `npm run build` (serves dist/web); skips with its reason without Xvfb, xrandr, cc,
 * ffprobe or FFmpeg's x11grab.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'
import { decodeErrors, expectPixel, paint, pictureSize, startXvfb, x11Missing, type Xvfb } from './x11-helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'u'.repeat(40)
const reason = await x11Missing()
if (reason) console.warn(`desktop-x11-studio: skipped, ${reason}`)

const saved = { DISPLAY: process.env['DISPLAY'], WAYLAND_DISPLAY: process.env['WAYLAND_DISPLAY'] }
let x: Xvfb
let stopPaint: () => void
let app: App
let base: string
let browser: Browser

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}

beforeAll(async () => {
  if (reason) return
  if (!existsSync(path.join(WEB, 'desktop-native.js'))) throw new Error('run npm run build first')
  x = await startXvfb(['800x600x24', '1024x768x24'])
  const first = await paint(`${x.display}.0`, [{ x: 0, y: 0, width: 800, height: 600, color: 'ff0000' }])
  const second = await paint(`${x.display}.1`, [{ x: 0, y: 0, width: 1024, height: 768, color: '00c800' }])
  stopPaint = () => { first(); second() }
  process.env['DISPLAY'] = x.display
  delete process.env['WAYLAND_DISPLAY']
  app = createApp({ dataDir: await tempDir('formrec-x11-studio-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const env = { ...process.env }
  delete env['DISPLAY']
  browser = await chromium.launch({ env, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
  stopPaint?.()
  x?.stop()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)

describe.skipIf(Boolean(reason))('the native display feed in the studio', () => {
  it('has its choice in the first frame, moves nothing at 4x CPU throttling, and records the second monitor', async () => {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      const errors: Error[] = []
      page.on('pageerror', (e) => errors.push(e))
      const cdp = await context.newCDPSession(page)
      await page.addInitScript(() => {
        const w = window as any
        w.__cls = 0
        w.__picker = 0
        new PerformanceObserver((list) => { for (const e of list.getEntries() as any[]) if (!e.hadRecentInput) w.__cls += e.value }).observe({ type: 'layout-shift', buffered: true })
        navigator.mediaDevices.getDisplayMedia = () => { w.__picker += 1; return Promise.reject(new Error('the screen picker must not open')) }
      })
      await page.addInitScript(() => { localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 })) })
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      await page.locator('[data-inspector-tab="display"]').click()
      const section = page.locator('[data-desktop-native]')
      // In the first frame, before the server has answered.
      expect(await section.count()).toBe(1)
      const box = await section.boundingBox()
      await expect.poll(() => section.getAttribute('data-desktop-native'), { timeout: 15_000 }).toBe('off')
      expect(await section.boundingBox()).toEqual(box)
      const options = await page.locator('[data-desktop-native-monitor] option').allTextContents()
      expect(options).toHaveLength(3)
      expect(options[2]).toContain('1024 x 768')

      await page.locator('[data-desktop-native-switch]').evaluate((el: HTMLInputElement) => el.click())
      await expect.poll(() => section.getAttribute('data-desktop-native')).toBe('on')
      await page.locator('[data-desktop-native-monitor]').selectOption('1:0,0,1024x768')
      await expect.poll(async () => (await api('/api/desktop/native-feed')).monitor, { timeout: 20_000 }).toBe('1:0,0,1024x768')
      expect(await section.boundingBox()).toEqual(box)
      await page.waitForTimeout(800)
      expect(await page.evaluate(() => (window as any).__cls as number)).toBe(0)

      // A take: screen and microphone, the screen from the server.
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
      await page.locator('[data-mode="screen-only"]').click()
      await act(page, 'ready').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      expect(await page.locator('[data-stage-native]').count()).toBe(1)
      await act(page, 'record').click()
      await expect.poll(async () => (await api('/api/desktop/native-feed')).active, { timeout: 15_000 }).not.toBeNull()
      const id = (await api('/api/studio/state')).sessionId as string
      await page.waitForTimeout(2500)
      // Live Rewind: pauses the native track, shows the take so far, trims one second and resumes.
      await act(page, 'rewind').click()
      await expect.poll(() => page.locator('[data-studio-rewind-video]').evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBe(1024)
      const live = (await api(`/api/sessions/${id}`)).session
      expect(live.state).toBe('paused')
      expect(live.tracks.map((t: any) => t.id).sort()).toEqual(['host-mic', 'host-screen'])
      await page.locator('[data-studio-rewind-range]').evaluate((el: HTMLInputElement) => { el.value = '1'; el.dispatchEvent(new Event('input')) })
      await page.locator('[data-studio-rewind="trim"]').click()
      await expect.poll(async () => (await api(`/api/studio/takes/${id}`)).trims?.length, { timeout: 15_000 }).toBe(1)
      await expect.poll(async () => (await api(`/api/sessions/${id}`)).session.state, { timeout: 15_000 }).toBe('recording')
      await page.waitForTimeout(2000)
      await act(page, 'pause').click()
      await page.waitForTimeout(800)
      await act(page, 'pause').click()
      await page.waitForTimeout(1200)
      await act(page, 'stop').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 30_000 }).toMatch(/^(Stopped|\d+ of your tracks)/)
      expect(await page.locator('[data-studio-status]').textContent()).toMatch(/^Stopped/)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const recording = await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)

      expect(await page.evaluate(() => (window as any).__picker as number)).toBe(0)
      expect(recording.tracks.map((t: any) => t.kind).sort()).toEqual(['mic', 'screen'])
      const screen = recording.tracks.find((t: any) => t.kind === 'screen')
      expect(screen).toMatchObject({ id: 'host-screen', host: true, complete: true })
      expect(recording.video).toBe(screen.file)
      expect(recording.pauses.length).toBeGreaterThanOrEqual(2)
      const file = app.features.library.folder(recording.id)
      const track = path.join(file, screen.file)
      expect(await pictureSize(track)).toEqual({ width: 1024, height: 768 })
      await expectPixel(track, 1, 700, 500, '00c800')
      expect(await decodeErrors(track)).toBe('')

      // The saved recording plays in the player.
      await page.locator('[data-player-stage] video').first().waitFor({ timeout: 20_000 })
      const played = await page.locator('[data-player-stage] video').first().evaluate(async (v: HTMLVideoElement) => {
        v.muted = true
        await new Promise((r) => (v.readyState >= 2 ? r(null) : v.addEventListener('loadeddata', () => r(null), { once: true })))
        await v.play()
        await new Promise((r) => setTimeout(r, 1500))
        return { width: v.videoWidth, height: v.videoHeight, at: v.currentTime }
      })
      expect(played).toMatchObject({ width: 1024, height: 768 })
      expect(played.at).toBeGreaterThan(0.5)
      expect(errors.map((e) => e.message)).toEqual([])
    } finally {
      await context.close()
    }
  }, 180_000)

  it('says the system picker applies when the feed is not offered, in the same reserved space', async () => {
    delete process.env['DISPLAY']
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      const section = page.locator('[data-desktop-native]')
      await expect.poll(() => section.getAttribute('data-desktop-native'), { timeout: 15_000 }).toBe('unavailable')
      expect(await page.locator('[data-desktop-native-hint]').textContent()).toMatch(/X display.*system picker/)
      expect(await page.locator('[data-desktop-native-switch]').isDisabled()).toBe(true)
    } finally {
      process.env['DISPLAY'] = x.display
      await context.close()
    }
  }, 60_000)
})

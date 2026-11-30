/**
 * Takes recorded as MP4, in real browsers. Chromium's MediaRecorder writes MP4 too (video/mp4, audio/mp4); with WebM
 * made unsupported the studio falls back to it exactly as it does in WebKit, and the take it records through the UI is
 * fragmented MP4 from a real encoder. The player then plays it. A take made with FFmpeg plays the same. Playwright's
 * WebKit is tried last: its build has no MediaRecorder, which the test reports and skips on. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, webkit, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { postMp4Take } from './mp4-fixture.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'p'.repeat(40)
let app: App
let browser: Browser
let base: string
let work: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'studio-logic.js'))) throw new Error('run npm run build first')
  work = await tempDir('formrec-mp4-browser-')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

/** Opens the recording's player and plays its main picture; resolves with how far it got and what it reported. */
async function playIt(page: Page, id: string): Promise<{ played: number; duration: number; error: string | null; src: string }> {
  await page.goto(`${base}/?token=${TOKEN}#/f/${id}`)
  await page.locator('[data-view="player"]').waitFor()
  const video = page.locator('[data-player-stage] video').first()
  await video.waitFor({ state: 'attached' })
  await page.waitForFunction(() => (document.querySelector('[data-player-stage] video') as HTMLVideoElement | null)?.readyState! >= 2, undefined, { timeout: 30_000 })
  await video.evaluate((v: HTMLVideoElement) => { v.muted = true; return v.play() })
  await page.waitForFunction(() => (document.querySelector('[data-player-stage] video') as HTMLVideoElement).currentTime > 1.5, undefined, { timeout: 30_000 })
  return video.evaluate((v: HTMLVideoElement) => ({ played: v.currentTime, duration: v.duration, error: v.error ? `${v.error.code} ${v.error.message}` : null, src: v.currentSrc }))
}

describe('MP4 takes in a browser', () => {
  it('records a take in the studio as MP4 when WebM is not supported, and the player plays it', async () => {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 } })
    try {
      const page = await context.newPage()
      const errors: Error[] = []
      page.on('pageerror', (e) => errors.push(e))
      await page.addInitScript(() => {
        localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 }))
        const real = MediaRecorder.isTypeSupported.bind(MediaRecorder)
        MediaRecorder.isTypeSupported = (m: string) => !/webm/i.test(m) && real(m)
      })
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      await page.locator('[data-mode="camera"]').click()
      await page.locator('[data-studio-action="ready"]').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      await page.locator('[data-studio-action="record"]').click()
      await expect.poll(() => page.locator('[data-view="studio"]').getAttribute('data-state'), { timeout: 10_000 }).toBe('recording')
      await page.waitForTimeout(5000)
      await page.locator('[data-studio-action="stop"]').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
      await page.locator('[data-studio-action="save"]').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const id = decodeURIComponent(page.url().split('#/f/')[1]!)
      const rec = (await api(`/api/recordings/${id}`)).json
      expect(rec.tracks.length).toBeGreaterThanOrEqual(2)
      for (const t of rec.tracks) expect(t.file, t.id).toMatch(/^track-[a-z0-9-]+\.mp4$/)
      expect(rec.video).toMatch(/\.mp4$/)
      expect((await readdir(app.features.library.folder(id))).filter((f) => f.startsWith('track-') && f.endsWith('.webm'))).toEqual([])
      expect(rec.tracks.every((t: { bytes: number }) => t.bytes > 1000)).toBe(true)
      const played = await playIt(page, id)
      expect(played).toMatchObject({ error: null })
      expect(played.played).toBeGreaterThan(1.5)
      expect(played.duration).toBeGreaterThan(3)
      expect(played.src).toContain('.mp4')
      expect(errors.map((e) => e.message)).toEqual([])
    } finally {
      await context.close()
    }
  }, 120_000)

  it('plays a take whose tracks were made with FFmpeg (H.264 and AAC) and seeks in it', async () => {
    const call = (p: string, method?: string, body?: unknown) => api(p, method, body)
    const id = await postMp4Take(call, base, TOKEN, work, 'FFmpeg MP4 take')
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      const page = await context.newPage()
      const played = await playIt(page, id)
      expect(played).toMatchObject({ error: null })
      expect(played.duration).toBeGreaterThan(5.5)
      expect(played.src).toContain('track-host-screen.mp4')
      const seeked = await page.locator('[data-player-stage] video').first().evaluate(async (v: HTMLVideoElement) => {
        v.currentTime = 4.5
        await new Promise((r) => v.addEventListener('seeked', r, { once: true }))
        return v.currentTime
      })
      expect(seeked).toBeGreaterThan(4.3)
    } finally {
      await context.close()
    }
  }, 120_000)

  it("Playwright's WebKit: a studio take with fake devices, when that build can record", async (ctx) => {
    if (!existsSync(webkit.executablePath())) {
      console.log("Playwright's WebKit is not installed (npx playwright install webkit); skipped")
      ctx.skip()
      return
    }
    const wk = await webkit.launch()
    try {
      const context = await wk.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      const kinds = await page.evaluate(() => ({ recorder: typeof MediaRecorder, mp4: typeof MediaRecorder === 'undefined' ? false : MediaRecorder.isTypeSupported('video/mp4') }))
      if (kinds.recorder === 'undefined') {
        console.log('WebKit (Playwright build 2388): MediaRecorder is not defined, so the studio cannot record there; skipped')
        ctx.skip()
        return
      }
      expect(kinds.mp4).toBe(true)
      await page.addInitScript(() => localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 })))
      await page.reload()
      await page.locator('[data-view="studio"]').waitFor()
      await page.locator('[data-mode="camera"]').click()
      await page.locator('[data-studio-action="ready"]').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      await page.locator('[data-studio-action="record"]').click()
      await page.waitForTimeout(5000)
      await page.locator('[data-studio-action="stop"]').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
      await page.locator('[data-studio-action="save"]').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = (await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)).json
      for (const t of rec.tracks) expect(t.file).toMatch(/\.(mp4|webm)$/)
    } finally {
      await wk.close()
    }
  }, 120_000)
})

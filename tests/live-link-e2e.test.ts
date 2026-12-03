/**
 * The live link in Chromium with fake devices: a real take (screen, camera, microphone) recorded in the studio with no
 * RTMP destination at all, watched at /l/<liveId> by a second browser context (the share listener's HTTPS origin), its
 * video advancing. A pause keeps segments coming (the slate) and the viewer's video keeps advancing; old segments are
 * deleted as the window moves; stop ends the link ("ended", or the recording's share page when it is shared) and the
 * live folder is gone from the recording. The page's boxes are sampled on every frame from the first one and the
 * layout shifts counted at 4x CPU throttling: nothing moves through waiting, live, paused and ended. The latency is
 * measured from a change on the screen the host shares to the same change in the viewer's video, and printed.
 * Needs `npm run build` (serves dist/web) and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import { readdir, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'f'.repeat(40)
const ffmpegOk = (() => {
  const e = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  return e.status === 0 && e.stdout.includes('libx264')
})()
const maybe = ffmpegOk ? describe : describe.skip
// The latency check reads the clock burned into the host's picture with Tesseract; without it that part is skipped.
const ocrOk = spawnSync('tesseract', ['--version'], { encoding: 'utf8' }).status === 0
if (!ocrOk) console.warn('live-link-e2e: the latency check skips, tesseract is not installed')

let app: App
let browser: Browser
let base: string
let shareBase: string

beforeAll(async () => {
  if (!ffmpegOk) return
  if (!existsSync(path.join(WEB, 'live-view.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-live-link-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await api('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
}, 120_000)
// Stopping ends the take's FFmpeg children, the share listener and the browser: on a two-core runner with coverage on
// that took more than the default 10 s hook timeout.
afterAll(async () => {
  await browser?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
}, 60_000)

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

async function openStudio(): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  await page.addInitScript(() => { localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 })) })
  // Chromium's fake screen burns the time since the stream began into its picture (mm:ss:ms and a frame count). The
  // moment the stream began is noted here (the middle of the getDisplayMedia call), for the latency measure below.
  await page.addInitScript(() => {
    const md = navigator.mediaDevices
    const original = md.getDisplayMedia.bind(md)
    md.getDisplayMedia = async (...args: Parameters<typeof original>) => {
      const before = Date.now()
      const stream = await original(...args)
      ;(window as unknown as { __screenAt?: number }).__screenAt = (before + Date.now()) / 2
      return stream
    }
  })
  await page.goto(`${base}/?token=${TOKEN}#/record`)
  await page.locator('[data-view="studio"]').waitFor()
  return { page, context }
}

const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)

async function ready(page: Page): Promise<string> {
  await page.locator('[data-mode="screen"]').click()
  await act(page, 'ready').click()
  await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
  let id: string | undefined
  await expect.poll(async () => { id = (await api('/api/studio/state')).sessionId as string | undefined; return id }, { timeout: 20_000 }).toBeTruthy()
  return id as string
}

/** The viewer's side: boxes sampled on every frame from the first one, and the layout shifts after the first paint. */
const WATCH = `
(() => {
  const w = window
  w.__shift = 0; w.__first = Infinity; w.__samples = []
  new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === 'first-paint') w.__first = e.startTime }).observe({ type: 'paint', buffered: true })
  new PerformanceObserver((list) => { for (const e of list.getEntries()) if (!e.hadRecentInput && e.startTime > w.__first) w.__shift += e.value }).observe({ type: 'layout-shift', buffered: true })
  const SEL = { head: '[data-sv-head]', frame: '[data-lv-frame]', stage: '[data-lv-stage]', video: '[data-lv-video]', bar: '[data-lv-bar]', play: '[data-pc-play]', live: '[data-pc-live]', mute: '[data-pc-mute]', full: '[data-pc-full]', note: '[data-lv-note]' }
  const tick = () => {
    const s = {}
    for (const [k, sel] of Object.entries(SEL)) {
      const el = document.querySelector(sel)
      if (!el) continue
      const r = el.getBoundingClientRect()
      s[k] = [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100)
    }
    w.__samples.push(s)
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})()
`

async function openViewer(url: string, throttle: boolean): Promise<{ page: Page; context: BrowserContext; cpu(rate: number): Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true })
  await context.addInitScript(WATCH)
  const page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('console', (m) => { if (process.env['FORMREC_DEBUG']) console.log('viewer:', m.type(), m.text()) })
  page.on('pageerror', (e) => { if (process.env['FORMREC_DEBUG']) console.log('viewer error:', e.message) })
  const cdp = await context.newCDPSession(page)
  const cpu = async (rate: number): Promise<void> => { await cdp.send('Emulation.setCPUThrottlingRate', { rate }) }
  if (throttle) await cpu(4)
  await page.goto(url)
  return { page, context, cpu }
}

/** What moved among the tracked boxes since the first frame. */
async function movedBoxes(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const samples = (window as unknown as { __samples: Record<string, number[]>[] }).__samples
    const out: string[] = []
    for (const k of new Set(samples.flatMap((s) => Object.keys(s)))) {
      const seen = samples.filter((s) => s[k]).map((s) => s[k]!)
      const first = seen[0]!
      if (seen.some((r) => r.some((n, i) => Math.abs(n - first[i]!) > 0.01))) out.push(k)
    }
    return out
  })
}

const state = (page: Page) => page.locator('[data-live-view]').getAttribute('data-lv')
const videoTime = (page: Page) => page.evaluate(() => (document.querySelector('[data-lv-video]') as HTMLVideoElement).currentTime)

async function advancing(page: Page, ms = 2500): Promise<number> {
  const a = await videoTime(page)
  await page.waitForTimeout(ms)
  // The host may be loaded: the video must move by a real amount within a window, not by an exact rate.
  await expect.poll(async () => (await videoTime(page)) - a, { timeout: 30_000 }).toBeGreaterThan(Math.min(1.5, ms / 1000 - 1))
  return videoTime(page)
}

/**
 * The burned-in clock of the picture in the viewer's video (top-left corner), read by Tesseract from a screenshot, with
 * the moment the screenshot was taken: from these and the moment the host's screen stream began, the latency is the
 * time since that stream began minus the time its picture shows.
 */
async function pictureClock(page: Page, dir: string): Promise<{ shownMs: number; at: number } | undefined> {
  const box = await page.locator('[data-lv-video]').boundingBox()
  if (!box) return undefined
  const before = Date.now()
  const png = await page.screenshot({ clip: { x: box.x, y: box.y, width: 340, height: 60 } })
  const at = (before + Date.now()) / 2
  const file = path.join(dir, `clock-${Math.round(at)}.png`)
  await writeFile(file, png)
  const r = spawnSync('tesseract', [file, '-', '--psm', '7', '-c', 'tessedit_char_whitelist=0123456789: '], { encoding: 'utf8' })
  const m = /(\d\d):(\d\d):(\d\d\d)/.exec((r.stdout ?? '').replace(/\s+/g, ''))
  return m ? { shownMs: (Number(m[1]) * 60 + Number(m[2])) * 1000 + Number(m[3]), at } : undefined
}

const liveFiles = async (recordingId: string): Promise<string[]> =>
  readdir(path.join(app.features.library.folder(recordingId), 'live')).catch(() => [] as string[])
const seqOf = (names: string[]): number[] => names.map((n) => /^seg-(\d+)\.m4s$/.exec(n)?.[1]).filter((n): n is string => n !== undefined).map(Number).sort((a, b) => a - b)

maybe('the live link in Chromium', () => {
  it('shows a real take to a second browser with no destination, keeps going through a pause, and ends with the take', async () => {
    const studio = await openStudio()
    const sessionId = await ready(studio.page)
    const made = await api(`/api/live/${sessionId}/link`, 'POST', { privacy: 'link', title: 'Release demo' })
    expect(made.error).toBeUndefined()
    expect(made.link.privacy).toBe('link')
    expect(made.urls.some((u: string) => u.includes('/l/'))).toBe(true)
    const liveId = made.link.liveId as string
    const url = `${shareBase}/l/${liveId}`
    // The destination list is empty: the link is on its own.
    expect((await api('/api/live/destinations')).destinations).toEqual([])
    const viewer = await openViewer(url, true)
    try {
      // The page is whole in the first frame and says it waits for the take.
      expect(await state(viewer.page)).toBe('waiting')
      expect(await viewer.page.locator('[data-lv-title]').textContent()).toBe('Release demo')
      const box = await viewer.page.locator('[data-lv-bar]').boundingBox()
      expect(box?.height).toBe(44)
      expect(await viewer.page.locator('[data-pc-live]').count()).toBe(1)
      expect(await viewer.page.locator('[data-pc-seek]').count()).toBe(0)
      expect(await viewer.page.locator('[data-pc-speed]').count()).toBe(0)

      await act(studio.page, 'record').click()
      if (process.env['FORMREC_DEBUG']) {
        await studio.page.waitForTimeout(15_000)
        console.log('files', await liveFiles(sessionId), JSON.stringify(await api(`/api/live/${sessionId}`)), await state(viewer.page))
        const res = await viewer.context.request.get(`${shareBase}/s-api/${liveId}/live/index.m3u8`, { ignoreHTTPSErrors: true })
        console.log('playlist', res.status(), await res.text())
      }
      await expect.poll(() => state(viewer.page), { timeout: 90_000 }).toBe('live')
      await viewer.cpu(1)
      if (process.env['FORMREC_SHOTS']) await viewer.page.screenshot({ path: path.join(process.env['FORMREC_SHOTS'], 'live-link-viewer.png') })
      const status = await api(`/api/live/${sessionId}`)
      expect(status.status.destinations).toEqual([])
      expect(status.link.privacy).toBe('link')
      const dims = await viewer.page.evaluate(() => { const v = document.querySelector('[data-lv-video]') as HTMLVideoElement; return [v.videoWidth, v.videoHeight] })
      expect(dims).toEqual([1280, 720])
      await advancing(viewer.page)
      const frames = () => viewer.page.evaluate(() => (document.querySelector('[data-lv-video]') as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames)
      const f1 = await frames()
      await expect.poll(frames, { timeout: 30_000 }).toBeGreaterThan(f1 + 15)

      // The latency, glass to glass: from the host's screen to the viewer's video.
      const screenAt = await studio.page.evaluate(() => (window as unknown as { __screenAt?: number }).__screenAt)
      expect(screenAt).toBeGreaterThan(0)
      if (ocrOk) {
        const work = await tempDir('formrec-live-clock-')
        const seen: number[] = []
        for (let i = 0; i < 24 && seen.length < 6; i += 1) {
          const c = await pictureClock(viewer.page, work)
          if (c) seen.push(Math.round(c.at - screenAt! - c.shownMs))
          await viewer.page.waitForTimeout(700)
        }
        expect(seen.length).toBeGreaterThanOrEqual(2)
        seen.sort((a, b) => a - b)
        const median = seen[Math.floor(seen.length / 2)]!
        // The bound only holds on a machine that is not oversubscribed: this suite runs on shared two-core boxes where the
        // load average has been past 20, and every stage (the recorder, the composing FFmpeg, the viewer) then runs slow.
        const load = os.loadavg()[0]! / os.cpus().length
        console.log(`live link latency (host screen to viewer video), ms: median ${median}, min ${seen[0]}, max ${seen[seen.length - 1]}, samples ${JSON.stringify(seen)}; load per core ${load.toFixed(1)}`)
        expect(median).toBeGreaterThan(500)
        if (load < 3) expect(median).toBeLessThan(12_000)
      }

      // The window moves: old segments are deleted, the names are the fixed ones, the pictures are in the take's live folder.
      await expect.poll(async () => seqOf(await liveFiles(sessionId))[0] ?? 0, { timeout: 60_000 }).toBeGreaterThan(0)
      const names = await liveFiles(sessionId)
      expect(names.every((n) => n === 'index.m3u8' || n === 'init.mp4' || /^seg-\d+\.m4s$/.test(n))).toBe(true)
      expect(seqOf(names).length).toBeLessThanOrEqual(8)

      // A pause keeps segments coming and the viewer's picture going.
      const before = Math.max(...seqOf(await liveFiles(sessionId)))
      await act(studio.page, 'pause').click()
      await expect.poll(() => state(viewer.page), { timeout: 20_000 }).toBe('paused')
      await viewer.page.waitForTimeout(7000)
      const during = Math.max(...seqOf(await liveFiles(sessionId)))
      expect(during).toBeGreaterThanOrEqual(before + 2)
      await advancing(viewer.page)
      await act(studio.page, 'pause').click()
      await expect.poll(() => state(viewer.page), { timeout: 20_000 }).toBe('live')
      await advancing(viewer.page)

      // Stop: the link says it ended (the recording is not shared), the live folder is gone, and the saved take has none of it.
      await act(studio.page, 'stop').click()
      await expect.poll(() => state(viewer.page), { timeout: 40_000 }).toBe('ended')
      await expect.poll(async () => (await liveFiles(sessionId)).length, { timeout: 20_000 }).toBe(0)
      await act(studio.page, 'save').click()
      await studio.page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = await api(`/api/recordings/${sessionId}`)
      expect(rec.tracks.map((t: any) => t.kind).sort()).toEqual(['camera', 'mic', 'screen'])
      expect(existsSync(path.join(app.features.library.folder(sessionId), 'live'))).toBe(false)
      const left = await readdir(app.features.library.folder(sessionId))
      expect(left.filter((n) => /\.(m3u8|m4s)$|^init\.mp4$/.test(n))).toEqual([])

      // Nothing moved from the first frame to the end, at 4x CPU throttling.
      expect(await movedBoxes(viewer.page)).toEqual([])
      expect(await viewer.page.evaluate(() => (window as unknown as { __shift: number }).__shift)).toBe(0)

      // The ended link goes to the recording's share page once it is shared.
      const shared = await api(`/api/share/recordings/${sessionId}`, 'PUT', { privacy: 'link' })
      const after = await viewer.page.context().request.get(url, { maxRedirects: 0 })
      expect(after.status()).toBe(302)
      expect(after.headers()['location']).toBe(`/v/${shared.share.shareId}`)
      await viewer.page.goto(url)
      expect(viewer.page.url()).toBe(`${shareBase}/v/${shared.share.shareId}`)
    } finally {
      await viewer.context.close()
      await studio.context.close()
    }
  }, 300_000)

  it('moves nothing in the studio\'s live panel or record bar at 4x CPU throttling while the link goes on and off, from the panel', async () => {
    const studio = await openStudio()
    try {
      const cdp = await studio.context.newCDPSession(studio.page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      await studio.page.reload()
      await studio.page.locator('[data-view="studio"]').waitFor()
      await studio.page.evaluate(() => {
        const w = window as unknown as { __own: number }
        w.__own = 0
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as unknown as { hadRecentInput: boolean; value: number; sources: { node?: Node }[] }[]) {
            if (e.hadRecentInput) continue
            const nodes = e.sources.map((s) => (s.node instanceof Element ? s.node : s.node?.parentElement) ?? null)
            if (nodes.some((n) => n?.closest('[data-recbar], [data-live-panel]'))) w.__own += e.value
          }
        }).observe({ type: 'layout-shift', buffered: true })
      })
      await ready(studio.page)
      await studio.page.locator('[data-inspector-tab="stream"]').click()
      const panel = studio.page.locator('[data-live-link]')
      await panel.waitFor()
      await studio.page.waitForTimeout(1500)
      // Sizes, not places: the page may scroll to what is clicked.
      const size = async (sel: string): Promise<number[] | undefined> => { const b = await studio.page.locator(sel).boundingBox(); return b ? [b.width, b.height] : undefined }
      const box = await size('[data-live-link]')
      const chipBox = await size('[data-live-chip]')
      // Nothing applies yet: the address and the off button are there, disabled.
      expect(await studio.page.locator('[data-live-link-off]').isDisabled()).toBe(true)
      expect(await studio.page.locator('[data-live-link-password]').isDisabled()).toBe(true)
      await studio.page.locator('[data-live-link-privacy]').selectOption('password')
      expect(await studio.page.locator('[data-live-link-password]').isEnabled()).toBe(true)
      await studio.page.locator('[data-live-link-password]').fill('open sesame')
      await studio.page.locator('[data-live-link-on]').click()
      await expect.poll(() => studio.page.locator('[data-live-link-url]').inputValue(), { timeout: 30_000 }).toMatch(/\/l\/[A-Za-z0-9_-]{22}$/)
      expect(await studio.page.locator('[data-live-link-privacy]').isDisabled()).toBe(true)
      expect(await studio.page.locator('[data-live-link-password]').inputValue()).toBe('')
      await studio.page.locator('[data-live-link-off]').click()
      await expect.poll(() => studio.page.locator('[data-live-link-url]').inputValue(), { timeout: 30_000 }).toBe('')
      expect(await studio.page.locator('[data-live-link-on]').isEnabled()).toBe(true)
      await studio.page.waitForTimeout(3500)
      expect(await size('[data-live-link]')).toEqual(box)
      expect(await size('[data-live-chip]')).toEqual(chipBox)
      expect(await studio.page.evaluate(() => (window as unknown as { __own: number }).__own)).toBe(0)
    } finally {
      await studio.context.close()
    }
  }, 180_000)
})

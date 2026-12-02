/**
 * Live streaming from the studio in Chromium with fake devices: a real take (screen, camera, microphone) streams to an
 * RTMP server (FFmpeg listening on 127.0.0.1) and the stream arrives with video and audio of the expected size; the
 * destinations panel never shows a key again; the record bar's indicator moves nothing at 4x CPU throttling, while a
 * destination refuses and the take goes on to be saved whole. Needs `npm run build` (serves dist/web) and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'e'.repeat(40)
const KEY = 'sk-e2e-9f8e7d6c5b4a'
const ffmpegOk = (() => {
  const e = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const p = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' })
  return e.status === 0 && e.stdout.includes('libx264') && /\brtmp\b/.test(p.stdout)
})()
const maybe = ffmpegOk ? describe : describe.skip

let app: App
let browser: Browser
let base: string
let work: string

beforeAll(async () => {
  if (!ffmpegOk) return
  if (!existsSync(path.join(WEB, 'features', 'live.js'))) throw new Error('run npm run build first')
  work = await tempDir('formrec-live-e2e-')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

function rtmpServer(port: number): { out: string; done: Promise<number>; kill(): void } {
  const out = path.join(work, `e2e-${port}.flv`)
  const proc = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${KEY}`, '-c', 'copy', out], { stdio: 'ignore' })
  return { out, done: new Promise((r) => proc.on('close', (c) => r(c ?? -1))), kill: () => proc.kill('SIGKILL') }
}

function probe(file: string): { video?: { codec: string; width: number; height: number }; audio?: string; seconds: number } {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' })
  const j = JSON.parse(r.stdout || '{}') as { streams?: { codec_type: string; codec_name: string; width: number; height: number }[]; format?: { duration?: string } }
  const v = j.streams?.find((s) => s.codec_type === 'video')
  return { ...(v ? { video: { codec: v.codec_name, width: v.width, height: v.height } } : {}), audio: j.streams?.find((s) => s.codec_type === 'audio')?.codec_name, seconds: Number(j.format?.duration ?? 0) }
}

async function openStudio(): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  await page.addInitScript(() => { localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 })) })
  await page.goto(`${base}/?token=${TOKEN}#/record`)
  await page.locator('[data-view="studio"]').waitFor()
  return page
}

const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)
const chip = (page: Page) => page.locator('[data-live-chip]')

async function ready(page: Page): Promise<void> {
  await page.locator('[data-mode="screen"]').click()
  await act(page, 'ready').click()
  await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
}

async function clearDestinations(): Promise<void> {
  for (const d of (await api('/api/live/destinations')).destinations) await api(`/api/live/destinations/${d.id}`, 'DELETE')
}

maybe('live streaming from the studio', () => {
  it('streams a real take to an RTMP server, shows it in the record bar, and saves the take whole', async () => {
    await clearDestinations()
    const port = await freePort()
    const server = rtmpServer(port)
    const page = await openStudio()
    try {
      // The key is typed in the panel once; after saving it is nowhere in the page.
      await page.locator('[data-inspector-tab="stream"]').click()
      await page.locator('[data-live-name]').fill('Local server')
      await page.locator('[data-live-url]').fill(`rtmp://127.0.0.1:${port}/live`)
      await page.locator('[data-live-key]').fill(KEY)
      await page.locator('[data-live-add]').click()
      await page.locator('[data-live-item]').waitFor()
      expect(await page.locator('[data-live-key]').inputValue()).toBe('')
      expect(await page.content()).not.toContain(KEY)
      expect(JSON.stringify(await api('/api/live/destinations'))).not.toContain(KEY)
      await expect.poll(() => chip(page).getAttribute('data-live-quiet')).toBe('false')

      await ready(page)
      await act(page, 'record').click()
      await expect.poll(() => chip(page).getAttribute('data-live-state'), { timeout: 60_000 }).toBe('live')
      await expect.poll(() => chip(page).textContent(), { timeout: 20_000 }).toMatch(/^Live \d+:\d\d$/)
      await page.waitForTimeout(4000)
      expect(await page.content()).not.toContain(KEY)
      await act(page, 'stop').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 30_000 }).toMatch(/^Stopped/)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)
      expect(rec.tracks.map((t: any) => [t.kind, t.complete]).sort()).toEqual([['camera', true], ['mic', true], ['screen', true]])
      await Promise.race([server.done, new Promise((r) => setTimeout(r, 25_000))])
      server.kill()
      const got = probe(server.out)
      expect(got.video).toEqual({ codec: 'h264', width: 1280, height: 720 })
      expect(got.audio).toBe('aac')
      expect(got.seconds).toBeGreaterThan(4)
    } finally {
      server.kill()
      await clearDestinations()
      await page.context().close()
    }
  }, 180_000)

  it('moves nothing in the record bar or the panel at 4x CPU throttling while a destination refuses, and the take is saved whole', async () => {
    await clearDestinations()
    const dead = await freePort()
    await api('/api/live/destinations', 'PUT', { name: 'Refuses', url: `rtmp://127.0.0.1:${dead}/live`, key: KEY, enabled: true })
    const page = await openStudio()
    try {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      await page.reload()
      await page.locator('[data-view="studio"]').waitFor()
      await page.evaluate(() => {
        const w = window as any
        w.__own = 0
        w.__all = 0
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as any[]) {
            if (e.hadRecentInput) continue
            w.__all += e.value
            const nodes = e.sources.map((s: any) => (s.node instanceof Element ? s.node : s.node?.parentElement) ?? null)
            if (nodes.some((n: Element | null) => n?.closest('[data-recbar], [data-live-panel]'))) w.__own += e.value
          }
        }).observe({ type: 'layout-shift', buffered: true })
      })
      // The indicator is in the first frame, with its width and height already.
      const box = await chip(page).boundingBox()
      expect(box?.width).toBeGreaterThan(100)
      expect(box?.height).toBe(18)
      await page.waitForTimeout(1500)
      await ready(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
      await act(page, 'record').click()
      await expect.poll(() => chip(page).getAttribute('data-live-state'), { timeout: 60_000 }).toBe('reconnecting')
      expect(await chip(page).textContent()).toBe('Live: reconnecting')
      expect(await chip(page).boundingBox()).toEqual(box)
      await page.waitForTimeout(2500)
      expect(await page.content()).not.toContain(KEY)
      await act(page, 'stop').click()
      await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 30_000 }).toMatch(/^Stopped/)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const rec = await api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)
      expect(rec.tracks.map((t: any) => [t.kind, t.complete]).sort()).toEqual([['camera', true], ['mic', true], ['screen', true]])
      for (const t of rec.tracks) expect(t.bytes).toBeGreaterThan(1000)
      expect(await page.evaluate(() => (window as any).__own as number)).toBe(0)
    } finally {
      await clearDestinations()
      await page.context().close()
    }
  }, 180_000)
})

/**
 * The playback Noise filter (R2-15), in Chromium on a recording whose sound is a voice over white noise.
 * Player: the toggle turns the filter on and off while the video plays (no pause, seek or stall), the sound it makes is
 * quieter in the noise and the same level when off, the choice is stored per recording, and nothing moves (layout shift
 * 0 at 4x CPU throttling). Share page (effects meets share): the page applies the recording's setting, falls back to the
 * workspace default (effects' own settings), and a recording that chose "off" beats a default of "on".
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { noisyWebm } from './effects-noise-media.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'p'.repeat(40)
const ID = 'noisy-play-2026-11-10-abc123'
let app: App
let browser: Browser
let base: string
let shareBase: string

const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

async function context(): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  return ctx
}

async function throttled(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage()
  const errors: Error[] = []
  page.on('pageerror', (e) => errors.push(e))
  ;(page as unknown as { errors: Error[] }).errors = errors
  page.setDefaultTimeout(60_000)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

const shift = async (page: Page): Promise<number> => {
  await page.waitForTimeout(1000)
  return page.evaluate(() => (window as unknown as { __cls: number }).__cls)
}

/** Mean of the live input and output levels over a stretch of playback. */
async function levelsOver(page: Page, selector: string, ms: number): Promise<{ input: number; output: number }> {
  return page.evaluate(async ({ selector, ms }) => {
    const el = document.querySelector(selector) as unknown as { noiseLevels(): { input: number; output: number } }
    let input = 0
    let output = 0
    let n = 0
    for (let t = 0; t < ms; t += 100) {
      await new Promise((r) => setTimeout(r, 100))
      const l = el.noiseLevels()
      input += l.input
      output += l.output
      n += 1
    }
    return { input: input / n, output: output / n }
  }, { selector, ms })
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'effects-noise-player.js'))) throw new Error('run npm run build first')
  const dir = await tempDir('formrec-noise-play-')
  app = createApp({ dataDir: dir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const lib = app.features.library
  const folder = await lib.prepare(ID)
  await copyFile(await noisyWebm(dir, 'source', 8, 0.085), path.join(folder, 'video.webm'))
  await lib.save({
    formrec: 1, id: ID, title: 'Noisy voice', summary: '', source: 'agent', createdAt: new Date().toISOString(), video: 'video.webm', durationMs: 8000,
    chapters: [{ stepId: 'x', title: 'X', say: 'A noisy voice', startMs: 0, endMs: 8000, code: [] }],
  })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

describe('the player toggles the Noise filter while it plays', () => {
  it('turns it on and off without interrupting playback, filters the sound, stores the choice and moves nothing', async () => {
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${base}/?token=${TOKEN}#/f/${ID}`)
    const button = page.locator('[data-effects-noise-filter]')
    await button.waitFor()
    await page.waitForFunction(() => !(document.querySelector('[data-effects-noise-filter]') as HTMLButtonElement).disabled)
    expect(await button.getAttribute('aria-pressed')).toBe('false')
    expect((await owner(`/api/effects/${ID}/noise-filter`)).enabled).toBe(false)

    await page.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement & { __events: string[] }
      v.__events = []
      for (const name of ['pause', 'waiting', 'seeking', 'emptied', 'stalled', 'ended']) v.addEventListener(name, () => v.__events.push(name))
      return v.play()
    })
    await page.waitForFunction(() => (document.querySelector('video') as HTMLVideoElement).currentTime > 0.5)

    await button.click()
    await page.waitForFunction(() => (document.querySelector('[data-effects-noise-filter]') as HTMLElement).dataset['state'] === 'on')
    expect(await button.getAttribute('aria-pressed')).toBe('true')
    const t1 = await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).currentTime)
    const filtered = await levelsOver(page, '[data-effects-noise-filter]', 2500)
    await button.click()
    expect(await button.getAttribute('aria-pressed')).toBe('false')
    await page.waitForTimeout(600)
    const plain = await levelsOver(page, '[data-effects-noise-filter]', 2000)
    const after = await page.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement & { __events: string[] }
      return { t: v.currentTime, paused: v.paused, events: v.__events }
    })
    console.log(`playback levels, filter on: in ${filtered.input.toFixed(4)} out ${filtered.output.toFixed(4)}; off: in ${plain.input.toFixed(4)} out ${plain.output.toFixed(4)}`)
    // Playback ran on through both switches, without a pause, a stall or a seek.
    expect(after.paused).toBe(false)
    expect(after.t).toBeGreaterThan(t1 + 3)
    expect(after.events).toEqual([])
    // On, the sound that comes out is quieter (the noise is gone between the voiced bursts); off, it is the sound that went in.
    expect(filtered.output).toBeLessThan(filtered.input * 0.85)
    expect(plain.output).toBeGreaterThan(plain.input * 0.9)
    expect(plain.output).toBeLessThan(plain.input * 1.1)

    // The choice is stored with the recording, and the next visit starts with it.
    await button.click()
    await page.waitForFunction(() => (document.querySelector('[data-effects-noise-filter]') as HTMLElement).dataset['state'] === 'on')
    expect((await owner(`/api/effects/${ID}/noise-filter`)).setting).toBe(true)
    await page.reload()
    await page.waitForFunction(() => (document.querySelector('[data-effects-noise-filter]') as HTMLElement | null)?.getAttribute('aria-pressed') === 'true')
    expect(await shift(page)).toBe(0)
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await ctx.close()
    await owner(`/api/effects/${ID}/noise-filter`, 'PUT', { enabled: null })
  }, 180_000)

  it('keeps the original files: the recording on disk and what the player downloads are not filtered', async () => {
    const before = await fetch(`${base}/api/recordings/${ID}/video.webm?token=${TOKEN}`)
    const bytes = Buffer.from(await before.arrayBuffer())
    await owner(`/api/effects/${ID}/noise-filter`, 'PUT', { enabled: true })
    const after = Buffer.from(await (await fetch(`${base}/api/recordings/${ID}/video.webm?token=${TOKEN}`)).arrayBuffer())
    expect(after.equals(bytes)).toBe(true)
    await owner(`/api/effects/${ID}/noise-filter`, 'PUT', { enabled: null })
  })
})

describe('a share page applies the recording\'s Noise filter (effects meets share)', () => {
  let shareId = ''

  const open = async (): Promise<{ page: Page; ctx: BrowserContext; boot: { noiseFilter?: boolean } }> => {
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${shareBase}/v/${shareId}`)
    await page.locator('[data-sv-video]').waitFor()
    const boot = JSON.parse((await page.locator('[data-sv-boot]').textContent()) ?? '{}') as { noiseFilter?: boolean }
    return { page, ctx, boot }
  }

  it('plays as recorded when the filter is off', async () => {
    shareId = (await owner(`/api/share/recordings/${ID}`, 'PUT', { privacy: 'link' })).share.shareId as string
    expect((await owner(`/api/effects/-/noise`)).settings.playerNoiseFilterDefault).toBe(false)
    const { page, ctx, boot } = await open()
    expect(boot.noiseFilter).toBe(false)
    await page.waitForTimeout(500)
    expect(await page.locator('[data-share-view]').getAttribute('data-sv-noise')).toBeNull()
    await ctx.close()
  }, 120_000)

  it('plays through the filter when the recording says so, with the layout still', async () => {
    await owner(`/api/effects/${ID}/noise-filter`, 'PUT', { enabled: true })
    const { page, ctx, boot } = await open()
    expect(boot.noiseFilter).toBe(true)
    await page.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).play())
    await page.waitForFunction(() => (document.querySelector('[data-share-view]') as HTMLElement).dataset['svNoise'] === 'on')
    const levels = await levelsOver(page, '[data-share-view]', 2500)
    console.log(`share page levels with the filter: in ${levels.input.toFixed(4)} out ${levels.output.toFixed(4)}`)
    expect(levels.output).toBeLessThan(levels.input * 0.85)
    expect(await page.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).paused)).toBe(false)
    expect(await shift(page)).toBe(0)
    expect((page as unknown as { errors: Error[] }).errors).toEqual([])
    await ctx.close()
  }, 120_000)

  it('follows the workspace default when the recording has not chosen, and the recording\'s own off beats it', async () => {
    // The workspace owns both values: the default is set first, then the recording takes it as it is now (null).
    await owner(`/api/effects/-/noise`, 'PUT', { playerNoiseFilterDefault: true })
    await owner(`/api/effects/${ID}/noise-filter`, 'PUT', { enabled: null })
    const followed = await open()
    expect(followed.boot.noiseFilter).toBe(true)
    await followed.page.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).play())
    await followed.page.waitForFunction(() => (document.querySelector('[data-share-view]') as HTMLElement).dataset['svNoise'] === 'on')
    await followed.ctx.close()

    await owner(`/api/effects/${ID}/noise-filter`, 'PUT', { enabled: false })
    const own = await open()
    expect(own.boot.noiseFilter).toBe(false)
    expect(await own.page.locator('[data-share-view]').getAttribute('data-sv-noise')).toBeNull()
    await own.ctx.close()
    await owner(`/api/effects/-/noise`, 'PUT', { playerNoiseFilterDefault: false })
  }, 120_000)

  it('serves the filter\'s files to the page and nothing else from the vendor folder', async () => {
    const https = await import('node:https')
    const get = (p: string): Promise<{ status: number; type: string | undefined }> => new Promise((resolve, reject) => {
      https.get(`${shareBase}${p}`, { rejectUnauthorized: false }, (res) => { res.resume(); resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'] }) }).on('error', reject)
    })
    for (const name of ['effects-noise.js', 'effects-noise-dsp.js', 'effects-noise-node.js', 'effects-noise-player.js', 'effects-gate.js']) expect((await get(`/s/${name}`)).status, name).toBe(200)
    expect(await get('/s/rnnoise.wasm')).toEqual({ status: 200, type: 'application/wasm' })
    expect((await get('/s/SOURCE.txt')).status).toBe(404)
  })
})

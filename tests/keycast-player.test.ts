/**
 * Keystrokes over the picture in Chromium (crosses keycast, the player, share and the workspace). Needs `npm run build`.
 * The app's player draws the keycap at the key's time and nowhere else, follows the position, the size, the time and the
 * on switch from the Keys panel in place, and shifts nothing at 4x CPU throttling. The share page draws the same layer
 * only when the owner turned it on for that recording, never gives the keys to someone who cannot open the share, and
 * shifts nothing either.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'p'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-keycast-shots')
const KEYS = [{ atMs: 1000, label: 'Ctrl+K' }, { atMs: 2500, label: 'Enter' }, { atMs: 6000, label: 'Tab x3' }]
let app: App
let browser: Browser
let base: string
let shareBase: string

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

const SHIFT = `window.__shift = 0; window.__moved = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__shift += e.value; for (const s of e.sources || []) { const el = s.node instanceof Element ? s.node : s.node && s.node.parentElement; window.__moved.push((el ? el.tagName + '.' + el.className : '?') + ' ' + JSON.stringify(s.previousRect) + ' -> ' + JSON.stringify(s.currentRect)) } } }).observe({ type: 'layout-shift', buffered: true })`

async function context(throttle = true): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(SHIFT)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  if (throttle) await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return { ctx, page }
}

async function shifted(page: Page): Promise<{ shift: number; moved: string[] }> {
  await page.waitForTimeout(800)
  return page.evaluate(() => { const w = window as unknown as { __shift: number; __moved: string[] }; return { shift: w.__shift, moved: w.__moved } })
}

/** Seek the (paused) picture and wait until the layer has settled on it. */
async function at(page: Page, selector: string, ms: number): Promise<void> {
  await page.evaluate(([sel, t]) => { const v = document.querySelector(sel as string) as HTMLVideoElement; v.pause(); v.currentTime = (t as number) / 1000 }, [selector, ms])
  await page.waitForFunction(([sel, t]) => Math.abs((document.querySelector(sel as string) as HTMLVideoElement).currentTime * 1000 - (t as number)) < 60, [selector, ms])
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'keycast-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  const dataDir = await tempDir('formrec-keycast-player-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  for (const id of ['keyed', 'bare', 'locked']) {
    await lib.prepare(id)
    await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder(id), 'video.webm'))
    await lib.save({ ...rec, id, video: 'video.webm', ...(id === 'bare' ? {} : { keys: KEYS }) })
  }
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

describe('the player', () => {
  it('shows the keycap at the key\'s time, in the chosen place, and shifts nothing at 4x CPU', async () => {
    const { page } = await context()
    await page.goto(`${base}/?token=${TOKEN}#/f/keyed`)
    const layer = page.locator('[data-player-stage] [data-keycast]')
    await layer.waitFor({ state: 'attached' })
    const video = '[data-player-stage] video'
    await page.locator(video).waitFor({ state: 'attached' })
    await page.waitForFunction(() => (document.querySelector('[data-keycast]') as HTMLElement).hidden === false)

    await at(page, video, 200)
    await expect.poll(() => layer.getAttribute('data-kc-active')).toBe('0')
    await at(page, video, 1300)
    await expect.poll(() => layer.getAttribute('data-kc-active')).toBe('1')
    expect(await page.locator('[data-kc-cap]').textContent()).toBe('Ctrl+K')
    // Bottom centre of the picture, inside it.
    const stage = (await page.locator('[data-player-stage] .rv-stage-screen').boundingBox())!
    const cap = (await page.locator('[data-kc-cap]').boundingBox())!
    expect(Math.abs(cap.x + cap.width / 2 - (stage.x + stage.width / 2))).toBeLessThan(stage.width * 0.02)
    expect(cap.y + cap.height).toBeLessThanOrEqual(stage.y + stage.height)
    expect(cap.y).toBeGreaterThan(stage.y + stage.height * 0.8)
    await page.screenshot({ path: path.join(SHOTS, 'player-keycap.png') })

    await at(page, video, 2700)
    await expect.poll(() => page.locator('[data-kc-cap]').textContent()).toBe('Enter')
    await at(page, video, 4500)
    await expect.poll(() => layer.getAttribute('data-kc-active')).toBe('0')

    // Playing through a key shows it without a seek.
    await page.evaluate((sel) => { const v = document.querySelector(sel) as HTMLVideoElement; v.currentTime = 0.5; void v.play() }, video)
    await expect.poll(() => layer.getAttribute('data-kc-active'), { timeout: 10_000 }).toBe('1')
    await page.evaluate((sel) => (document.querySelector(sel) as HTMLVideoElement).pause(), video)

    const s = await shifted(page)
    if (s.moved.length > 0) process.stdout.write(`moved: ${s.moved.join('\n')}\n`)
    process.stdout.write(`layout shift: player with keys ${s.shift}\n`)
    expect(s.shift).toBe(0)
  }, 120_000)

  it('follows the Keys panel: position, size, time and on, in place', async () => {
    const { page } = await context()
    await page.goto(`${base}/?token=${TOKEN}#/f/keyed`)
    const layer = page.locator('[data-player-stage] [data-keycast]')
    const video = '[data-player-stage] video'
    await page.locator('[data-player-tab="keycast"]').click()
    const panel = page.locator('[data-keycast-panel]')
    await expect.poll(() => panel.locator('[data-kc-pref="on"]').isEnabled()).toBe(true)
    await at(page, video, 1300)
    await expect.poll(() => layer.getAttribute('data-kc-active')).toBe('1')
    const before = (await page.locator('[data-kc-cap]').boundingBox())!

    await panel.locator('[data-kc-pref-position]').selectOption('top-left')
    await expect.poll(() => layer.getAttribute('data-kc-position')).toBe('top-left')
    const stage = (await page.locator('[data-player-stage] .rv-stage-screen').boundingBox())!
    await expect.poll(async () => (await page.locator('[data-kc-cap]').boundingBox())!.y).toBeLessThan(stage.y + stage.height * 0.2)
    const moved = (await page.locator('[data-kc-cap]').boundingBox())!
    expect(moved.x).toBeLessThan(stage.x + stage.width * 0.2)

    await panel.locator('[data-kc-pref-size]').selectOption('5')
    await expect.poll(async () => (await page.locator('[data-kc-cap]').boundingBox())!.height).toBeGreaterThan(before.height * 1.4)

    await panel.locator('[data-kc-pref-showms]').selectOption('600')
    await at(page, video, 1900)
    await expect.poll(() => layer.getAttribute('data-kc-active')).toBe('0')
    await at(page, video, 1300)
    await expect.poll(() => layer.getAttribute('data-kc-active')).toBe('1')

    // The choices are saved on the server.
    const saved = await owner('/api/keycast/keyed')
    expect(saved.prefs).toEqual({ on: true, position: 'top-left', size: 5, showMs: 600 })

    await panel.locator('[data-kc-pref="on"]').evaluate((el: HTMLInputElement) => el.click())
    await expect.poll(() => layer.evaluate((el) => (el as HTMLElement).hidden)).toBe(true)
    expect((await owner('/api/keycast/keyed')).prefs.on).toBe(false)
    await owner('/api/keycast/keyed', 'PUT', { on: true, position: 'bottom-center', size: 3, showMs: 1500 })
  }, 120_000)

  it('has no layer drawn over a recording without keys, and no Keys panel for an agent\'s recording without any', async () => {
    const { page } = await context()
    await page.goto(`${base}/?token=${TOKEN}#/f/bare`)
    await page.locator('[data-player-stage] video').waitFor({ state: 'attached' })
    await page.waitForTimeout(600)
    expect(await page.locator('[data-keycast]').evaluate((el) => (el as HTMLElement).hidden)).toBe(true)
    expect(await page.locator('[data-player-tab="keycast"]').count()).toBe(0)
  }, 60_000)
})

describe('the share page', () => {
  it('has no layer, and gives no keys, until the owner turns it on for the recording', async () => {
    const made = await owner('/api/share/recordings/keyed', 'PUT', { privacy: 'link' })
    const id = made.share.shareId
    const { ctx, page } = await context(false)
    await page.goto(`${shareBase}/v/${id}`)
    await page.locator('[data-sv-video]').waitFor({ state: 'attached' })
    expect(await page.locator('[data-keycast]').count()).toBe(0)
    expect((await ctx.request.get(`${shareBase}/s-api/${id}/media/keys.json`)).status()).toBe(404)
    await owner('/api/keycast/keyed', 'PUT', { share: true })
    await page.reload()
    await page.locator('[data-sv-stage] [data-keycast]').waitFor({ state: 'attached' })
    const json = await (await ctx.request.get(`${shareBase}/s-api/${id}/media/keys.json`)).json()
    expect(json.keys.map((k: { label: string }) => k.label)).toEqual(['Ctrl+K', 'Enter', 'Tab x3'])
    expect(json.prefs).toEqual({ on: true, position: 'bottom-center', size: 3, showMs: 1500 })
    await owner('/api/keycast/keyed', 'PUT', { share: false })
    expect((await ctx.request.get(`${shareBase}/s-api/${id}/media/keys.json`)).status()).toBe(404)
  }, 60_000)

  it('draws the keycap at the key\'s time over the shared picture and shifts nothing at 4x CPU', async () => {
    await owner('/api/keycast/keyed', 'PUT', { share: true })
    const made = await owner('/api/share/recordings/keyed', 'PUT', { privacy: 'link' })
    const { page } = await context()
    await page.goto(`${shareBase}/v/${made.share.shareId}`, { waitUntil: 'commit' })
    // In the first frame the server sent, inside the picture's stage, hidden until the keys arrive.
    await page.locator('[data-sv-stage] [data-keycast]').waitFor({ state: 'attached' })
    const video = '[data-sv-video]'
    await page.waitForFunction(() => (document.querySelector('[data-keycast]') as HTMLElement).hidden === false, undefined, { timeout: 15_000 })
    await at(page, video, 1300)
    await expect.poll(() => page.locator('[data-keycast]').getAttribute('data-kc-active')).toBe('1')
    expect(await page.locator('[data-kc-cap]').textContent()).toBe('Ctrl+K')
    const stage = (await page.locator('[data-sv-stage]').boundingBox())!
    const cap = (await page.locator('[data-kc-cap]').boundingBox())!
    expect(cap.x).toBeGreaterThanOrEqual(stage.x)
    expect(cap.x + cap.width).toBeLessThanOrEqual(stage.x + stage.width)
    expect(cap.y + cap.height).toBeLessThanOrEqual(stage.y + stage.height + 1)
    await page.screenshot({ path: path.join(SHOTS, 'share-keycap.png') })
    await at(page, video, 4500)
    await expect.poll(() => page.locator('[data-keycast]').getAttribute('data-kc-active')).toBe('0')
    await page.evaluate((sel) => { const v = document.querySelector(sel) as HTMLVideoElement; v.currentTime = 0.4; void v.play() }, video)
    await expect.poll(() => page.locator('[data-keycast]').getAttribute('data-kc-active'), { timeout: 10_000 }).toBe('1')
    await page.evaluate((sel) => (document.querySelector(sel) as HTMLVideoElement).pause(), video)
    const s = await shifted(page)
    if (s.moved.length > 0) process.stdout.write(`moved: ${s.moved.join('\n')}\n`)
    process.stdout.write(`layout shift: share page with keys ${s.shift}\n`)
    expect(s.shift).toBe(0)
  }, 120_000)

  it('keeps the keys of a protected share to those who can open it', async () => {
    await owner('/api/keycast/locked', 'PUT', { share: true })
    const locked = await owner('/api/share/recordings/locked', 'PUT', { privacy: 'password', password: 'correct horse' })
    const { ctx, page } = await context(false)
    expect((await ctx.request.get(`${shareBase}/s-api/${locked.share.shareId}/media/keys.json`)).status()).toBe(403)
    await page.goto(`${shareBase}/v/${locked.share.shareId}`)
    expect(await page.locator('[data-keycast]').count()).toBe(0)
  }, 60_000)
})

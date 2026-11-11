/**
 * The share page's layers together, in Chromium and Firefox at the owner's window (1190 by 628): a recording that has
 * captions, keystrokes and an AI avatar, shared with all three on. While a key shows and a caption shows, the keycap, the
 * caption box, the avatar and the control bar sit inside the picture's stage (the bar below or over it) and the keycap
 * never covers the words of the caption or the avatar. Layout shift is 0 at 4x CPU throttling in Chromium. Needs
 * `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, firefox, type Browser, type BrowserType, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { writeSidecar } from '../src/features/store.js'
import { AiFileSchema } from '../src/features/ai/schema.js'
import { speech, wavOf } from './avatar-helpers.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'l'.repeat(40)
const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-layers-shots')
const KEYS = [{ atMs: 1000, label: 'Ctrl+Shift+K' }]
const installed = (t: BrowserType): boolean => { try { return existsSync(t.executablePath()) } catch { return false } }
const ENGINES = ([['chromium', chromium], ['firefox', firefox]] as const).filter(([, t]) => installed(t))
let app: App
let base: string
let shareBase: string
const browsers: Record<string, Browser> = {}

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

const CLS = `window.__cls = 0; try { new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true }) } catch (e) {}`

type Box = { x: number; y: number; right: number; bottom: number }
const box = (page: Page, sel: string): Promise<Box | null> => page.evaluate((s) => {
  const el = document.querySelector(s)
  if (!el) return null
  const b = el.getBoundingClientRect()
  return { x: b.x, y: b.y, right: b.right, bottom: b.bottom }
}, sel)
const overlap = (a: Box, b: Box): boolean => a.x < b.right - 0.5 && b.x < a.right - 0.5 && a.y < b.bottom - 0.5 && b.y < a.bottom - 0.5

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'keycast-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  const dataDir = await tempDir('formrec-layers-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await owner('/api/ai/settings', 'PUT', { auto: [] })
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  await lib.prepare('all')
  await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder('all'), 'video.webm'))
  await copyFile(path.join(DEMO, 'captions.vtt'), path.join(lib.folder('all'), 'captions.vtt'))
  await lib.save({ ...rec, id: 'all', video: 'video.webm', keys: KEYS })
  await writeFile(path.join(lib.folder('all'), 'ai-voice.wav'), wavOf(speech(24000), 24000), { mode: 0o600 })
  await writeSidecar(lib, 'all', 'ai', AiFileSchema, { ai: 1, outputs: {}, frames: [], voice: { file: 'ai-voice.wav', engine: 'test', script: 'Ah oo.', at: '2026-11-10T12:00:00.000Z' } })
  await new AiEngine({ library: lib, dataDir }).avatar('all', true)
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  await owner('/api/keycast/all', 'PUT', { share: true })
  for (const [name, type] of ENGINES) browsers[name] = await type.launch(name === 'chromium' ? { args: ['--autoplay-policy=no-user-gesture-required'] } : { firefoxUserPrefs: { 'media.autoplay.default': 0 } })
}, 180_000)

afterAll(async () => {
  for (const b of Object.values(browsers)) await b.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

describe.each(ENGINES.map(([n]) => n))('the share page layers in %s at 1190 by 628', (engine) => {
  it('keeps the keycap off the caption and the avatar, and every layer inside the picture', async () => {
    const made = await owner('/api/share/recordings/all', 'PUT', { privacy: 'link', captions: true })
    const ctx = await browsers[engine]!.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1190, height: 628 }, deviceScaleFactor: 1 })
    await ctx.addInitScript(CLS)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { throw e })
    if (engine === 'chromium') await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(`${shareBase}/v/${made.share.shareId}`)
    await page.waitForFunction(() => (document.querySelector('[data-keycast]') as HTMLElement | null)?.hidden === false, undefined, { timeout: 60_000 })
    await page.locator('[data-avatar] .avatar-svg path').first().waitFor({ state: 'attached', timeout: 60_000 })
    await page.evaluate(() => { const v = document.querySelector('[data-sv-video]') as HTMLVideoElement; v.currentTime = 1.3; v.play().catch(() => undefined) })
    await page.waitForFunction(() => (document.querySelector('[data-keycast]') as HTMLElement).getAttribute('data-kc-active') === '1' && (document.querySelector('[data-sv-cue-box]') as HTMLElement).textContent!.trim().length > 0, undefined, { timeout: 60_000 })
    await page.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).pause())
    await page.waitForTimeout(400)
    expect(await page.locator('[data-keycast]').getAttribute('data-kc-active')).toBe('1')
    const stage = (await box(page, '[data-sv-stage]'))!
    const cap = (await box(page, '[data-kc-cap]'))!
    const cue = (await box(page, '[data-sv-cue-box] > *')) ?? (await box(page, '[data-sv-cue-box]'))!
    const avatar = (await box(page, '[data-avatar]'))!
    const bar = (await box(page, '[data-pc-play]'))!
    await page.screenshot({ path: path.join(SHOTS, `layers-${engine}.png`) })
    const inside = (b: Box): boolean => b.x >= stage.x - 1 && b.right <= stage.right + 1 && b.y >= stage.y - 1 && b.bottom <= stage.bottom + 1
    expect({ cap: inside(cap), cue: inside(cue), avatar: inside(avatar) }).toEqual({ cap: true, cue: true, avatar: true })
    // A long caption may run under the avatar's circle (as it always ran under the camera bubble); the keycap may not.
    expect({ capOnCue: overlap(cap, cue), capOnAvatar: overlap(cap, avatar), barOnCap: overlap(bar, cap), barOnCue: overlap(bar, cue) }).toEqual({ capOnCue: false, capOnAvatar: false, barOnCap: false, barOnCue: false })
    expect(bar.bottom).toBeLessThanOrEqual(628)
    if (engine === 'chromium') {
      await page.waitForTimeout(800)
      expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBe(0)
    }
    await ctx.close()
  }, 180_000)
})

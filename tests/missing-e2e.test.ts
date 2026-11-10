/**
 * The fix agent "missing"'s client side in Chromium (needs npm run build, serves dist/web): the player's Bug report
 * panel (item 34) shows what the extension saved (device line, counts, marks on its timeline strip that seek, rows),
 * and the synthetic avatar layer (item 35) is drawn over the picture, labelled, with its mouth following the voice.
 * Layout shift measured with the layout-shift observer at 4x CPU throttling. Screenshots go to FORMREC_SHOTS when set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { has } from '../src/features/ai/media.js'
import { writeBugReport, BugReportSchema } from '../src/features/extension/bugreport.js'
import { mouthLevels } from '../src/features/ai/avatar.js'
import { writeSidecar } from '../src/features/store.js'
import { AiFileSchema } from '../src/features/ai/schema.js'
import { tempDir } from './helpers.js'

const ext = (await import('../extension/lib/bugreport.js' as string)) as { emptyReport: Function; addEntries: Function }
const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'e'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let browser: Browser
let base: string

function tone(seconds: number, rate = 8000): Buffer {
  const n = seconds * rate
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 6) * (Math.floor(i / 2000) % 2 ? 26000 : 300)), i * 2)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8); head.write('fmt ', 12); head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34)
  head.write('data', 36); head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'bugreport-panel.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-missing-e2e-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [], provider: 'local' }) })
  const lib = app.features.library
  await lib.save({ formrec: 1, id: 'shop', title: 'Checkout breaks', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 6000, chapters: [] })
  if (await has('ffmpeg')) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=6', '-c:v', 'libvpx', '-b:v', '300k', '-deadline', 'realtime', '-cpu-used', '8', '-y', lib.file('shop', 'video.webm')])
  else await writeFile(lib.file('shop', 'video.webm'), '')
  // The report as the extension builds it (its own helpers), saved by the extension feature's writer.
  const t0 = 1_000_000
  const report = ext.addEntries(ext.emptyReport(t0, { browser: 'Chrome 131', platform: 'macOS', viewport: { width: 1440, height: 900 }, language: 'en-GB', timezone: 'Europe/London' }, { url: 'https://shop.example/', title: 'Shop' }), [
    { kind: 'console', t: t0 + 1200, level: 'error', source: 'console', text: 'Checkout failed' },
    { kind: 'network', t: t0 + 2500, via: 'fetch', method: 'POST', url: 'https://shop.example/api/cart', status: 500, ms: 120 },
    { kind: 'console', t: t0 + 4000, level: 'warn', source: 'console', text: 'Slow render' },
    { kind: 'console', t: t0 + 4500, level: 'log', source: 'console', text: 'just a log' },
  ])
  await writeBugReport(lib, 'shop', BugReportSchema.parse(report))
  // A voice-over and the avatar made from it.
  const voice = tone(6)
  await writeFile(path.join(lib.folder('shop'), 'ai-voice.wav'), voice)
  const at = '2026-11-10T10:00:00.000Z'
  await writeSidecar(lib, 'shop', 'ai', AiFileSchema, { ai: 1, outputs: {}, frames: [], voice: { file: 'ai-voice.wav', engine: 'flite', script: 'Hello.', at }, avatar: { on: true, fps: 25, levels: mouthLevels(voice), voiceAt: at, at } })
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 180_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function open(hash: string): Promise<{ page: Page; shift: () => Promise<number> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const w = window as unknown as { __shift: number }
    w.__shift = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) w.__shift += e.value
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await page.goto(`${base}/?token=${TOKEN}#${hash}`)
  return { page, shift: () => page.evaluate(() => (window as unknown as { __shift: number }).__shift) }
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, name) })
}

describe('the Bug report panel and the avatar', () => {
  it('shows the bug report on its timeline, seeks from a mark, and draws the labelled avatar, without layout shift', async () => {
    const { page, shift } = await open('/f/shop')
    await page.locator('[data-player-tab="bugreport"]').click()
    await expect.poll(() => page.locator('[data-bugreport-counts]').textContent()).toContain('1 errors, 1 warnings, 1 failed requests')
    expect(await page.locator('[data-bugreport-device]').textContent()).toContain('Chrome 131 on macOS, viewport 1440x900')
    expect(await page.locator('[data-bugreport-mark]').count()).toBe(3)
    expect(await page.locator('[data-bugreport-row]').count()).toBe(3)
    await page.locator('[data-bugreport-all]').check()
    await expect.poll(() => page.locator('[data-bugreport-row]').count()).toBe(4)
    // A mark seeks the player to that moment (the failed request at 2.5 s), once the player has found the WebM's length.
    const video = (): Promise<{ t: number; d: number }> => page.evaluate(() => { const v = document.querySelector('[data-player-stage] video') as HTMLVideoElement; return { t: v.currentTime, d: v.duration } })
    await expect.poll(async () => { const v = await video(); return Number.isFinite(v.d) && v.t < 0.5 }, { timeout: 15_000 }).toBe(true)
    await page.locator('[data-bugreport-mark="request"]').click()
    // The player may play on from there; it starts at the mark.
    await expect.poll(async () => (await video()).t).toBeGreaterThanOrEqual(2.45)
    expect((await video()).t).toBeLessThan(4.5)
    // The avatar: drawn over the picture, labelled synthetic, mouth closed while paused, moving while the voice plays.
    await page.locator('[data-avatar]').waitFor({ state: 'visible' })
    expect(await page.locator('[data-avatar-label]').textContent()).toBe('Synthetic avatar, synthesised voice')
    await page.evaluate(() => (document.querySelector('[data-player-stage] video') as HTMLVideoElement).pause())
    await expect.poll(() => page.locator('[data-avatar-mouth]').getAttribute('data-avatar-mouth')).toBe('0')
    await page.evaluate(() => { const v = document.querySelector("[data-player-stage] video") as HTMLVideoElement; v.muted = true; v.currentTime = 0; return v.play() })
    await expect.poll(async () => page.locator('[data-avatar-mouth]').getAttribute('data-avatar-mouth'), { timeout: 8000 }).not.toBe('0')
    await shot(page, 'missing-bugreport-avatar.png')
    await page.evaluate(() => (document.querySelector("[data-player-stage] video") as HTMLVideoElement).pause())
    const total = await shift()
    process.stdout.write(`missing player (bug report panel, avatar) layout shift: ${total}\n`)
    expect(total).toBeLessThan(0.001)
    await page.context().close()
  }, 60_000)

  it('says plainly when a recording has no bug report', async () => {
    await app.features.library.save({ formrec: 1, id: 'plain', title: 'Plain', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'audio', durationMs: 1000, chapters: [] })
    const { page, shift } = await open('/f/plain')
    await page.locator('[data-player-tab="bugreport"]').click()
    await expect.poll(() => page.locator('[data-bugreport-device]').textContent()).toContain('No bug report with this recording')
    expect(await page.locator('[data-avatar]').isHidden()).toBe(true)
    expect(await shift()).toBeLessThan(0.001)
    await page.context().close()
  })
})

/**
 * Live captions in the studio, in Chromium with a fake microphone and a fake whisper-cli: the strip and its switch exist
 * in the first frame at a fixed place, captions appear in it while a take records (the microphone is tapped by an
 * AudioWorklet, the last seconds go to the loopback route), nothing moves (layout shift 0), the words are kept as a
 * draft when the take is saved and the full transcription replaces them; with no whisper.cpp the strip says why.
 * Also Settings, Transcripts with its model list. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { queueFor } from '../src/features/transcripts/index.js'
import { forgetFake, installFake, placeModel, readRuns, transcribing, useFake } from './support/whisper-kit.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env['FORMREC_SHOTS']
const TOKEN = 'w'.repeat(40)
let app: App
let browser: Browser
let base: string
let dataDir: string
let log: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'transcripts-live-worklet.js'))) throw new Error('run npm run build first')
  dataDir = await tempDir()
  log = path.join(await tempDir(), 'runs.log')
  useFake(await installFake(), log, {})
  await placeModel(dataDir, 'tiny')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await fetch(`${base}/api/transcripts/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'tiny' }) })
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
  forgetFake()
})

async function api(p: string): Promise<any> {
  return (await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()
}

async function open(hash: string, work: (page: Page) => Promise<void>): Promise<void> {
  const context: BrowserContext = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  try {
    const page = await context.newPage()
    const errors: Error[] = []
    page.on('pageerror', (e) => errors.push(e))
    await page.addInitScript(() => { localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 })) })
    await page.goto(`${base}/?token=${TOKEN}${hash}`)
    await work(page)
    expect(errors.map((e) => e.message)).toEqual([])
  } finally {
    await context.close()
  }
}

const observeShift = (page: Page) => page.evaluate(() => {
  ;(window as any).__cls = 0
  new PerformanceObserver((list) => { for (const e of list.getEntries() as any[]) if (!e.hadRecentInput) (window as any).__cls += e.value }).observe({ type: 'layout-shift', buffered: true })
})
const shift = (page: Page): Promise<number> => page.evaluate(() => (window as any).__cls as number)
const strip = (page: Page) => page.locator('[data-stage] [data-transcripts-live-strip]')
const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)
const status = (page: Page) => page.locator('[data-studio-status]')
/** The strip's place and size inside the stage: scrolling the page does not change it, a layout shift would. */
async function place(page: Page): Promise<{ dx: number; dy: number; w: number; h: number }> {
  const s = (await strip(page).boundingBox())!
  const stage = (await page.locator('[data-stage]').boundingBox())!
  return { dx: s.x - stage.x, dy: s.y - stage.y, w: s.width, h: s.height }
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}

describe('live captions in the studio', () => {
  it('has the switch and a reserved strip in the first frame, shows captions while recording with no layout shift, and keeps a draft', async () => {
    await open('#/record', async (page) => {
      await page.locator('[data-view="studio"]').waitFor()
      await observeShift(page)
      // In the first frame, before anything is asked: the switch's panel and the strip inside the stage, hidden.
      expect(await page.locator('[data-transcripts-live-panel]').count()).toBe(1)
      expect(await strip(page).count()).toBe(1)
      const hidden = await place(page)
      expect(hidden.h).toBeGreaterThan(30)
      expect(await strip(page).evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden')
      expect(await page.locator('[data-transcripts-live-note]').textContent()).toBe('Off')

      await page.locator('[data-inspector-tab="guests"]').click()
      await page.locator('[data-transcripts-live-toggle]').setChecked(true, { force: true })
      await expect.poll(() => page.locator('[data-transcripts-live-note]').textContent(), { timeout: 15_000 }).toContain('never in the recording')
      expect(await strip(page).getAttribute('data-state')).toBe('ready')
      expect(await place(page)).toEqual(hidden)

      await page.locator('[data-mode="audio"]').click()
      await act(page, 'ready').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
      await act(page, 'record').click()
      // Captions: the studio taps the microphone, sends the last seconds, whisper-cli (the fake) answers.
      await expect.poll(() => page.locator('[data-transcripts-live-text]').textContent(), { timeout: 30_000 }).toMatch(/^Heard \d+ seconds\.$/)
      expect(await strip(page).getAttribute('data-shown')).toBe('true')
      expect(await strip(page).evaluate((el) => getComputedStyle(el).visibility)).toBe('visible')
      expect(await place(page)).toEqual(hidden)
      const stage = (await page.locator('[data-stage]').boundingBox())!
      expect(hidden.dy).toBeGreaterThan(0)
      expect(hidden.dy + hidden.h).toBeLessThan(stage.height)
      expect(hidden.dx).toBeGreaterThanOrEqual(0)
      expect(hidden.dx + hidden.w).toBeLessThanOrEqual(stage.width)
      const runs = transcribing(await readRuns(log)).filter((r) => r.argv.some((a) => a.endsWith('chunk.wav')))
      expect(runs.length).toBeGreaterThan(0)
      await page.waitForTimeout(3500)
      await shot(page, 'studio-live-captions')
      expect(await shift(page)).toBe(0)

      // Saving keeps the live words as a draft; the full pass replaces it.
      const drafts: number[] = []
      page.on('response', (res) => { if (res.request().method() === 'PUT' && /\/api\/transcripts\/[^/]+\/draft$/.test(res.url())) drafts.push(res.status()) })
      await act(page, 'stop').click()
      await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
      await act(page, 'save').click()
      await page.waitForURL(/#\/f\//, { timeout: 30_000 })
      const id = decodeURIComponent(page.url().split('#/f/')[1]!)
      await expect.poll(() => drafts, { timeout: 15_000 }).toEqual([200])
      await queueFor(app.features.library, dataDir).idle()
      const done = await api(`/api/transcripts/${id}`)
      expect(done.transcript.draft).toBeUndefined()
      expect(done.transcript.engine).toBe('whisper.cpp tiny')
      expect(await shift(page)).toBe(0)
    })
  })

  it('says why when whisper.cpp is not installed, in the strip and the panel, without moving anything', async () => {
    const saved = process.env['FORMREC_WHISPER']
    process.env['FORMREC_WHISPER'] = path.join(dataDir, 'missing-whisper')
    try {
      await open('#/record', async (page) => {
        await page.locator('[data-view="studio"]').waitFor()
        await observeShift(page)
        const before = await place(page)
        await page.evaluate(() => localStorage.setItem('formrec.transcripts.live', 'on'))
        await page.reload()
        await page.locator('[data-view="studio"]').waitFor()
        await observeShift(page)
        await expect.poll(() => strip(page).getAttribute('data-state'), { timeout: 15_000 }).toBe('unavailable')
        expect(await page.locator('[data-transcripts-live-text]').textContent()).toMatch(/not installed/)
        expect(await page.locator('[data-transcripts-live-note]').textContent()).toMatch(/not installed/)
        expect(await place(page)).toEqual(before)
        await page.waitForTimeout(500)
        expect(await shift(page)).toBe(0)
        await shot(page, 'studio-live-unavailable')
      })
    } finally {
      process.env['FORMREC_WHISPER'] = saved
    }
  })
})

describe('Settings, Transcripts', () => {
  it('lists every model with its size and speed note, the build\'s backends, and the run choices, with no layout shift', async () => {
    await open('', async (page) => {
      await page.locator('[data-settings-open]:visible').first().click()
      await page.locator('[data-settings-tab="transcripts"]').click()
      await observeShift(page)
      await expect.poll(() => page.locator('[data-transcripts-setting="engine"]').textContent(), { timeout: 30_000 }).toContain('whisper-cli')
      await expect.poll(() => page.locator('[data-transcripts-model-row]').count(), { timeout: 15_000 }).toBe(11)
      await expect.poll(() => page.locator('[data-transcripts-setting="build"]').textContent(), { timeout: 15_000 }).toMatch(/CPU/)
      expect(await page.locator('[data-transcripts-model-row="tiny"]').getAttribute('data-present')).toBe('true')
      expect(await page.locator('[data-transcripts-model-state="tiny"]').textContent()).toBe('Downloaded')
      expect(await page.locator('[data-transcripts-model-state="large-v3-turbo"]').textContent()).toBe('Not downloaded')
      expect(await page.locator('[data-transcripts-model-download="tiny"]').isDisabled()).toBe(true)
      expect(await page.locator('[data-transcripts-model-delete="tiny"]').isDisabled()).toBe(false)
      expect(await page.locator('[data-transcripts-model-delete="large-v3"]').isDisabled()).toBe(true)
      expect(await page.locator('[data-transcripts-model-row="small.en-tdrz"]').textContent()).toMatch(/speaker turns/)
      await page.locator('[data-transcripts-device]').selectOption('cpu')
      await expect.poll(async () => (await api('/api/transcripts/status')).settings.device, { timeout: 10_000 }).toBe('cpu')
      await page.locator('[data-transcripts-threads]').fill('3')
      await page.locator('[data-transcripts-threads]').blur()
      await expect.poll(async () => (await api('/api/transcripts/status')).settings.threads, { timeout: 10_000 }).toBe(3)
      await page.locator('[data-transcripts-translate]').setChecked(true, { force: true })
      await expect.poll(async () => (await api('/api/transcripts/status')).settings.translate, { timeout: 10_000 }).toBe(true)
      await page.waitForTimeout(400)
      expect(await shift(page)).toBe(0)
      await shot(page, 'transcripts-settings-models')
    })
  })
})

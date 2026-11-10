/**
 * The Transcript panel, captions and Settings, Transcripts in Chromium, against the built client (npm run build) and
 * the real app with a fake engine (whisper.cpp is not installed where this was written). Layout shift is measured with
 * the layout-shift observer at 4x CPU throttling. FORMREC_SHOTS=<dir> also saves screenshots there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { useEngine } from '../src/features/transcripts/index.js'
import { setTranslator } from '../src/features/transcripts/translate.js'
import { findFfmpeg } from '../src/features/transcripts/engine.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'x'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let browser: Browser
let base: string

const SRT = [
  '1\n00:00:00,200 --> 00:00:02,000\nWelcome to the FormRec transcript panel.',
  '2\n00:00:02,000 --> 00:00:03,600\nUm, click any word to seek there.',
  '3\n00:00:06,400 --> 00:00:08,000\nSearch finds every line it is in.',
].join('\n\n')

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'transcripts.js'))) throw new Error('run npm run build first')
  useEngine({ name: 'fake-engine', async transcribe() { return { language: 'en', words: [] } } })
  setTranslator(async (lines, to) => lines.map((l) => `(${to}) ${l}`))
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const library = app.features.library
  const dir = await library.prepare('panel-take')
  if (await findFfmpeg()) {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=10:duration=9', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '150k', path.join(dir, 'video.webm')])
  } else await writeFile(path.join(dir, 'video.webm'), '')
  await library.save({ formrec: 1, id: 'panel-take', title: 'Panel take', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 9000, video: 'video.webm', chapters: [] })
  const res = await fetch(`${base}/api/transcripts/panel-take/import`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: SRT }) })
  expect(res.status).toBe(200)
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
}, 60_000)
afterAll(async () => {
  setTranslator(undefined)
  await browser?.close()
  await app?.close()
  useEngine(undefined)
})

async function open(hash: string, opts: { throttle?: boolean; width?: number } = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: opts.width ?? 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  // Other suites share this machine's CPU while this runs throttled 4x: give the page time, not a fixed pace.
  page.setDefaultTimeout(90_000)
  page.on('pageerror', (e) => { throw e })
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] }
    w.__cls = 0
    w.__shifts = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources: { node?: Node }[] }[]) {
        if (e.hadRecentInput) continue
        // Sources with no node are inside the video element's own controls (its user-agent shadow tree): the browser
        // lays those out as the media loads, with or without this feature (measured on the 0.3.0 demo player too).
        if (e.sources.every((s) => !s.node)) continue
        // Only the views this feature draws into (the player, Settings); the shell's brand text moves when its font
        // arrives late on a loaded machine, which is not this feature's.
        if (!e.sources.some((s) => s.node instanceof Element && s.node.closest('.rv, [data-settings]'))) continue
        w.__cls += e.value
        w.__shifts.push(e.sources.map((s) => (s.node instanceof Element ? `${s.node.tagName}.${s.node.className}` : String(s.node?.nodeName))).join(','))
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  if (opts.throttle) {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  }
  await page.goto(`${base}/?token=${TOKEN}#${hash}`)
  return page
}

const cls = async (page: Page): Promise<number> => {
  const { value, shifts } = await page.evaluate(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] }
    return { value: w.__cls, shifts: w.__shifts }
  })
  if (value > 0) console.log('layout shifts:', shifts)
  return value
}
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) }

describe('the Transcript panel in a browser', { timeout: 180_000 }, () => {
  it('fills the panel and captions with no layout shift, seeks on a word, searches, edits', async () => {
    const page = await open('/f/panel-take', { throttle: true })
    await page.locator('[data-player-tab="transcripts"]').click()
    await page.locator('[data-transcripts-list] [data-w]').first().waitFor()
    await page.waitForTimeout(800)
    expect(await cls(page)).toBe(0)
    expect(await page.locator('[data-transcripts-list] [data-seg]').count()).toBe(3)
    expect(await page.locator('[data-transcripts-list] .is-filler').count()).toBe(1)
    await shot(page, 'transcripts-panel')
    // Click a word: the player seeks to it and the captions show its line (once the video can seek).
    await page.waitForFunction(() => (document.querySelector('video') as HTMLVideoElement).readyState >= 1)
    await page.locator('[data-transcripts-list] [data-w="9"]').click()
    await expect.poll(() => page.locator('[data-transcripts-caption-line]').textContent(), { timeout: 20_000 }).toContain('seek there')
    const at = await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).currentTime)
    expect(at).toBeGreaterThan(2.5)
    await shot(page, 'transcripts-captions')
    // Search lights matches and counts lines.
    await page.locator('[data-transcripts-search]').fill('every line')
    await expect.poll(() => page.locator('[data-transcripts-count]').textContent(), { timeout: 30_000 }).toBe('1')
    expect(await page.locator('.tx-w.is-hit').count()).toBe(2)
    // Caption styles and position.
    await page.locator('[data-transcripts-style]').selectOption('color')
    expect(await page.locator('[data-transcripts-captions]').getAttribute('data-style')).toBe('color')
    const box = (await page.locator('[data-transcripts-captions]').boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2, box.y - 200, { steps: 4 })
    await page.mouse.up()
    const moved = (await page.locator('[data-transcripts-captions]').boundingBox())!
    expect(moved.y).toBeLessThan(box.y - 100)
    await shot(page, 'transcripts-captions-moved')
    // CC off hides the layer.
    await page.locator('[data-transcripts-cc]').click()
    expect(await page.locator('[data-transcripts-captions]').isHidden()).toBe(true)
    await page.locator('[data-transcripts-cc]').click()
    // Correct a word.
    await page.locator('[data-transcripts-edit]').click()
    await page.locator('[data-transcripts-list] [data-w="0"]').click()
    await page.locator('[data-transcripts-fix]').fill('Hello')
    await page.locator('[data-transcripts-correct]').click()
    await expect.poll(() => page.locator('[data-transcripts-list] [data-w="0"]').textContent(), { timeout: 30_000 }).toBe('Hello')
    const t = await (await fetch(`${base}/api/transcripts/panel-take`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()
    expect(t.transcript.edited).toBe(true)
    expect(t.transcript.words[0].text).toBe('Hello')
    await shot(page, 'transcripts-edit')
    // Translate through the provider; the captions switch to it.
    await page.locator('[data-transcripts-edit]').click()
    await page.locator('[data-transcripts-language]').selectOption('es')
    await page.locator('[data-transcripts-status]').filter({ hasNotText: 'Translating' }).waitFor()
    await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).pause())
    await page.locator('[data-transcripts-list] [data-seek="2000"]').click()
    await expect.poll(() => page.locator('[data-transcripts-caption-line]').textContent(), { timeout: 20_000 }).toMatch(/^\(es\)/)
    expect(await page.locator('[data-transcripts-download="translated"]').getAttribute('href')).toContain('transcript-es.srt')
    await shot(page, 'transcripts-translated')
    await page.context().close()
  })

  it('offers import and paste when there is no transcript, and the demo reads its captions', async () => {
    await app.features.library.save({ formrec: 1, id: 'empty-take', title: 'Empty', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 4000, chapters: [] })
    const page = await open('/f/empty-take', { throttle: true })
    await page.locator('[data-player-tab="transcripts"]').click()
    await page.locator('[data-transcripts-empty]').waitFor()
    await page.locator('[data-transcripts-paste]').fill('[0:00] Pasted by hand\n[0:02] Second line')
    await page.locator('[data-transcripts-paste-save]').click()
    await expect.poll(async () => `${await page.locator('[data-transcripts-list] [data-seg]').count()} ${await page.locator('[data-transcripts-status]').textContent()}`, { timeout: 30_000 }).toMatch(/^2 /)
    expect(await cls(page)).toBe(0)
    await page.context().close()
    const demo = await open('/demo/self-tour', { throttle: true })
    await demo.locator('[data-player-tab="transcripts"]').click()
    await demo.locator('[data-transcripts-list] [data-w]').first().waitFor()
    await demo.waitForTimeout(600)
    expect(await cls(demo)).toBe(0)
    await shot(demo, 'transcripts-demo')
    await demo.context().close()
  })

  it('shows the engine and model in Settings, Transcripts', async () => {
    const page = await open('/', { throttle: true })
    await page.locator('[data-settings-open]:visible').first().click()
    await page.locator('[data-settings-tab="transcripts"]').click()
    await expect.poll(() => page.locator('[data-transcripts-setting="engine"]').textContent(), { timeout: 30_000 }).toContain('fake-engine')
    expect(await page.locator('[data-transcripts-setting="model-state"]').textContent()).toBe('Not downloaded')
    await page.locator('[data-transcripts-auto]').selectOption('on')
    await expect.poll(async () => (await (await fetch(`${base}/api/transcripts/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).settings.auto, { timeout: 30_000 }).toBe(true)
    await page.waitForTimeout(400)
    expect(await cls(page)).toBe(0)
    await shot(page, 'transcripts-settings')
    await page.context().close()
  })
})

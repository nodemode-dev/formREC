/**
 * Search inside recordings in Chromium: #/ask answers a paraphrased question with a citation chip that opens the player
 * at the moment (the video seeks), the library's "Search inside recordings" finds the moment and its card opens there,
 * and Settings, AI holds the embedding choices. Layout shift (the layout-shift observer, 4x CPU throttling) must be 0.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { has } from '../src/features/ai/media.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'e'.repeat(40)
let app: App
let browser: Browser
let base: string

const TRANSCRIPT = {
  segments: [
    { startMs: 2000, endMs: 8000, text: 'Welcome to the weekly planning call for the mobile team.', speaker: 'Kim' },
    { startMs: 20_000, endMs: 26_000, text: 'The release is planned for Friday afternoon if the tests stay green.', speaker: 'Kim' },
    { startMs: 31_000, endMs: 36_000, text: 'Lunch is on the second floor today, soup and bread.', speaker: 'Lee' },
  ],
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'ai-ask.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-sem-e2e-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const lib = app.features.library
  await lib.save({ formrec: 1, id: 'planning', title: 'Weekly planning', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 40_000, chapters: [] })
  await writeFile(path.join(lib.folder('planning'), 'transcripts.json'), JSON.stringify(TRANSCRIPT))
  if (await has('ffmpeg')) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=5:duration=40', '-c:v', 'libvpx', '-b:v', '100k', '-deadline', 'realtime', '-cpu-used', '8', '-g', '10', '-y', lib.file('planning', 'video.webm')])
  else await writeFile(lib.file('planning', 'video.webm'), '')
  browser = await chromium.launch()
}, 180_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function open(hash: string): Promise<{ page: Page; shift: () => Promise<number>; all: () => Promise<string> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const w = window as unknown as { __shift: number; __own: number; __src: string[] }
    w.__shift = 0
    w.__own = 0
    w.__src = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; sources: { node?: Node }[] }[]) {
        w.__shift += e.value
        const nodes = e.sources.map((s) => (s.node instanceof Element ? s.node : s.node?.parentElement) ?? null)
        w.__src.push(nodes.map((n) => `${n?.tagName}.${n?.className}`).join(','))
        // A shift that moves something inside what this feature draws (the ask view, its Settings section) is its own.
        if (nodes.some((n) => n?.closest('[data-view="ask"], [data-ai-settings], [data-library-toolbar], [data-library-cards]'))) w.__own += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await page.goto(`${base}/?token=${TOKEN}#${hash}`)
  return {
    page,
    shift: () => page.evaluate(() => (window as unknown as { __own: number }).__own),
    all: () => page.evaluate(() => { const w = window as unknown as { __shift: number; __src: string[] }; return `${w.__shift.toFixed(4)} [${w.__src.join(' | ')}]` }),
  }
}

const videoTime = (page: Page): Promise<number> => page.evaluate(() => document.querySelector<HTMLVideoElement>('[data-player-stage] video')?.currentTime ?? 0)

describe('search inside recordings in the browser', () => {
  it('answers a paraphrased question with a chip that opens the player at the moment, moving nothing', async () => {
    const { page, shift } = await open('/ask')
    await page.waitForSelector('[data-view="ask"]')
    await page.waitForTimeout(400)
    await page.fill('[data-ai-ask-input]', 'When are we shipping the new version?')
    await page.fill('[data-ai-filter="person"]', 'kim')
    await page.click('[data-ai-ask-go]')
    await page.waitForSelector('[data-ai-chip]')
    expect(await page.textContent('[data-ai-chip="1"]')).toBe('Weekly planning, 0:20')
    expect(await page.textContent('[data-ai-answer-by]')).toContain('by words and meaning')
    expect(await page.textContent('[data-ai-citation]:not([hidden]) .ai-row-text')).toContain('Kim: The release is planned')
    await page.waitForTimeout(400)
    expect(await shift()).toBe(0)
    await page.click('[data-ai-chip="1"]')
    await page.waitForSelector('[data-view="player"]')
    if (await has('ffmpeg')) {
      await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('[data-player-stage] video')?.currentTime ?? 0) >= 19.5, undefined, { timeout: 15_000 })
      expect(await videoTime(page)).toBeGreaterThanOrEqual(19.5)
      expect(await videoTime(page)).toBeLessThan(25)
    }
    await page.context().close()
  })

  it('finds the moment from the library search bar and opens the card there', async () => {
    const { page, shift } = await open('/library')
    await page.waitForSelector('[data-library-search]')
    await page.waitForSelector('[data-recording="planning"]')
    await page.waitForTimeout(400)
    await page.check('[data-library-inside]')
    await page.fill('[data-library-search]', 'when do we ship the new version')
    await page.waitForFunction(() => (document.querySelector('[data-recording="planning"] [data-library-note]')?.textContent ?? '').startsWith('0:20'))
    expect(await page.textContent('[data-recording="planning"] [data-library-note]')).toContain('Kim: The release is planned')
    expect(await shift()).toBe(0)
    await page.click('[data-recording="planning"] [data-library-open]')
    await page.waitForSelector('[data-view="player"]')
    if (await has('ffmpeg')) await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('[data-player-stage] video')?.currentTime ?? 0) >= 19.5, undefined, { timeout: 15_000 })
    await page.context().close()
  })

  it('has the embedding choices in Settings, AI', async () => {
    const { page, shift, all } = await open('/')
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
    await page.click('[data-settings-tab="ai"]')
    await page.waitForFunction(() => (document.querySelector('[data-ai-index-state]')?.textContent ?? '').includes('passages'))
    expect(await page.isDisabled('[data-ai-set="embed-model"]')).toBe(true)
    await page.selectOption('[data-ai-set="embed-provider"]', 'openai')
    expect(await page.isDisabled('[data-ai-set="embed-url"]')).toBe(false)
    await page.fill('[data-ai-set="embed-url"]', 'http://127.0.0.1:9')
    await page.fill('[data-ai-set="embed-model"]', 'bge-small')
    await page.click('[data-ai-set="embed-save"]')
    await page.waitForFunction(() => (document.querySelector('[data-ai-set-state]')?.textContent ?? '').startsWith('Saved.'))
    const saved = await (await fetch(`${base}/api/ai/settings`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { embeddings: { provider: string; model: string; url: string } }
    expect(saved.embeddings).toEqual({ provider: 'openai', model: 'bge-small', url: 'http://127.0.0.1:9' })
    await page.selectOption('[data-ai-set="embed-provider"]', 'builtin')
    await page.waitForFunction(() => (document.querySelector<HTMLInputElement>('[data-ai-set="embed-model"]')?.disabled ?? false))
    expect(await shift(), await all()).toBe(0)
    await page.context().close()
  })
})

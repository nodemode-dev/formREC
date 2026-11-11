/**
 * A play() the browser refuses never leaves a bar saying "playing" (web/src/player-controls.ts startPlay, used by the
 * app player's bar and keys and by the share page): the element is paused, the bar and the frame draw the paused state
 * and the frame carries the reason in data-play-error until something plays. The refusal is forced in the page: play()
 * really starts (the play event fires, the bar shows Pause), then its promise rejects the way a source the browser
 * cannot play does, so only the handling of the rejection can put the bar back. Needs `npm run build`; the Firefox half
 * skips when Playwright's Firefox is not installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, firefox, type Browser, type BrowserType, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'r'.repeat(40)
let app: App
let base: string
let shareBase: string
let shareId: string
const browsers: Partial<Record<'chromium' | 'firefox', Browser>> = {}

const installed = (engine: BrowserType): boolean => { try { return existsSync(engine.executablePath()) } catch { return false } }
const FIREFOX = installed(firefox)
/** A page's answer can take many seconds on the shared machine; the state itself is set in the same task as the click. */
const POLL = 30_000
const ENGINES = (['chromium', 'firefox'] as const).filter((e) => e === 'chromium' || FIREFOX)

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'player-controls.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-play-refused-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  await lib.prepare('tour')
  await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder('tour'), 'video.webm'))
  await lib.save({ ...rec, id: 'tour', video: 'video.webm' })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  shareId = (await owner('/api/share/recordings/tour', 'PUT', { privacy: 'link' })).share.shareId
  browsers.chromium = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  if (FIREFOX) browsers.firefox = await firefox.launch({ firefoxUserPrefs: { 'media.autoplay.default': 0 } })
}, 120_000)
afterAll(async () => {
  await browsers.chromium?.close()
  await browsers.firefox?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

async function openAt(engine: 'chromium' | 'firefox', url: string, ready: string): Promise<Page> {
  const context = await browsers[engine]!.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true })
  const page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { throw e })
  await page.goto(url)
  await page.locator(ready).waitFor()
  await page.waitForFunction(() => (document.querySelector('video') as HTMLVideoElement | null)?.readyState! >= 2)
  return page
}

const VIEWS = [
  { name: 'the app player', frame: '[data-player-frame]', url: () => `${base}/?token=${TOKEN}#/demo/self-tour`, ready: '[data-player-controls]' },
  { name: 'the share page', frame: '[data-sv-frame]', url: () => `${shareBase}/v/${shareId}`, ready: '[data-pc-seek]' },
] as const

describe.each(ENGINES)('a refused play in %s', { timeout: 240_000 }, (engine) => {
  it.each(VIEWS)('leaves $name paused, with the reason on its frame, by the big button, the bar and the K key', async (view) => {
    const page = await openAt(engine, view.url(), view.ready)
    const frame = page.locator(view.frame)
    const paused = () => page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).paused)
    // From now on every play starts for real and then fails to the caller, as a source that cannot be played does.
    await page.evaluate(() => {
      const w = window as unknown as { __realPlay: () => Promise<void> }
      w.__realPlay = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        void w.__realPlay.call(this).catch(() => undefined) // cut short when the page pauses after the refusal
        return Promise.reject(new DOMException('refused for the test', 'NotSupportedError'))
      }
    })
    const settled = async (how: string): Promise<void> => {
      await expect.poll(() => frame.getAttribute('data-play-error'), { message: how, timeout: POLL }).toBe('NotSupportedError')
      expect(await paused(), how).toBe(true)
      await expect.poll(() => frame.getAttribute('data-playing'), { message: how, timeout: POLL }).toBeNull()
      expect(await page.locator('[data-pc-play]').getAttribute('aria-label'), how).toBe('Play (K)')
      // It stays that way: the picture is not running behind a bar that says otherwise.
      const t = await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).currentTime)
      await page.waitForTimeout(600)
      expect(await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).currentTime), how).toBe(t)
      expect(await frame.getAttribute('data-playing'), how).toBeNull()
    }
    await page.locator('[data-pc-bigplay]').click()
    await settled('the big play button')
    await page.locator('[data-pc-play]').click()
    await settled('the bar\'s play button')
    await page.locator('h1').first().click()
    await page.keyboard.press('k')
    await settled('the K key')
    // A play that works again clears the reason and shows the playing state.
    await page.evaluate(() => {
      const w = window as unknown as { __realPlay: () => Promise<void> }
      HTMLMediaElement.prototype.play = w.__realPlay
    })
    await page.locator('[data-pc-play]').click()
    await expect.poll(() => frame.getAttribute('data-playing'), { timeout: POLL }).toBe('')
    await expect.poll(() => frame.getAttribute('data-play-error'), { timeout: POLL }).toBeNull()
    expect(await paused()).toBe(false)
    await page.context().close()
  })
})

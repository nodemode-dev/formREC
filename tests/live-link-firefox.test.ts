/**
 * The viewer page of a live link in Firefox as well as Chromium (live-link-e2e covers Chromium with a real take): the
 * page draws, the state attribute follows the server (waiting, then something with the playlist there, then ended),
 * nothing throws, and no box of the page moves from the first frame on (Firefox has no layout-shift entries, so every
 * animation frame from the document's start is sampled). The playlist is placed by the test, so no FFmpeg; Playwright's
 * Firefox cannot decode H.264, so what plays is not checked here. Needs `npm run build`; Firefox skips when absent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, firefox, type Browser, type BrowserType } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { Sessions } from '../src/store/sessions.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'k'.repeat(40)
let app: App
let base: string
let share: string
let sessions: Sessions
const browsers: Partial<Record<'chromium' | 'firefox', Browser>> = {}
const installed = (engine: BrowserType): boolean => { try { return existsSync(engine.executablePath()) } catch { return false } }
const ENGINES = (['chromium', 'firefox'] as const).filter((e) => e === 'chromium' || installed(firefox))

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'live-view.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-live-ff-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  share = `https://127.0.0.1:${on.listener.port}`
  sessions = new Sessions(app.features.library)
  browsers.chromium = await chromium.launch()
  if (installed(firefox)) browsers.firefox = await firefox.launch()
}, 120_000)
afterAll(async () => {
  await browsers.chromium?.close()
  await browsers.firefox?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

async function owner(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}

/** Every animation frame from the start of the document: the box of each part of the page, as text. */
const SAMPLER = `
window.__boxes = {}; window.__states = []; window.__errors = [];
window.addEventListener('error', (e) => window.__errors.push(String(e.message)));
const parts = ['[data-sv-head]', '[data-lv-slot]', '[data-lv-frame]', '[data-lv-stage]', '[data-lv-video]', '[data-lv-note]', '[data-lv-bar]', '[data-sv-made]'];
const tick = () => {
  const root = document.querySelector('[data-live-view]');
  if (root) {
    const state = root.getAttribute('data-lv');
    if (window.__states[window.__states.length - 1] !== state) window.__states.push(state);
    for (const sel of parts) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      (window.__boxes[sel] ??= new Set()).add([r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10).join(','));
    }
  }
  requestAnimationFrame(tick);
};
requestAnimationFrame(tick);`

for (const engine of ENGINES) {
  describe(`the live viewer page in ${engine}`, () => {
    it('draws, follows the server state, throws nothing and moves no box from the first frame', async () => {
      const session = await sessions.create('Live page', 'screen')
      const made = await owner(`/api/live/${session.id}/link`, 'POST', { privacy: 'link', title: 'Firefox live' })
      const liveId = made.link.liveId as string
      const context = await browsers[engine]!.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1200, height: 800 } })
      const page = await context.newPage()
      const problems: string[] = []
      page.on('pageerror', (e) => problems.push(e.message))
      await page.addInitScript(SAMPLER)
      await page.goto(`${share}/l/${liveId}`)
      await page.locator('[data-live-view]').waitFor()
      expect(await page.locator('[data-live-view]').getAttribute('data-lv')).toBe('waiting')
      expect(await page.locator('[data-lv-title]').innerText()).toBe('Firefox live')
      // The playlist appears: the page leaves "waiting" by itself.
      const dir = path.join(app.features.library.folder(session.id), 'live')
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'index.m3u8'), '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n')
      await page.waitForFunction(() => document.querySelector('[data-live-view]')?.getAttribute('data-lv') !== 'waiting', undefined, { timeout: 30_000 })
      // No picture comes (the playlist has no segment): after the stated twenty seconds the page says so.
      await page.waitForFunction(() => document.querySelector('[data-live-view]')?.getAttribute('data-lv') === 'unsupported', undefined, { timeout: 40_000 })
      expect(await page.locator('[data-lv-say="unsupported"]').isVisible()).toBe(true)
      expect(await page.locator('[data-lv-say="unsupported"]').innerText()).toContain('This browser cannot play the live picture')
      // The owner turns the link off: the page says it ended.
      await owner(`/api/live/${session.id}/link`, 'DELETE')
      await page.waitForFunction(() => document.querySelector('[data-live-view]')?.getAttribute('data-lv') === 'ended', undefined, { timeout: 30_000 })
      await page.waitForTimeout(500)
      const seen = await page.evaluate(() => ({
        boxes: Object.fromEntries(Object.entries((window as unknown as { __boxes: Record<string, Set<string>> }).__boxes).map(([k, v]) => [k, [...v]])),
        states: (window as unknown as { __states: string[] }).__states,
        errors: (window as unknown as { __errors: string[] }).__errors,
      }))
      expect(seen.states[0]).toBe('waiting')
      expect(seen.states[seen.states.length - 1]).toBe('ended')
      for (const [sel, boxes] of Object.entries(seen.boxes)) expect(boxes, `${sel} moved: ${boxes.join(' | ')}`).toHaveLength(1)
      expect(Object.keys(seen.boxes)).toContain('[data-lv-frame]')
      expect(seen.errors).toEqual([])
      expect(problems).toEqual([])
      await context.close()
    }, 120_000)

    it('says at once that the browser cannot play the picture when it has neither H.264 in Media Source nor native HLS', async () => {
      const session = await sessions.create('Live page none', 'screen')
      const made = await owner(`/api/live/${session.id}/link`, 'POST', { privacy: 'link', title: 'No codec' })
      const context = await browsers[engine]!.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } })
      const page = await context.newPage()
      await page.addInitScript(SAMPLER)
      await page.addInitScript(`window.MediaSource.isTypeSupported = () => false; HTMLMediaElement.prototype.canPlayType = () => ''`)
      await page.goto(`${share}/l/${made.link.liveId}`)
      await page.locator('[data-live-view]').waitFor()
      const dir = path.join(app.features.library.folder(session.id), 'live')
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'index.m3u8'), '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n')
      await page.waitForFunction(() => document.querySelector('[data-live-view]')?.getAttribute('data-lv') === 'unsupported', undefined, { timeout: 8000 })
      const note = await page.locator('[data-lv-say="unsupported"]').boundingBox()
      const stage = await page.locator('[data-lv-stage]').boundingBox()
      expect(note && stage && note.width <= stage.width && note.height <= stage.height).toBe(true)
      const boxes = await page.evaluate(() => Object.fromEntries(Object.entries((window as unknown as { __boxes: Record<string, Set<string>> }).__boxes).map(([k, v]) => [k, v.size])))
      for (const [sel, n] of Object.entries(boxes)) expect(n, `${sel} moved`).toBe(1)
      await context.close()
    }, 60_000)

    it('a password link asks first in this browser too, and opens after the password', async () => {
      const session = await sessions.create('Live page pw', 'screen')
      const made = await owner(`/api/live/${session.id}/link`, 'POST', { privacy: 'password', password: 'open sesame' })
      const liveId = made.link.liveId as string
      const context = await browsers[engine]!.newContext({ ignoreHTTPSErrors: true })
      const page = await context.newPage()
      await page.goto(`${share}/l/${liveId}`)
      await page.locator('[data-sv-gate], form').first().waitFor()
      expect(await page.locator('[data-live-view]').count()).toBe(0)
      await page.locator('input[type="password"]').fill('open sesame')
      await page.locator('input[type="password"]').press('Enter')
      await page.locator('[data-live-view]').waitFor({ timeout: 30_000 })
      await context.close()
    }, 120_000)
  })
}

/**
 * Commenting in the owner's player, in Chromium: the Comments panel, a timestamped comment, a threaded answer, resolve,
 * a reaction on the strip, a CTA over the picture, and the hub and notifications views. Each view's layout shift is
 * measured with the layout-shift observer at 4x CPU throttling. Needs `npm run build` (serves dist/web).
 * Screenshots go to FORMREC_SHOTS when it is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'h'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let browser: Browser
let base: string
const ID = 'engage-e2e-2026-11-10-abc123'

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'engage-widgets.js'))) throw new Error('run npm run build first')
  const dataDir = await tempDir('formrec-engage-e2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const demo = JSON.parse(await readFile(path.join(ROOT, 'demos', 'self-tour', 'recording.json'), 'utf8'))
  const dir = await app.features.library.prepare(ID)
  await copyFile(path.join(ROOT, 'demos', 'self-tour', 'video.webm'), path.join(dir, 'video.webm'))
  await app.features.library.save({ ...demo, id: ID, title: 'Engage tour', createdAt: new Date().toISOString() })
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function open(hash: string, ready: string): Promise<{ page: Page; shift: () => Promise<number> }> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' })
  page.on('pageerror', (e) => { throw e })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    ;(window as unknown as { __shift: number }).__shift = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) (window as unknown as { __shift: number }).__shift += e.value
    }).observe({ type: 'layout-shift', buffered: true })
  })
  // Generous limits: other suites share the machine, and the page runs at 4x CPU throttling.
  page.setDefaultTimeout(60_000)
  await page.goto(`${base}/?token=${TOKEN}${hash}`, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  await page.locator(ready).first().waitFor()
  return { page, shift: async () => { await page.waitForTimeout(2500); return page.evaluate(() => (window as unknown as { __shift: number }).__shift) } }
}

describe('engage in the owner\'s player', () => {
  it('comments at a moment, answers, resolves, reacts and shows a CTA without moving the layout', async () => {
    const { page, shift } = await open(`#/f/${ID}`, '[data-engage-layer="strip"]')
    const firstShift = await shift()
    await page.locator('[data-player-tab="engage-comments"]').click()
    const panel = page.locator('[data-engage-panel="comments"]')
    await page.locator('video').first().evaluate((v: HTMLVideoElement) => { v.currentTime = 12 })
    await page.waitForTimeout(600)
    await panel.locator('[data-eg-composer="root"] [data-eg-text]').fill('This step needs a caption, see https://example.com/notes')
    await panel.locator('[data-eg-composer="root"] [data-eg-send]').click()
    const thread = panel.locator('[data-eg-thread]').first()
    await thread.waitFor()
    await expect(thread.locator('[data-eg-seek]').textContent()).resolves.toBe('0:12')
    await expect(thread.locator('[data-eg-body] a').getAttribute('href')).resolves.toBe('https://example.com/notes')
    // The comment is on the strip at its time.
    await page.locator('[data-engage-layer="strip"] [data-eg-marker="comment"]').waitFor()
    // An answer in the thread.
    await thread.locator('[data-eg-answer]').click()
    await thread.locator('[data-eg-composer="thread"] [data-eg-text]').fill('Added, thanks')
    await thread.locator('[data-eg-composer="thread"] [data-eg-send]').click()
    await thread.locator('[data-eg-answers] [data-eg-comment]').waitFor()
    // A reaction at the playhead.
    await page.locator('[data-engage-layer="strip"] [data-eg-react="idea"]').click()
    await page.locator('[data-engage-layer="strip"] [data-eg-marker="idea"]').waitFor()
    await expect(page.locator('[data-eg-react-count="idea"]').textContent()).resolves.toBe('1')
    // A CTA for the whole recording, drawn over the picture.
    await page.locator('[data-player-tab="engage-ctas"]').click()
    await page.locator('[data-eg-cta-label]').fill('Read the docs')
    await page.locator('[data-eg-cta-url]').fill('https://example.com/docs')
    await page.locator('[data-eg-cta-add]').click()
    await page.locator('[data-engage-layer="cta"] [data-eg-cta-button]:not([hidden])').waitFor()
    // A scheduling-link preset from the integrations feature fills the text and the link's start, and checks the link.
    await page.locator('[data-eg-cta-preset] [data-eg-cta-preset-option="calendly"]').waitFor({ state: 'attached' })
    await page.locator('[data-eg-cta-preset]').selectOption('calendly')
    await expect(page.locator('[data-eg-cta-label]').inputValue()).resolves.toBe('Book a time')
    await expect(page.locator('[data-eg-cta-url]').inputValue()).resolves.toBe('https://calendly.com/')
    await page.locator('[data-eg-cta-add]').click()
    await expect.poll(() => page.locator('[data-engage-panel="ctas"] .eg-note').textContent()).toContain('booking page')
    await page.locator('[data-eg-cta-url]').fill('https://calendly.com/me/30min')
    await page.locator('[data-eg-cta-add]').click()
    await expect.poll(async () => (await (await fetch(`${base}/api/engage/rec/${ID}/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).ctas
      .some((c: { label: string; url: string }) => c.label === 'Book a time' && c.url === 'https://calendly.com/me/30min')).toBe(true)
    await page.locator('[data-player-tab="engage-comments"]').click()
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'engage-player-comments.png') })
    // Resolve the thread: it leaves the Open list.
    await thread.locator('[data-eg-resolve]').click()
    await panel.locator('[data-eg-empty]:not([hidden])').waitFor()
    await panel.locator('[data-eg-filter="all"]').click()
    await panel.locator('[data-eg-thread] [data-eg-resolved]:not([hidden])').waitFor()
    const state = await (await fetch(`${base}/api/engage/rec/${ID}/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()
    expect(state.comments).toHaveLength(2)
    expect(state.comments[0]).toMatchObject({ atMs: 12000, resolved: true })
    expect(state.reactions[0].kind).toBe('idea')
    expect(firstShift).toBeLessThan(0.01)
    console.log(`engage layout shift, player: ${firstShift.toFixed(4)}`)
    await page.locator('[data-player-tab="engage-insights"]').click()
    await page.locator('[data-engage-panel="insights"] [data-eg-heat="39"]').waitFor()
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'engage-player-insights.png') })
    await page.close()
  }, 300_000)

  it('draws the hub and notifications in their first frame', async () => {
    const hub = await open('#/insights', '[data-view="insights"] [data-eg-hub-chart]')
    const hubShift = await hub.shift()
    await hub.page.locator('[data-eg-hub-row]').first().waitFor()
    if (SHOTS) await hub.page.screenshot({ path: path.join(SHOTS, 'engage-hub.png') })
    await hub.page.close()
    // A viewer's comment makes a notification for the owner.
    const { EngageStore } = await import('../src/features/engage/store.js')
    const { handleEngage } = await import('../src/features/engage/handlers.js')
    const store = new EngageStore(app.features.library, app.features.dataDir)
    await handleEngage(store, { id: 'v-ann-1', name: 'Ann', owner: false }, ID, { method: 'POST', path: ['comments'], body: { text: 'Can you show the settings too?', atMs: 4000 } })
    const notes = await open('#/notifications', '[data-view="notifications"] [data-eg-notes]')
    const notesShift = await notes.shift()
    await notes.page.locator('[data-eg-note-kind="comment"]').waitFor()
    await notes.page.locator('[data-eg-note-reply]').first().click()
    await notes.page.locator('[data-eg-note-text]').fill('Yes, next take')
    await notes.page.locator('[data-eg-note-send]').click()
    await notes.page.waitForFunction(() => document.querySelector('[data-eg-note-send]') === null)
    if (SHOTS) await notes.page.screenshot({ path: path.join(SHOTS, 'engage-notifications.png') })
    const state = await (await fetch(`${base}/api/engage/rec/${ID}/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()
    expect(state.comments.some((c: { text: string; parentId?: string }) => c.text === 'Yes, next take' && c.parentId)).toBe(true)
    console.log(`engage layout shift, hub: ${hubShift.toFixed(4)}, notifications: ${notesShift.toFixed(4)}`)
    expect(hubShift).toBeLessThan(0.01)
    expect(notesShift).toBeLessThan(0.01)
    await notes.page.close()
  }, 300_000)
})

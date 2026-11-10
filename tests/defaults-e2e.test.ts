/**
 * Workspace defaults across features, in Chromium (R4-40): comments off, reactions off, transcripts hidden, downloads
 * off and a speed of 1.5 are set as the workspace defaults; then a new recording is saved and shared. Its share page
 * shows no comment box and dead reaction buttons, no transcript lines, no download button and starts at 1.5x; the
 * owner's player shows the same values in its Settings panel, and a recording saved before the change is unaffected.
 * Layout shift is measured on both pages and must be 0. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'e'.repeat(40)
const BEFORE = 'defaults-before-2026-11-10-abc123'
const AFTER = 'defaults-after-2026-11-10-abc123'
let app: App
let browser: Browser
let base: string
let shareBase: string
let dataDir: string
let demo: Record<string, unknown>

function request(url: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}
const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body)

async function save(id: string, title: string): Promise<void> {
  const dir = await app.features.library.prepare(id)
  await copyFile(path.join(ROOT, 'demos', 'self-tour', 'video.webm'), path.join(dir, 'video.webm'))
  await app.features.library.save({ ...demo, id, title, createdAt: new Date().toISOString() } as never)
  for (let i = 0; i < 100 && !(await owner(`/api/transcripts/${id}`)).body.transcript; i++) await new Promise((r) => setTimeout(r, 30))
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'engage-widgets.js'))) throw new Error('run npm run build first')
  demo = JSON.parse(await readFile(path.join(ROOT, 'demos', 'self-tour', 'recording.json'), 'utf8')) as Record<string, unknown>
  dataDir = await tempDir('formrec-defaults-e2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.body.listener.port}`
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
})
afterAll(async () => {
  await browser?.close()
  await runtimeFor(app.features).stop()
  await app?.close()
})

async function open(url: string, ready: string): Promise<{ page: Page; shift: () => Promise<number> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark', ignoreHTTPSErrors: true })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  await page.addInitScript(() => {
    ;(window as unknown as { __shift: number; __src: string[] }).__shift = 0
    ;(window as unknown as { __src: string[] }).__src = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources?: { node?: Element }[] }[]) {
        if (e.hadRecentInput) continue
        ;(window as unknown as { __shift: number }).__shift += e.value
        // Shifts of the page's own elements; Chromium's video controls live in a closed shadow root, so their
        // settling has no node (the player's video, as in the other player tests).
        const w = window as unknown as { __dom?: number }
        if ((e.sources ?? []).some((s) => s.node && s.node.nodeType === 1)) w.__dom = (w.__dom ?? 0) + e.value
        ;(window as unknown as { __src: string[] }).__src.push(`${e.value.toFixed(4)} ${(e.sources ?? []).map((s) => s.node?.nodeName + '.' + (s.node as HTMLElement | undefined)?.className).join(' | ')}`)
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  page.setDefaultTimeout(60_000)
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  await page.locator(ready).first().waitFor()
  return { page, shift: async () => { await page.waitForTimeout(2000); return page.evaluate(() => (window as unknown as { __shift: number }).__shift) } }
}

describe('workspace defaults reach a new recording, its share page and its player', () => {
  it('comments off, reactions off, transcript hidden, downloads off and 1.5x', async () => {
    expect((await owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })).status).toBe(200)
    await save(BEFORE, 'Saved before the change')
    expect((await owner('/api/workspace/policy', 'PATCH', {
      recordingDefaults: { comments: false, reactions: false, transcriptShown: false, download: false, speed: 1.5 },
    })).status).toBe(200)
    await save(AFTER, 'Saved after the change')
    const shareId = (await owner(`/api/share/recordings/${AFTER}`, 'PUT', { privacy: 'link' })).body.share.shareId as string
    const earlierId = (await owner(`/api/share/recordings/${BEFORE}`, 'PUT', { privacy: 'link' })).body.share.shareId as string

    const { page, shift } = await open(`${shareBase}/v/${shareId}`, '[data-engage="comments"] [data-eg-off]:not([hidden])')
    // No comment box, an explanation in its place; the reactions are there but cannot be pressed.
    await expect(page.locator('[data-engage="comments"] [data-eg-composer="root"]').isHidden()).resolves.toBe(true)
    await expect(page.locator('[data-engage="comments"] [data-eg-off]').textContent()).resolves.toContain('turned off')
    await page.locator('[data-engage="reactions"][data-eg-off]').waitFor({ state: 'attached' })
    const buttons = page.locator('[data-engage="reactions"] [data-eg-react]')
    expect(await buttons.count()).toBeGreaterThan(0)
    for (let i = 0; i < await buttons.count(); i++) await expect(buttons.nth(i).isDisabled()).resolves.toBe(true)
    // The transcript tab has no lines, there is no download button, and the speed is 1.5x.
    await expect(page.locator('[data-sv-page="transcript"] [data-sv-cue]').count()).resolves.toBe(0)
    await expect(page.locator('[data-sv-download]').isHidden()).resolves.toBe(true)
    await expect(page.locator('[data-sv-speed]').inputValue()).resolves.toBe('1.5')
    await expect(page.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).playbackRate)).resolves.toBe(1.5)
    const moved = await shift()
    expect([moved, await page.evaluate(() => (window as unknown as { __src: string[] }).__src)]).toEqual([0, []])
    await page.context().close()

    // The recording saved before the change keeps the old values: cues listed, comment box shown, speed 1.
    const earlier = await open(`${shareBase}/v/${earlierId}`, '[data-engage="comments"] [data-eg-composer="root"]')
    await expect(earlier.page.locator('[data-engage="comments"] [data-eg-composer="root"]').isVisible()).resolves.toBe(true)
    expect(await earlier.page.locator('[data-sv-page="transcript"] [data-sv-cue]').count()).toBeGreaterThan(0)
    await expect(earlier.page.locator('[data-sv-speed]').inputValue()).resolves.toBe('1')
    await earlier.page.context().close()

    // The owner's player shows the same settings for the new recording, without moving anything.
    const player = await open(`${base}/?token=${TOKEN}#/f/${AFTER}`, '[data-player-tab="workspace-video"]')
    await player.page.locator('[data-player-tab="workspace-video"]').click()
    const panel = player.page.locator('[data-ws-video]')
    await panel.locator('[data-ws-video-key="comments"]:not([disabled])').waitFor()
    for (const key of ['comments', 'reactions', 'transcriptShown', 'download']) await expect(panel.locator(`[data-ws-video-key="${key}"]`).isChecked()).resolves.toBe(false)
    for (const key of ['replies', 'notifyComments', 'transcript', 'gifThumbnail', 'stitch']) await expect(panel.locator(`[data-ws-video-key="${key}"]`).isChecked()).resolves.toBe(true)
    await expect(panel.locator('[data-ws-video-speed]').inputValue()).resolves.toBe('1.5')
    // A change here is this recording's own: the share page follows and the default stays.
    await panel.locator('[data-ws-video-key="comments"]').check()
    await expect.poll(async () => (await owner(`/api/workspace/recordings/${AFTER}/settings`)).body.comments).toBe(true)
    expect((await owner('/api/workspace/policy')).body.recordingDefaults.comments).toBe(false)
    await player.shift()
    const sources = await player.page.evaluate(() => (window as unknown as { __src: string[] }).__src)
    // Nothing of the page moves; a shift with no node can only be the video's own controls settling.
    expect([await player.page.evaluate(() => (window as unknown as { __dom?: number }).__dom ?? 0), sources.filter((s) => !/^\S+ (undefined\.undefined( \| )?)+$/.test(s))]).toEqual([0, []])
    await player.page.context().close()
  }, 240_000)

  it('Settings, Policies lists every default', async () => {
    const { page, shift } = await open(`${base}/?token=${TOKEN}#/`, '[data-tool="settings"]')
    await page.locator('[data-tool="settings"]').click()
    await page.locator('dialog[data-settings][open]').waitFor()
    await page.locator('[data-settings-tab="policies"]').click()
    await page.locator('[data-ws="policies"]').waitFor()
    const keys = ['comments', 'reactions', 'replies', 'notifyComments', 'transcript', 'transcriptShown', 'viewCounts', 'brandedPlayer', 'download', 'gifThumbnail', 'stitch', 'noiseFilter']
    for (const key of keys) await expect(page.locator(`[data-ws-default="${key}"]`).count()).resolves.toBe(1)
    await expect(page.locator('[data-ws-default-speed]').count()).resolves.toBe(1)
    await page.locator('[data-ws-default="comments"]').waitFor()
    await expect.poll(() => page.locator('[data-ws-default-speed]').inputValue()).toBe('1.5')
    expect(await shift()).toBe(0)
    await page.context().close()
  }, 120_000)
})

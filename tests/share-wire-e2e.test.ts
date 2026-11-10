/**
 * The share page wired to engage and to the embed SDK, in Chromium (0.4.0 fix items 2, 6 and 20): a viewer comments
 * and reacts on a real share page and the owner sees both in the player's Comments panel; CTAs come and go with the
 * playhead without moving anything; an /e/ player inside another site's page answers formrec-embed.js. Layout shift
 * is measured with the layout-shift observer at 4x CPU throttling. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import http from 'node:http'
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
const TOKEN = 'q'.repeat(40)
const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-share-shots')
const ID = 'wire-e2e-2026-11-10-abc123'
let app: App
let browser: Browser
let base: string
let shareBase: string
let host: http.Server | undefined

const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`

async function context(): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  return ctx
}

async function throttled(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  page.setDefaultTimeout(60_000)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

const shift = async (page: Page): Promise<number> => {
  await page.waitForTimeout(1500)
  return page.evaluate(() => (window as unknown as { __cls: number }).__cls)
}

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir('formrec-share-wire-e2e-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  await lib.prepare(ID)
  await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder(ID), 'video.webm'))
  await lib.save({ ...rec, id: ID, title: 'Wire tour', video: 'video.webm', createdAt: new Date().toISOString() })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  // The page's guests comment without signing in here; the sign-in rule is covered by viewer-auth-*.test.ts.
  await owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  host?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

describe('share page wired to engage and the embed SDK', () => {
  it('a viewer comments and reacts on the share page; the owner sees it in the Comments panel', async () => {
    const made = await owner(`/api/share/recordings/${ID}`, 'PUT', { privacy: 'link' })
    const id = made.share.shareId as string
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${shareBase}/v/${id}`)
    const comments = page.locator('[data-sv-comments]')
    await comments.locator('[data-eg-composer="root"] [data-eg-text]').waitFor()
    await page.locator('[data-sv-reactions] [data-eg-react="clap"]').waitFor()
    const first = await shift(page)
    console.log(`layout shift, share page with engage: ${first.toFixed(4)}`)
    expect(first).toBeLessThan(0.01)
    await page.locator('[data-sv-video]').evaluate((v: HTMLVideoElement) => { v.currentTime = 6 })
    await page.waitForTimeout(400)
    await comments.locator('[data-eg-composer="root"] [data-eg-text]').fill('Seen from the share page')
    await comments.locator('[data-eg-composer="root"] [data-eg-send]').click()
    await comments.locator('[data-eg-thread]').first().waitFor()
    await page.locator('[data-sv-reactions] [data-eg-react="clap"]').click()
    await page.waitForFunction(() => document.querySelector('[data-sv-reactions] [data-eg-react-count="clap"]')?.textContent === '1')
    await page.screenshot({ path: path.join(SHOTS, 'share-page-engage.png') })
    await ctx.close()

    const state = await owner(`/api/engage/rec/${ID}/state`)
    expect(state.comments).toHaveLength(1)
    expect(state.comments[0]).toMatchObject({ text: 'Seen from the share page', authorName: 'Guest' })
    expect(state.comments[0].atMs).toBeGreaterThanOrEqual(5500)
    expect(state.reactions[0]).toMatchObject({ kind: 'clap' })

    const ownerPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    ownerPage.setDefaultTimeout(60_000)
    await ownerPage.goto(`${base}/?token=${TOKEN}#/f/${ID}`, { waitUntil: 'domcontentloaded' })
    await ownerPage.locator('[data-player-tab="engage-comments"]').click()
    const panel = ownerPage.locator('[data-engage-panel="comments"]')
    const thread = panel.locator('[data-eg-thread]').first()
    await thread.waitFor()
    expect(await thread.locator('[data-eg-body]').first().textContent()).toContain('Seen from the share page')
    await ownerPage.locator('[data-eg-react-count="clap"]').first().waitFor()
    await ownerPage.screenshot({ path: path.join(SHOTS, 'share-owner-comments.png') })
    await ownerPage.close()
  }, 300_000)

  it('CTAs show on the playhead (whole, window, end) without moving the page', async () => {
    const add = (body: unknown) => owner(`/api/engage/rec/${ID}/ctas`, 'POST', body)
    await add({ label: 'Always here', url: 'https://example.com/a' })
    await add({ label: 'From 5 to 8', url: 'https://example.com/w', show: 'window', startMs: 5000, endMs: 8000 })
    await add({ label: 'At the end', url: 'https://example.com/e', show: 'end' })
    await add({ label: 'Not yet', url: 'https://example.com/n', enabled: false })
    const id = (await owner(`/api/share/recordings/${ID}`)).share.shareId as string
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${shareBase}/v/${id}`)
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).readyState >= 1)
    const off = () => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-sv-cta]')).map((a) => a.hasAttribute('data-sv-cta-off')))
    expect(await page.locator('[data-sv-cta]').count()).toBe(3)
    expect(await off()).toEqual([false, true, true])
    const box = await page.locator('[data-sv-cta="1"]').boundingBox()
    await page.locator('[data-sv-video]').evaluate((v: HTMLVideoElement) => { v.currentTime = 6 })
    await page.waitForFunction(() => !document.querySelector('[data-sv-cta="1"]')!.hasAttribute('data-sv-cta-off'))
    expect(await off()).toEqual([false, false, true])
    expect(await page.locator('[data-sv-cta="1"]').boundingBox()).toEqual(box)
    await page.locator('[data-sv-video]').evaluate((v: HTMLVideoElement) => { v.currentTime = Math.max(0, v.duration - 1) })
    await page.waitForFunction(() => !document.querySelector('[data-sv-cta="2"]')!.hasAttribute('data-sv-cta-off'))
    expect(await off()).toEqual([false, true, false])
    const moved = await shift(page)
    console.log(`layout shift, share page CTAs on the playhead: ${moved.toFixed(4)}`)
    expect(moved).toBeLessThan(0.01)
    await ctx.close()
  }, 120_000)

  it('an /e/ player on another site answers formrec-embed.js, and only its parent', async () => {
    const id = (await owner(`/api/share/recordings/${ID}`)).share.shareId as string
    const sdk = await readFile(path.join(WEB, 'formrec-embed.js'), 'utf8')
    host = http.createServer((req, res) => {
      if (req.url === '/formrec-embed.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(sdk)
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><body><div id="demo" style="width:640px"></div><script src="/formrec-embed.js"></script>
<script>
window.__events = []
window.player = FormRec.embed(document.getElementById('demo'), { url: '${shareBase}/v/${id}', embedUrl: '${shareBase}/e/${id}?muted=1' })
window.player.on('*', (e) => window.__events.push(e))
</script></body>`)
    })
    await new Promise<void>((r) => host!.listen(0, '127.0.0.1', r))
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`http://127.0.0.1:${(host.address() as AddressInfo).port}/`)
    type Ev = { event: string; ms: number }
    const events = () => page.evaluate(() => (window as unknown as { __events: Ev[] }).__events)
    await page.waitForFunction(() => (window as unknown as { __events: Ev[] }).__events.some((e) => e.event === 'ready'), undefined, { timeout: 60_000 })
    await page.evaluate(() => { const p = (window as unknown as { player: { seek(ms: number): void; play(): void } }).player; p.seek(5000); p.play() })
    await page.waitForFunction(() => (window as unknown as { __events: Ev[] }).__events.some((e) => e.event === 'timeupdate' && e.ms >= 5000), undefined, { timeout: 60_000 })
    expect((await events()).map((e) => e.event)).toEqual(expect.arrayContaining(['ready', 'seeked', 'play', 'timeupdate']))
    await page.evaluate(() => (window as unknown as { player: { pause(): void } }).player.pause())
    await page.waitForFunction(() => (window as unknown as { __events: Ev[] }).__events.some((e) => e.event === 'pause'))
    // A message from a window that is not the player's parent is ignored.
    const frame = page.frames().find((f) => f.url().includes(`/e/${id}`))!
    const before = await frame.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime)
    await frame.evaluate(() => window.postMessage({ source: 'formrec-embed', command: 'seek', ms: 1000 }, '*'))
    await page.waitForTimeout(500)
    expect(await frame.evaluate(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime)).toBeCloseTo(before, 1)
    await page.screenshot({ path: path.join(SHOTS, 'share-embed-sdk.png') })
    await ctx.close()
  }, 180_000)
})

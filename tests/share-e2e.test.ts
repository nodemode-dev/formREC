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
import { readEvents } from '../src/features/share/store.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'v'.repeat(40)
const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-share-shots')
let app: App
let browser: Browser
let base: string
let shareBase: string
let staticServer: http.Server | undefined

/** Layout shifts are summed from the first frame, as Chromium reports them. */
const CLS = `window.__cls = 0; window.__clsDom = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__clsDom += e.value } }).observe({ type: 'layout-shift', buffered: true })`

async function context(): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  return ctx
}

async function throttled(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

/** Shifts of page elements only: the core player's native media controls (UA shadow DOM, no node) are left out. */
async function clsDom(page: Page): Promise<{ all: number; dom: number }> {
  await page.waitForTimeout(600)
  return page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } })
}

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir('formrec-share-e2e-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  await lib.prepare('tour')
  await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder('tour'), 'video.webm'))
  await lib.save({ ...rec, id: 'tour', video: 'video.webm' })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 }, branding: { name: 'Demo team' } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  staticServer?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

describe('share page in Chromium', () => {
  it('plays at the creator speed with shortcuts, chapters, transcript, theatre and watch later', async () => {
    const made = await owner('/api/share/recordings/tour', 'PUT', { privacy: 'link', speed: 1.5 })
    const id = made.share.shareId
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${shareBase}/v/${id}?t=4s`)
    const video = page.locator('[data-sv-video]')
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).readyState >= 1)
    const shift = await clsDom(page)
    console.log(`layout shift: share page ${shift.dom} (all sources ${shift.all})`)
    expect(shift.dom).toBe(0)
    expect(shift.all).toBeLessThan(0.001)
    await page.screenshot({ path: path.join(SHOTS, 'share-page.png') })
    expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1.5)
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThanOrEqual(3.9)
    await page.locator('body').press('k')
    await page.waitForFunction(() => !(document.querySelector('[data-sv-video]') as HTMLVideoElement).paused)
    await page.locator('body').press('k')
    const before = await video.evaluate((v: HTMLVideoElement) => v.currentTime)
    await page.locator('body').press('l')
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(before + 5)
    await page.locator('[data-pc-speed]').selectOption('2')
    expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(2)
    await page.locator('[data-sv-chapter="1"]').click()
    const chapterStart = made.share && (await owner('/api/recordings/tour')).chapters[1].startMs / 1000
    expect(Math.abs(await video.evaluate((v: HTMLVideoElement) => v.currentTime) - chapterStart)).toBeLessThan(1.5)
    await page.locator('[data-sv-tab="transcript"]').click()
    expect(await page.locator('[data-sv-page="transcript"] [data-sv-cue]').count()).toBeGreaterThan(0)
    await page.locator('[data-sv-cc]').click()
    expect(await page.locator('[data-sv-cc]').getAttribute('aria-pressed')).toBe('false')
    await page.locator('body').press('t')
    expect(await page.locator('[data-share-view]').getAttribute('class')).toContain('is-theatre')
    await page.screenshot({ path: path.join(SHOTS, 'share-page-theatre.png') })
    await page.locator('body').press('t')
    expect(await page.locator('[data-pc-pip]').isEnabled()).toBe(true)
    await page.locator('[data-sv-later]').click()
    expect(await page.locator('[data-sv-later]').getAttribute('aria-pressed')).toBe('true')
    const later = await page.evaluate(() => JSON.parse(localStorage.getItem('formrec.share.later') ?? '[]'))
    expect(later[0].url).toBe(`${shareBase}/v/${id}`)
    await page.goto(`${shareBase}/`)
    expect(await page.locator('[data-sv-later-item]').count()).toBe(1)
    expect(await page.locator('[data-sv-remind]').getAttribute('download')).toBe('watch-later.ics')
    const events = await readEvents(app.features.library, 'tour')
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['view', 'play', 'speed']))
    await ctx.close()
  }, 120_000)

  it('the embed honours autoplay, muted and hide_title', async () => {
    const id = (await owner('/api/share/recordings/tour')).share.shareId
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${shareBase}/e/${id}?autoplay=1&muted=1&hide_title=1&speed=1.2`)
    await page.waitForFunction(() => !(document.querySelector('[data-sv-video]') as HTMLVideoElement).paused)
    expect(await page.locator('[data-sv-video]').evaluate((v: HTMLVideoElement) => [v.muted, v.playbackRate])).toEqual([true, 1.2])
    expect(await page.locator('[data-sv-head]').count()).toBe(0)
    const embed = await clsDom(page)
    console.log(`layout shift: embed ${embed.dom} (all sources ${embed.all})`)
    expect(embed.dom).toBe(0)
    expect(embed.all).toBeLessThan(0.001)
    await page.setViewportSize({ width: 640, height: 400 })
    await page.screenshot({ path: path.join(SHOTS, 'share-embed.png') })
    await ctx.close()
  }, 60_000)

  it('a password share unlocks in the page', async () => {
    const id = (await owner('/api/share/recordings/tour', 'PUT', { privacy: 'password', password: 'letmein' })).share.shareId
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${shareBase}/v/${id}`)
    const gate = await clsDom(page)
    console.log(`layout shift: gate ${gate.dom} (all sources ${gate.all})`)
    expect(gate.all).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'share-gate.png') })
    await page.locator('[data-sv-input="password"]').fill('nope')
    await page.locator('[data-sv-form="password"] button[type="submit"]').click()
    await page.waitForFunction(() => (document.querySelector('[data-sv-note]')?.textContent ?? '').length > 0)
    await page.locator('[data-sv-input="password"]').fill('letmein')
    await Promise.all([page.waitForNavigation(), page.locator('[data-sv-form="password"] button[type="submit"]').click()])
    await page.locator('[data-sv-video]').waitFor()
    await owner('/api/share/recordings/tour', 'PUT', { privacy: 'link' })
    await ctx.close()
  }, 60_000)

  it('an encrypted export opens with the right password only', async () => {
    const out = await owner('/api/share/recordings/tour/export', 'POST', { password: 'hunter22' })
    expect(out.encrypted).toBe(true)
    const files = new Set<string>(out.files)
    staticServer = http.createServer((req, res) => {
      const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice(1)) || 'index.html'
      if (!files.has(rel)) return void res.writeHead(404).end()
      const type = rel.endsWith('.html') ? 'text/html' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : 'application/octet-stream'
      void readFile(path.join(out.folder, rel)).then((b) => res.writeHead(200, { 'Content-Type': type }).end(b))
    })
    await new Promise<void>((r) => staticServer!.listen(0, '127.0.0.1', r))
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`http://127.0.0.1:${(staticServer.address() as AddressInfo).port}/`)
    expect(await page.locator('[data-sv-gate="encrypted"]').isVisible()).toBe(true)
    expect(await page.locator('[data-share-view]').isVisible()).toBe(false)
    await page.locator('[data-sv-input="password"]').fill('wrong one')
    await page.locator('[data-sv-form="decrypt"] button[type="submit"]').click()
    await page.waitForFunction(() => /not right/.test(document.querySelector('[data-sv-note]')?.textContent ?? ''), undefined, { timeout: 30_000 })
    expect(await page.locator('[data-share-view]').isVisible()).toBe(false)
    await page.locator('[data-sv-input="password"]').fill('hunter22')
    await page.locator('[data-sv-form="decrypt"] button[type="submit"]').click()
    await page.locator('[data-share-view]').waitFor({ state: 'visible', timeout: 60_000 })
    expect(await page.locator('[data-sv-title]').textContent()).toBe(JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8')).title)
    await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).readyState >= 1, undefined, { timeout: 30_000 })
    expect(await page.locator('[data-sv-video]').evaluate((v: HTMLVideoElement) => v.src.startsWith('blob:'))).toBe(true)
    expect(await page.locator('[data-sv-chapter]').count()).toBeGreaterThan(0)
    await page.screenshot({ path: path.join(SHOTS, 'share-export-decrypted.png') })
    await ctx.close()
  }, 120_000)

  it('the owner side: Share modal, Settings Sharing and the Shared list, without layout shift', async () => {
    const ctx = await context()
    const page = await throttled(ctx)
    await page.goto(`${base}/?token=${TOKEN}#/f/tour`)
    await page.locator('[data-share-open]').waitFor()
    const player = await clsDom(page)
    expect(player.dom).toBe(0)
    const playerShift = `${player.dom} (all sources ${player.all})`
    await page.locator('[data-share-open]').click()
    await page.locator('[data-share-modal]').waitFor({ state: 'visible' })
    await page.waitForFunction(() => ((document.querySelector('[data-share-link]') as HTMLInputElement)?.value ?? '').includes('/v/'))
    expect(await page.locator('[data-share-embed]').inputValue()).toContain('/e/')
    // The social buttons carry the links integrations' one module builds (links.ts outgoingLinks), for the link shown.
    await page.waitForFunction(() => document.querySelector('[data-share-social-link="x"]')?.getAttribute('href') !== '#')
    const shown = await page.locator('[data-share-link]').inputValue()
    const owned = (await owner(`/api/integrations/targets/tour?link=${encodeURIComponent(shown)}`)).links as { id: string; href: string }[]
    expect(await page.$$eval('[data-share-social-link]', (as) => as.map((a) => [a.getAttribute('data-share-social-link'), a.getAttribute('href')]))).toEqual(owned.map((l) => [l.id, l.href]))
    await page.screenshot({ path: path.join(SHOTS, 'owner-share-modal.png') })
    await page.locator('[data-share-close]').click()
    await page.goto(`${base}/#/shared`)
    await page.locator('[data-shared-row="tour"]').waitFor()
    const shared = await clsDom(page)
    expect(shared.dom).toBe(0)
    const sharedShift = `${shared.dom} (all sources ${shared.all})`
    await page.screenshot({ path: path.join(SHOTS, 'owner-shared-list.png') })
    await page.locator('[data-shared-settings]').click()
    await page.locator('[data-settings-page="sharing"]').waitFor()
    await page.waitForFunction(() => (document.querySelector('[data-share-listener-state]')?.textContent ?? '').startsWith('On'))
    await page.screenshot({ path: path.join(SHOTS, 'owner-settings-sharing.png') })
    console.log(`layout shift: player ${playerShift}, shared ${sharedShift}`)
    await ctx.close()
  }, 120_000)
})

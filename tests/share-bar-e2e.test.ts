/**
 * The share page's control bar is the app player's own (web/src/player-controls.ts, served by name from share's fixed
 * list), checked in Chromium and Firefox at the owner's window (1190 by 628) and at 1440 by 900, on /v/ and /e/ (and
 * /e/ inside an iframe the size of an embed): the picture and the bar whole inside the viewport, captions low on the
 * picture, the keys working, and nothing moving while it plays, seeks, hovers, turns captions off and on and goes full
 * screen and back.
 *
 * Movement is measured two ways. Chromium: the Layout Instability API from the first frame at 4x CPU throttling (CDP),
 * every shift counted, including the ones within 500 ms of a key press that the browser's own score leaves out.
 * Both browsers: the boxes of the page's elements and the bar's controls sampled on every animation frame from the
 * first one and compared (Firefox has no Layout Instability API and Playwright cannot throttle it, so Firefox is
 * measured by those boxes alone, without CPU throttling). Needs `npm run build`; the Firefox half skips when
 * Playwright's Firefox is not installed. FORMREC_SHOTS=<dir> also saves screenshots there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, firefox, type Browser, type BrowserType, type Frame, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const DEMO = path.join(ROOT, 'demos', 'self-tour')
const TOKEN = 'b'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let base: string
let shareBase: string
let shareId: string
const browsers: Partial<Record<'chromium' | 'firefox', Browser>> = {}

const installed = (engine: BrowserType): boolean => { try { return existsSync(engine.executablePath()) } catch { return false } }
const FIREFOX = installed(firefox)
if (!FIREFOX) console.warn('share-bar-e2e: Firefox skipped, Playwright\'s Firefox is not installed (npx playwright install firefox)')

const owner = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'player-controls.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-share-bar-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const rec = JSON.parse(await readFile(path.join(DEMO, 'recording.json'), 'utf8'))
  const lib = app.features.library
  await lib.prepare('tour')
  await copyFile(path.join(DEMO, 'video.webm'), path.join(lib.folder('tour'), 'video.webm'))
  await copyFile(path.join(DEMO, 'captions.vtt'), path.join(lib.folder('tour'), 'captions.vtt'))
  await lib.save({ ...rec, id: 'tour', video: 'video.webm' })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 }, branding: { name: 'Demo team' } })
  shareBase = `https://127.0.0.1:${on.listener.port}`
  shareId = (await owner('/api/share/recordings/tour', 'PUT', { privacy: 'link', message: 'A note from the person who shared this.' })).share.shareId
  browsers.chromium = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  if (FIREFOX) browsers.firefox = await firefox.launch({ firefoxUserPrefs: { 'media.autoplay.default': 0 } })
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
}, 120_000)
afterAll(async () => {
  await browsers.chromium?.close()
  await browsers.firefox?.close()
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

/** Installed before any page script: the shifts the browser reports, and the boxes sampled on every frame. */
const WATCH = `
(() => {
  const w = window
  w.__cls = 0; w.__shifts = []; w.__samples = []
  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes && PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
    // Every shift is kept with its time and whether all its sources are the frame (or inside it); cls() below leaves out
    // the ones of the frame that goes full screen around a fullscreenchange, which necessarily resizes to the screen.
    w.__raw = []; w.__fsTimes = []
    // The time of the frame's first paint (Paint Timing). Chromium lays a document out and runs its pre-paint pass, which
    // is where shifts are measured, before the render-blocking stylesheets are parsed and before anything is painted (a
    // trace shows Layout of the unstyled page, then ParseAuthorStyleSheet, then the styled Layout and the first Paint).
    // The styled layout is then reported as a shift of <body> (about 0.025) against a layout no frame ever showed, in the
    // frame that makes the first paint or just before it, so a shift timed at or before the first paint moved nothing a
    // viewer saw. A requestAnimationFrame callback is no marker: it runs before that frame and was seen to run first.
    w.__first = Infinity
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === 'first-paint') w.__first = e.startTime }).observe({ type: 'paint', buffered: true })
    document.addEventListener('fullscreenchange', () => { w.__fsTimes.push(performance.now()) })
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.sources || !e.sources.some((s) => s.node && s.node.nodeType === 1)) continue
        const inFrame = e.sources.every((s) => s.node && s.node.nodeType === 1 && s.node.closest && s.node.closest('[data-sv-frame]'))
        w.__raw.push({ value: e.value, t: e.startTime, inFrame, desc: e.sources.map((s) => (s.node && s.node.nodeType === 1 ? s.node.tagName + '.' + s.node.className : '?')).join(',') })
      }
    }).observe({ type: 'layout-shift', buffered: true })
  }
  const TRACK = { head: '[data-sv-head]', message: '[data-sv-message]', frame: '[data-sv-frame]', stage: '[data-sv-stage]', video: '[data-sv-video]', bar: '[data-sv-bar]',
    play: '[data-pc-play]', clock: '[data-pc-clock]', seek: '[data-pc-seek]', mute: '[data-pc-mute]', speed: '[data-pc-speed]', cc: '[data-sv-cc]', full: '[data-pc-full]',
    side: '[data-sv-side]', summary: '[data-sv-summary]', ctas: '[data-sv-ctas]', reactions: '[data-sv-reactions]', comments: '[data-sv-comments]' }
  const tick = () => {
    if (!document.fullscreenElement) {
      const s = {}
      for (const [k, sel] of Object.entries(TRACK)) {
        const el = document.querySelector(sel)
        if (!el || el.hidden) continue
        const r = el.getBoundingClientRect()
        s[k] = [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100)
      }
      w.__samples.push(s)
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})()
`

async function open(engine: 'chromium' | 'firefox', size: { width: number; height: number }, url: string, throttle: boolean): Promise<Page> {
  const context = await browsers[engine]!.newContext({ viewport: size, deviceScaleFactor: 1, ignoreHTTPSErrors: true })
  await context.addInitScript(WATCH)
  const page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { throw e })
  if (throttle && engine === 'chromium') {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  }
  await page.goto(url)
  return page
}

const FRAME_KEYS = 'in the first frame'
/** Every tracked box held still across all the frames sampled; returns what moved, if anything. */
async function moved(f: Frame): Promise<string[]> {
  return f.evaluate(() => {
    const samples = (window as unknown as { __samples: Record<string, number[]>[] }).__samples
    const out: string[] = []
    const keys = new Set(samples.flatMap((s) => Object.keys(s)))
    for (const k of keys) {
      const seen = samples.filter((s) => s[k]).map((s) => s[k]!)
      const first = seen[0]!
      const bad = seen.find((r) => r.some((n, i) => Math.abs(n - first[i]!) > 0.01))
      if (bad) out.push(`${k}: ${JSON.stringify(first)} -> ${JSON.stringify(bad)}`)
    }
    return out
  })
}
const cls = (f: Frame) => f.evaluate(() => {
  const w = window as unknown as { __raw?: { value: number; t: number; inFrame: boolean; desc: string }[]; __fsTimes?: number[]; __first?: number }
  const fs = w.__fsTimes ?? []
  if (w.__first === undefined || !Number.isFinite(w.__first)) throw new Error('the frame reported no first paint')
  const counted = (w.__raw ?? []).filter((e) => e.t > w.__first! && !(e.inFrame && fs.some((t) => e.t > t - 800 && e.t < t + 1500)))
  return { value: counted.reduce((n, e) => n + e.value, 0), shifts: counted.map((e) => e.desc) }
})
const rect = (f: Frame, sel: string) => f.evaluate((s) => {
  const el = document.querySelector(s)
  if (!el) return null
  const b = el.getBoundingClientRect()
  return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom }
}, sel)
const video = (f: Frame) => f.evaluate(() => {
  const v = document.querySelector('[data-sv-video]') as HTMLVideoElement
  return { t: v.currentTime, paused: v.paused, muted: v.muted, rate: v.playbackRate, volume: v.volume, d: v.duration }
})
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }) }

const ENGINES = (['chromium', 'firefox'] as const).filter((e) => e === 'chromium' || FIREFOX)
const SIZES = [{ width: 1190, height: 628 }, { width: 1440, height: 900 }]
const PAGES = [{ name: '/v/', path: () => `/v/${shareId}` }, { name: '/e/', path: () => `/e/${shareId}` }, { name: '/v/?embed=1', path: () => `/v/${shareId}?embed=1` }]

async function ready(f: Frame): Promise<void> {
  await f.waitForSelector('[data-pc-seek]')
  await f.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).readyState >= 2)
  await f.waitForSelector('[data-sv-cue-box]', { state: 'attached' })
}

describe.each(ENGINES)('the share page in %s', { timeout: 300_000 }, (engine) => {
  describe.each(SIZES)('at $width by $height', (size) => {
    it.each(PAGES)('$name: whole picture and bar in the viewport, low captions, keys, and nothing moves', async (kind) => {
      const throttle = engine === 'chromium'
      const page = await open(engine, size, `${shareBase}${kind.path()}`, throttle)
      const f = page.mainFrame()
      await ready(f)
      await page.waitForTimeout(600)
      // Chromium: the shifts it has reported so far must be none, said at each step so a failure names the step.
      const stable = async (step: string): Promise<void> => {
        if (engine !== 'chromium') return
        const c = await cls(f)
        expect(c.value, `${step}: ${c.shifts.join(' | ')}`).toBe(0)
      }
      await stable('load')

      // The bar is the app player's: its controls are there, drawn into the element the server rendered.
      expect(await page.locator('[data-sv-bar][data-player-controls] [data-pc-play]').count()).toBe(1)
      expect(await page.locator('[data-sv-bar] [data-pc-seek]').getAttribute('role')).toBe('slider')
      expect(await page.locator('[data-sv-video]').getAttribute('controls')).toBeNull()

      // Picture and bar wholly inside the viewport; the picture inside its box; the bar as wide as the picture's frame.
      const b = { stage: (await rect(f, '[data-sv-stage]'))!, bar: (await rect(f, '[data-sv-bar]'))!, video: (await rect(f, '[data-sv-video]'))! }
      expect(b.stage.y).toBeGreaterThanOrEqual(0)
      expect(b.bar.bottom).toBeLessThanOrEqual(size.height + 0.5)
      expect(b.stage.right).toBeLessThanOrEqual(size.width + 0.5)
      expect(b.bar.right).toBeLessThanOrEqual(size.width + 0.5)
      expect(b.bar.y).toBeGreaterThan(b.stage.bottom - 0.5)
      expect(Math.abs(b.bar.w - b.stage.w)).toBeLessThan(2)
      expect(b.video.bottom).toBeLessThanOrEqual(b.stage.bottom + 1)
      expect(b.stage.w / b.stage.h).toBeCloseTo(16 / 9, 1)

      // Play by the bar; the captions come up low on the picture.
      await page.locator('[data-pc-play]').click()
      await page.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime > 0.5)
      await page.waitForFunction(() => (document.querySelector('[data-sv-cue-box]') as HTMLElement).textContent!.trim().length > 0, undefined, { timeout: 90_000 })
      const cue = (await rect(f, '[data-sv-cue-box]'))!
      const stage = (await rect(f, '[data-sv-stage]'))!
      expect(cue.y).toBeGreaterThanOrEqual(stage.y)
      expect(cue.bottom).toBeLessThanOrEqual(stage.bottom + 0.5)
      expect((cue.y + cue.h / 2 - stage.y) / stage.h).toBeGreaterThan(0.8)
      await shot(page, `share-${engine}-${size.width}x${size.height}-${kind.name.replace(/\W/g, '')}`)
      await stable('play and captions')

      // Hover and click the scrubber.
      const seek = (await page.locator('[data-pc-seek]').boundingBox())!
      await page.mouse.move(seek.x + seek.width * 0.2, seek.y + seek.height / 2)
      await page.mouse.move(seek.x + seek.width * 0.8, seek.y + seek.height / 2, { steps: 8 })
      await page.waitForTimeout(200)
      expect(await page.locator('[data-pc-seek]').evaluate((e) => e.classList.contains('is-hover'))).toBe(true)
      await page.mouse.click(seek.x + seek.width * 0.5, seek.y + seek.height / 2)
      await page.waitForTimeout(400)
      const mid = await video(f)
      expect(mid.t / mid.d).toBeGreaterThan(0.4)
      expect(mid.t / mid.d).toBeLessThan(0.62)
      await stable('hover and seek')

      // Keys: the app player's, on the share page.
      await page.mouse.move(size.width / 2, 2)
      const key = async (k: string): Promise<void> => { await page.keyboard.press(k); await page.waitForTimeout(250) }
      // A key toggles the play state; the check waits on the state it asked for, not on a fixed pause after the key.
      // A timeout says what the player was doing, so a failure on a slow machine names its cause.
      const paused = (want: boolean): Promise<unknown> => f.waitForFunction((w) => (document.querySelector('[data-sv-video]') as HTMLVideoElement).paused === w, want, { timeout: 10_000 })
        .catch(async (error: unknown) => {
          const state = await f.evaluate(() => {
            const v = document.querySelector('[data-sv-video]') as HTMLVideoElement
            const a = document.activeElement
            return { paused: v.paused, ended: v.ended, t: v.currentTime, d: v.duration, readyState: v.readyState, networkState: v.networkState, error: v.error?.code ?? null, src: v.currentSrc.replace(/^.*\/media\//, 'media/'), height: v.dataset['svHeight'] ?? null, playError: document.querySelector('[data-pc-frame]')?.getAttribute('data-play-error') ?? null, active: a ? `${a.tagName.toLowerCase()}${a.getAttribute('data-pc-seek') !== null ? '[data-pc-seek]' : ''}` : null }
          })
          throw new Error(`the video did not become ${want ? 'paused' : 'playing'}: ${JSON.stringify(state)}`, { cause: error })
        })
      await key('k')
      await paused(true)
      expect((await video(f)).paused).toBe(true)
      await key('k')
      await paused(false)
      expect((await video(f)).paused).toBe(false)
      await key('k')
      await paused(true)
      const before = (await video(f)).t
      await key('l')
      expect((await video(f)).t).toBeGreaterThan(before + 5)
      await key('j')
      expect(Math.abs((await video(f)).t - before)).toBeLessThan(1.5)
      await key('m')
      expect((await video(f)).muted).toBe(true)
      expect(await page.locator('[data-pc-frame]').getAttribute('data-muted')).toBe('')
      await key('m')
      expect((await video(f)).muted).toBe(false)
      await key('>')
      expect((await video(f)).rate).toBe(1.2)
      expect(await page.locator('[data-pc-speed]').inputValue()).toBe('1.2')
      await key('<')
      expect((await video(f)).rate).toBe(1)
      await page.locator('[data-pc-speed]').selectOption('1.5')
      expect((await video(f)).rate).toBe(1.5)
      await page.locator('[data-pc-speed]').selectOption('1')
      // Captions off and on, by key and by the button.
      await key('c')
      expect(await page.locator('[data-sv-cc]').getAttribute('aria-pressed')).toBe('false')
      expect(((await page.locator('[data-sv-cue-box]').textContent()) ?? '').trim()).toBe('')
      await page.locator('[data-sv-cc]').click()
      expect(await page.locator('[data-sv-cc]').getAttribute('aria-pressed')).toBe('true')
      await key('c')
      await key('c')
      await stable('keys and captions on and off')
      // Full screen: the frame, picture and bar, then back.
      await key('f')
      const full = await f.evaluate(() => document.fullscreenElement?.getAttribute('data-sv-frame') ?? null).catch(() => null)
      if (full === null) console.warn(`share-bar-e2e: ${engine} did not enter full screen by key in this headless run`)
      else {
        expect(full).toBe('')
        expect(await page.locator('[data-pc-frame]').getAttribute('data-full')).toBe('')
        const inFull = (await rect(f, '[data-sv-bar]'))!
        const screen = await f.evaluate(() => ({ w: innerWidth, h: innerHeight }))
        expect(inFull.bottom).toBeLessThanOrEqual(screen.h + 0.5)
        expect(inFull.right).toBeLessThanOrEqual(screen.w + 0.5)
        expect(inFull.y).toBeGreaterThan(screen.h / 2)
        await shot(page, `share-${engine}-${size.width}x${size.height}-${kind.name.replace(/\W/g, '')}-full`)
        await stable('full screen')
        await key('f')
        expect(await f.evaluate(() => document.fullscreenElement === null)).toBe(true)
        await stable('leaving full screen')
      }
      await key('k')
      await page.waitForTimeout(500)

      // Nothing moved: every box held still on every frame from the first, and no shift the browser reported.
      expect(await moved(f), FRAME_KEYS).toEqual([])
      if (engine === 'chromium') {
        const c = await cls(f)
        if (c.value > 0) console.log('layout shifts:', c.shifts)
        expect(c.value).toBe(0)
      }
      // Theatre mode (a page option the bar does not have) changes the page's layout on purpose: t toggles it on /v/.
      if (kind.name === '/v/') {
        await key('t')
        expect(await page.locator('[data-share-view]').getAttribute('class')).toContain('is-theatre')
        const wide = (await rect(f, '[data-sv-bar]'))!
        expect(wide.bottom).toBeLessThanOrEqual(size.height + 0.5)
        await key('t')
        expect(await page.locator('[data-share-view]').getAttribute('class')).not.toContain('is-theatre')
      }
      await page.context().close()
    })
  })

  it('/e/ inside an embed-sized iframe: picture and bar whole inside the iframe, and nothing moves', async () => {
    // The embed script's iframe on someone else's page: the oEmbed size, 640 wide and 16:9 high, with the title hidden.
    const host = `${shareBase}/embedding-page`
    const context = await browsers[engine]!.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true })
    await context.addInitScript(WATCH)
    await context.route(host, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><iframe id="e" width="640" height="360" style="border:0" src="${shareBase}/e/${shareId}?hide_title=1"></iframe>` }))
    const page = await context.newPage()
    page.setDefaultTimeout(60_000)
    if (engine === 'chromium') await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(host)
    const frame = await (async () => {
      for (let i = 0; i < 100; i++) {
        const f = page.frames().find((x) => x.url().includes('/e/'))
        if (f) return f
        await page.waitForTimeout(200)
      }
      throw new Error(`the embed did not load: ${page.frames().map((x) => x.url()).join(' ')}`)
    })()
    await ready(frame)
    await page.waitForTimeout(600)
    const b = { stage: (await rect(frame, '[data-sv-stage]'))!, bar: (await rect(frame, '[data-sv-bar]'))! }
    expect(b.stage.y).toBeGreaterThanOrEqual(0)
    expect(b.bar.bottom).toBeLessThanOrEqual(360.5)
    expect(b.stage.right).toBeLessThanOrEqual(640.5)
    await frame.locator('[data-pc-play]').click()
    await frame.waitForFunction(() => (document.querySelector('[data-sv-video]') as HTMLVideoElement).currentTime > 0.5)
    await page.keyboard.press('k')
    await page.waitForTimeout(500)
    expect(await moved(frame)).toEqual([])
    if (engine === 'chromium') expect((await cls(frame)).value).toBe(0)
    await page.context().close()
  })
})

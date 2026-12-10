/**
 * The desktop feature (FormRec 0.4.0): its server routes with a temp data folder, its client logic,
 * its MCP tool, and the floating windows' pages in Chromium with the Tauri IPC stood in by a recorder. The Rust side
 * (shortcuts, tray, windows, click hook, CLI passthrough) is tested by `cargo test` in src-tauri. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { feature } from '../src/features/desktop/index.js'
import { DEFAULT_SHORTCUTS, defaultSettings } from '../src/features/desktop/schema.js'
import { Library } from '../src/store/library.js'
import { TakeClock, normalizeShortcut, readResolved, shownElapsed, timer, isControl } from '../web/src/desktop-logic.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = path.resolve(import.meta.dirname, '..', '.formrec-test', 'desktop')
const TOKEN = 'd'.repeat(40)
let app: App
let dataDir: string
let base: string
let browser: Browser

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json() }
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'desktop-controls.js'))) throw new Error('run npm run build first')
  dataDir = await tempDir('formrec-desktop-feature-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
  await mkdir(SHOTS, { recursive: true })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('desktop routes', () => {
  it('needs the token', async () => {
    const res = await fetch(`${base}/api/desktop/settings`)
    expect(res.status).toBe(401)
  })

  it('gives defaults, saves valid settings and refuses bad shortcuts', async () => {
    const first = await call('/api/desktop/settings')
    expect(first.json).toEqual(defaultSettings())
    expect(first.json.shortcuts).toEqual(DEFAULT_SHORTCUTS)
    const saved = await call('/api/desktop/settings', 'PUT', { ...first.json, bubble: false, display: 'DP-1', shortcuts: { ...DEFAULT_SHORTCUTS, draw: 'Ctrl+Shift+D' } })
    expect(saved.status).toBe(200)
    expect((await call('/api/desktop/settings')).json).toMatchObject({ bubble: false, display: 'DP-1', shortcuts: { draw: 'Ctrl+Shift+D' } })
    expect((await call('/api/desktop/settings', 'PUT', { shortcuts: { draw: 'rm -rf' } })).status).toBe(400)
    expect((await call('/api/desktop/settings', 'PUT', { shortcuts: { draw: 'Alt+Shift+L' } })).status).toBe(400)
  })

  it('keeps a recording\'s click log, only for a recording that exists', async () => {
    const id = 'desk-take'
    const log = { formrec: 1, kind: 'clicks', screen: { width: 1920, height: 1080 }, origin: { x: 0, y: 0 }, clicks: [{ t: 1520, x: 812, y: 400, button: 'left' }] }
    expect((await call(`/api/desktop/recordings/${id}/clicks`, 'PUT', log)).status).toBe(404)
    const lib = new Library(dataDir)
    await mkdir(lib.folder(id), { recursive: true })
    await writeFile(path.join(lib.folder(id), 'recording.json'), '{}')
    expect((await call(`/api/desktop/recordings/${id}/clicks`)).status).toBe(404)
    expect((await call(`/api/desktop/recordings/${id}/clicks`, 'PUT', { ...log, clicks: [{ t: -1, x: 0, y: 0 }] })).status).toBe(400)
    const put = await call(`/api/desktop/recordings/${id}/clicks`, 'PUT', log)
    expect(put.status).toBe(200)
    expect(put.json.annotate).toEqual({ clicks: 1, zooms: 0 })
    expect((await call(`/api/desktop/recordings/${id}/clicks`)).json).toEqual(log)
    // The log became the annotate feature's click ripples (read back through annotate's own route).
    const track = (await call(`/api/annotate/${id}`)).json
    const clicks = track.items.filter((i: any) => i.kind === 'click')
    expect(clicks).toHaveLength(1)
    expect(clicks[0]).toMatchObject({ startMs: 1520 })
    // With Zoom to clicks on, saving it again adds zoom keyframes, and the clicks are not doubled.
    await call('/api/desktop/settings', 'PUT', { ...(await call('/api/desktop/settings')).json, zoomOnClicks: true })
    expect((await call(`/api/desktop/recordings/${id}/clicks`, 'PUT', log)).json.annotate.zooms).toBeGreaterThan(0)
    const again = (await call(`/api/annotate/${id}`)).json
    expect(again.items.filter((i: any) => i.kind === 'click')).toHaveLength(1)
    expect(again.items.some((i: any) => i.kind === 'zoom')).toBe(true)
    expect(existsSync(path.join(lib.folder(id), 'desktop-clicks.json'))).toBe(true)
    expect((await call('/api/desktop/recordings/..%2Fx/clicks')).status).toBe(404)
  })

  it('has no link reader of its own (the documents feature parses formrec:// links)', async () => {
    expect((await call('/api/desktop/link', 'POST', { link: 'formrec://record?mode=screen' })).status).toBe(404)
  })
})

describe('desktop client logic', () => {
  it('times a take without its pauses', () => {
    let now = 0
    const clock = new TakeClock(() => now)
    clock.set('recording')
    now = 4000
    clock.set('paused')
    now = 9000
    expect(clock.elapsed()).toBe(4000)
    clock.set('recording')
    now = 10_000
    expect(clock.elapsed()).toBe(5000)
    clock.set('stopped')
    now = 20_000
    clock.set('recording')
    expect(clock.elapsed()).toBe(0)
  })

  it('runs a floating timer on from the last state', () => {
    expect(shownElapsed({ state: 'recording', mode: 'screen', elapsedMs: 1000 }, 100, 600)).toBe(1500)
    expect(shownElapsed({ state: 'paused', mode: 'screen', elapsedMs: 1000 }, 100, 600)).toBe(1000)
    expect(timer(65_000)).toBe('1:05')
    expect(timer(3_725_000)).toBe('1:02:05')
  })

  it('tidies shortcuts and reads resolvers', () => {
    expect(normalizeShortcut('alt + shift + l')).toBe('Alt+Shift+L')
    expect(normalizeShortcut('cmdorctrl+f5')).toBe('CmdOrCtrl+F5')
    expect(normalizeShortcut('')).toBe('')
    expect(normalizeShortcut('L')).toBeNull()
    expect(normalizeShortcut('Alt+Shift+Enter;')).toBeNull()
    expect(readResolved({ hash: '#/library' })).toEqual({ hash: '#/library' })
    expect(readResolved({ route: '/f/x' })).toEqual({ hash: '#/f/x' })
    expect(readResolved({ hash: 'javascript:1' })).toHaveProperty('error')
    expect(readResolved({ hash: '#/x" onload="' })).toHaveProperty('error')
    expect(readResolved({ open: '/a.frec' })).toEqual({ open: '/a.frec' })
    // The documents feature's DeepLink shape (GET /api/documents/deeplink).
    expect(readResolved({ action: 'route', hash: '#/library', target: 'library' })).toEqual({ hash: '#/library' })
    expect(readResolved({ action: 'open', file: '/a.frec' })).toEqual({ open: '/a.frec' })
    expect(readResolved({ action: 'none', error: 'unknown link: x' })).toEqual({ error: 'unknown link: x' })
    expect(readResolved(null)).toHaveProperty('error')
    expect(isControl('pause')).toBe(true)
    expect(isControl('rm')).toBe(false)
  })
})

describe('formrec_desktop_clicks', () => {
  it('is read only and returns the log or an empty one', async () => {
    const tools = new Map<string, { config: any; handler: (a: any) => Promise<any> }>()
    const server = { registerTool: (name: string, config: any, handler: any) => tools.set(name, { config, handler }) }
    const lib = new Library(dataDir)
    feature.mcp!(server as any, { library: lib, dataDir, playerBase: async () => undefined })
    const tool = tools.get('formrec_desktop_clicks')!
    expect(tool.config.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    const some = JSON.parse((await tool.handler({ id: 'desk-take' })).content[0].text)
    expect(some.clicks).toHaveLength(1)
    const none = JSON.parse((await tool.handler({ id: 'nothing-here' })).content[0].text)
    expect(none.clicks).toEqual([])
  })
})

/** A page with the Tauri IPC replaced by a recorder of the commands it is sent. */
async function shellPage(file: string, size: { width: number; height: number }): Promise<Page> {
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, permissions: ['camera'] })
  const page = await context.newPage()
  const errors: Error[] = []
  page.on('pageerror', (e) => errors.push(e))
  await page.addInitScript(() => {
    const w = window as any
    w.__calls = []
    w.__TAURI_INTERNALS__ = { invoke: (cmd: string, args: unknown) => { w.__calls.push([cmd, args]); return Promise.resolve(null) } }
  })
  await page.goto(`${base}/${file}?token=${TOKEN}`)
  await page.waitForLoadState('load')
  expect(errors).toEqual([])
  return page
}

const calls = (page: Page) => page.evaluate(() => (window as any).__calls as [string, any][])

describe('floating pages', () => {
  it('the controls send each control and show the take\'s time', async () => {
    const page = await shellPage('desktop-controls.html', { width: 420, height: 56 })
    await page.locator('body[data-ready="true"]').waitFor()
    await page.evaluate(() => (window as any).formrecDesktopState({ state: 'recording', mode: 'screen', elapsedMs: 65_000 }))
    await expect.poll(() => page.locator('[data-desktop-timer]').textContent()).toMatch(/^1:0[56]$/)
    for (const action of ['toggle-pause', 'stop', 'restart', 'cancel', 'draw', 'confetti']) await page.locator(`[data-desktop-action="${action}"]`).click()
    const sent = (await calls(page)).filter(([c]) => c === 'desktop_control').map(([, a]) => a.action)
    expect(sent).toEqual(['pause', 'stop', 'restart', 'cancel', 'draw', 'confetti'])
    await page.screenshot({ path: path.join(SHOTS, 'controls-recording.png') })
    await page.evaluate(() => (window as any).formrecDesktopState({ state: 'paused', mode: 'screen', elapsedMs: 70_000 }))
    await page.evaluate(() => (window as any).formrecControlsDraw(true))
    expect(await page.locator('[data-desktop-controls]').getAttribute('data-state')).toBe('paused')
    expect(await page.locator('[data-desktop-action="draw"]').getAttribute('aria-pressed')).toBe('true')
    await page.locator('[data-desktop-action="toggle-pause"]').click()
    expect((await calls(page)).at(-1)).toEqual(['desktop_control', { action: 'resume' }])
    await page.screenshot({ path: path.join(SHOTS, 'controls-paused.png') })
    expect(await page.locator('svg').count()).toBe(8)
    await page.context().close()
  })

  it('the controls start from the take the shell opened them with', async () => {
    const context = await browser.newContext({ viewport: { width: 420, height: 56 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    await page.addInitScript(() => { (window as any).formrecInitialTake = { state: 'paused', mode: 'screen', elapsedMs: 125_000 } })
    await page.goto(`${base}/desktop-controls.html?token=${TOKEN}`)
    await page.locator('body[data-ready="true"]').waitFor()
    expect(await page.locator('[data-desktop-timer]').textContent()).toBe('2:05')
    expect(await page.locator('[data-desktop-controls]').getAttribute('data-state')).toBe('paused')
    await context.close()
  })

  it('the bubble shows the camera and asks to fill the screen on a double-click', async () => {
    const page = await shellPage('desktop-bubble.html', { width: 200, height: 200 })
    await page.locator('[data-desktop-bubble][data-camera="on"]').waitFor()
    await page.waitForFunction(() => (document.querySelector('video') as HTMLVideoElement).videoWidth > 0)
    await page.screenshot({ path: path.join(SHOTS, 'bubble.png'), omitBackground: true })
    await page.locator('[data-desktop-bubble]').dblclick()
    const sent = await calls(page)
    expect(sent.some(([c, a]) => c === 'desktop_bubble_fill' && a.fill === true)).toBe(true)
    expect(sent.some(([c, a]) => c === 'plugin:window|start_dragging' && a.label === 'bubble')).toBe(true)
    expect(await page.locator('[data-desktop-bubble]').getAttribute('data-fill')).toBe('true')
    await page.context().close()
  })

  it('the overlay draws strokes, click ripples and confetti on a transparent ground', async () => {
    const page = await shellPage('desktop-overlay.html', { width: 800, height: 450 })
    const painted = () => page.evaluate(() => {
      const c = document.querySelector('canvas') as HTMLCanvasElement
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data
      let n = 0
      for (let i = 3; i < d.length; i += 4) if (d[i]! > 0) n++
      return n
    })
    expect(await painted()).toBe(0)
    await page.evaluate(() => (window as any).formrecOverlayClick({ x: 0.5, y: 0.5, button: 'left' }))
    await expect.poll(painted, { timeout: 15_000 }).toBeGreaterThan(0)
    await page.evaluate(() => (window as any).formrecOverlayDraw(true))
    expect(await page.locator('body').getAttribute('data-drawing')).toBe('true')
    await page.mouse.move(100, 100)
    await page.mouse.down()
    await page.mouse.move(300, 200, { steps: 8 })
    await page.mouse.up()
    await page.evaluate(() => (window as any).formrecOverlayConfetti())
    await page.waitForTimeout(250)
    await page.screenshot({ path: path.join(SHOTS, 'overlay.png') })
    await page.keyboard.press('Escape')
    expect((await calls(page)).at(-1)).toEqual(['desktop_control', { action: 'draw' }])
    await page.context().close()
  })
})

describe('Settings, Desktop app', () => {
  it('draws in the first frame, saves, and moves nothing (4x CPU throttling)', async () => {
    await call('/api/desktop/settings', 'PUT', { ...defaultSettings(), bubble: false, shortcuts: { ...DEFAULT_SHORTCUTS, draw: 'Ctrl+Shift+D' } })
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.addInitScript(() => {
      const w = window as any
      w.__shift = 0
      w.__sources = []
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as any[]) {
          if (e.hadRecentInput) continue
          w.__shift += e.value
          for (const s of e.sources) w.__sources.push(`${s.node?.nodeName}.${s.node?.className ?? ''} ${JSON.stringify(s.previousRect)} -> ${JSON.stringify(s.currentRect)}`)
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.locator('[data-settings-tab="desktop"]').waitFor({ state: 'attached' })
    await page.evaluate(() => (document.querySelector('dialog[data-settings]') as HTMLDialogElement | null)?.showModal())
    await page.locator('[data-settings-tab="desktop"]').click()
    await page.locator('[data-settings-page="desktop"] [data-desktop-shortcut="draw"]').waitFor()
    await expect.poll(() => page.locator('[data-desktop-shortcut="draw"]').inputValue()).toBe('Ctrl+Shift+D')
    await page.locator('[data-desktop-pref="bubble"]').check({ force: true })
    await expect.poll(async () => (await call('/api/desktop/settings')).json.bubble).toBe(true)
    await page.waitForTimeout(400)
    await page.screenshot({ path: path.join(SHOTS, 'settings-desktop.png') })
    const shift = await page.evaluate(() => (window as any).__shift as number)
    console.log(`desktop settings layout shift: ${shift}`, await page.evaluate(() => (window as any).__sources))
    expect(shift).toBe(0)
    await context.close()
  })
})

describe('opening a file from the operating system', () => {
  it('a file the shell hands over is opened by documents and ends on the player', async () => {
    let ffmpeg = true
    try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { ffmpeg = false }
    if (!ffmpeg) return
    const work = await tempDir('formrec-desktop-open-')
    const clip = path.join(work, 'Opened from Finder.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-t', '1', '-c:v', 'libvpx', clip])
    // The link exactly as src-tauri/src/links.rs file_link builds it: '/' kept, everything else percent-encoded.
    const link = `formrec://open?file=${[...Buffer.from(clip)].map((b) => /[A-Za-z0-9\-_.~/]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('')}`
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    await page.addInitScript((links: string[]) => {
      const w = window as any
      const ready = { links, os: 'linux', clicks: false, hideGuidance: '', quietGuidance: '', hideSteps: [], quietSteps: [] }
      w.__TAURI_INTERNALS__ = { invoke: (cmd: string) => Promise.resolve(cmd === 'desktop_ready' ? ready : null) }
    }, [link])
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.waitForFunction(() => /^#\/f\/[a-z0-9-]+$/.test(location.hash), undefined, { timeout: 20_000 })
    await page.locator('[data-view="player"]').waitFor()
    const id = (await page.evaluate(() => location.hash)).slice(3)
    const rec = (await call(`/api/recordings/${id}`)).json
    expect(rec.title).toBe('Opened from Finder')
    await context.close()
  })
})

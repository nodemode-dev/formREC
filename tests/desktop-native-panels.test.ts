/**
 * The studio's Display picker and Distractions panels in Chromium, against a real server (needs `npm run build`):
 * the panels are in the studio's first frame, list the displays the desktop shell reports (the Tauri IPC is replaced
 * by a recorder that answers like the shell), pick one (saved to the server and handed back to the shell), flip the
 * switches (saved), show what the system would change, and move nothing (layout shift 0 at 4x CPU throttling).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = path.resolve(import.meta.dirname, '..', '.formrec-test', 'desktop')
const TOKEN = 'p'.repeat(40)
let app: App
let base: string
let browser: Browser

async function call(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'desktop-panels.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-desktop-panels-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] })
  await mkdir(SHOTS, { recursive: true })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

/** 'none', or the layout shift with each moved element's rects, so a failure under load names what moved. */
async function moved(page: Page): Promise<string> {
  return page.evaluate(() => {
    const w = window as any
    return w.__shift === 0 ? 'none' : `${w.__shift} ${JSON.stringify(w.__sources)}`
  })
}

async function studio(inShell: boolean, before?: (page: Page) => Promise<void>, rate = 4): Promise<{ page: Page; close(): Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, permissions: ['camera', 'microphone'] })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate })
  await page.addInitScript((shell: boolean) => {
    const w = window as any
    w.__shift = 0
    w.__calls = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as any[]) {
        if (e.hadRecentInput) continue
        w.__shift += e.value
        for (const s of e.sources) (w.__sources ??= []).push(`${s.node?.nodeName}.${s.node?.className ?? ''} ${JSON.stringify(s.previousRect)} -> ${JSON.stringify(s.currentRect)}`)
      }
    }).observe({ type: 'layout-shift', buffered: true })
    if (!shell) return
    const displays = [
      { id: '0,0,3840x2160', name: 'Built-in Retina Display', x: 0, y: 0, width: 3840, height: 2160, scale: 2, primary: true },
      { id: '1920,-400,2560x1440', name: 'DELL U2723QE', x: 1920, y: -400, width: 2560, height: 1440, scale: 1, primary: false },
    ]
    const ready = { links: [], os: 'macos', clicks: true, hideGuidance: 'Widgets: edit them on the desktop.', quietGuidance: 'Make two shortcuts.', hideSteps: ['desktop icons', 'menu bar', 'Dock'], quietSteps: ['Focus'], quietSetup: 'Set up Focus', recovered: [] }
    w.__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args: unknown) => {
        w.__calls.push([cmd, args])
        return Promise.resolve(cmd === 'desktop_ready' ? ready : cmd === 'desktop_displays' ? displays : cmd === 'desktop_configure' ? [] : null)
      },
    }
  }, inShell)
  await before?.(page)
  await page.goto(`${base}/?token=${TOKEN}#/record`)
  await page.locator('[data-desktop-panel="display"]').waitFor({ state: 'attached' })
  return { page, close: () => context.close() }
}

describe('the Display and Distractions panels in the desktop app', () => {
  it('list the shell\'s displays, pick one, and move nothing', async () => {
    await call('/api/desktop/settings', 'PUT', { formrec: 1 })
    const { page, close } = await studio(true)
    await page.locator('[data-inspector-tab="display"]').click()
    await page.locator('[data-desktop-display="1920,-400,2560x1440"]').waitFor()
    const rows = await page.locator('[data-desktop-panel="display"] [data-desktop-display]').count()
    expect(rows).toBe(3)
    expect(await page.locator('[data-desktop-display="0,0,3840x2160"] [data-desktop-display-name]').textContent()).toBe('Built-in Retina Display, 1920 x 1080 (main)')
    expect(await page.locator('[data-desktop-display="1920,-400,2560x1440"] [data-desktop-display-where]').textContent()).toBe('2560 x 1440 px at 1920, -400')
    await page.locator('[data-desktop-display="1920,-400,2560x1440"]').click()
    await expect.poll(async () => (await call('/api/desktop/settings')).display).toBe('1920,-400,2560x1440')
    expect(await page.locator('[data-desktop-display="1920,-400,2560x1440"]').getAttribute('aria-pressed')).toBe('true')
    expect(await page.locator('[data-desktop-display=""]').getAttribute('aria-pressed')).toBe('false')
    const reported = await call('/api/desktop/displays')
    expect(reported).toMatchObject({ source: 'shell', picked: '1920,-400,2560x1440' })
    expect(reported.displays).toHaveLength(2)
    const configured = await page.evaluate(() => (window as any).__calls.filter((c: unknown[]) => c[0] === 'desktop_configure').map((c: any) => c[1].config.display))
    expect(configured.at(-1)).toBe('1920,-400,2560x1440')
    await page.waitForTimeout(300)
    await page.screenshot({ path: path.join(SHOTS, 'studio-display-panel.png') })
    expect(await moved(page)).toBe('none')
    await close()
  })

  it('show what would change, save the switches, and open the one-time set up', async () => {
    const { page, close } = await studio(true)
    await page.locator('[data-desktop-distraction-hint="hideSystemUi"]').waitFor({ state: 'attached' })
    await expect.poll(() => page.locator('[data-desktop-distraction-hint="hideSystemUi"]').textContent()).toContain('desktop icons, menu bar, Dock')
    expect(await page.locator('[data-desktop-distraction-hint="quiet"]').textContent()).toContain('Focus')
    await page.locator('[data-inspector-tab="distractions"]').click()
    await page.locator('[data-desktop-distraction="quiet"]').check({ force: true })
    await page.locator('[data-desktop-distraction="hideSystemUi"]').check({ force: true })
    await expect.poll(async () => (await call('/api/desktop/settings')).quiet).toBe(true)
    expect((await call('/api/desktop/settings')).hideSystemUi).toBe(true)
    expect(await page.locator('[data-desktop-quiet-setup]').getAttribute('data-empty')).toBeNull()
    await page.locator('[data-desktop-quiet-setup]').click()
    await expect.poll(() => page.evaluate(() => (window as any).__calls.some((c: unknown[]) => c[0] === 'desktop_quiet_setup'))).toBe(true)
    await page.evaluate(() => (window as any).formrecDesktop.tidy({ hide: ['desktop icons', 'Dock'], quiet: ['Focus'] }))
    await expect.poll(() => page.locator('[data-desktop-distraction-status]').textContent()).toBe('Changed now: desktop icons, Dock, Focus.')
    await page.evaluate(() => (window as any).formrecDesktop.tidy({ hide: [], quiet: [] }))
    await expect.poll(() => page.locator('[data-desktop-distraction-status]').textContent()).toBe('')
    await page.screenshot({ path: path.join(SHOTS, 'studio-distractions-panel.png') })
    expect(await moved(page)).toBe('none')
    await close()
  })
})

describe('the panels in a browser tab', () => {
  it('say so when the browser cannot list displays, read what the server would change, and move nothing', async () => {
    await call('/api/desktop/settings', 'PUT', { formrec: 1 })
    const { page, close } = await studio(false, (p) => p.addInitScript(() => { delete (window as any).getScreenDetails }))
    await expect.poll(() => page.locator('[data-desktop-display-status]').textContent()).toContain('Pick the screen in the browser')
    await expect.poll(() => page.locator('[data-desktop-distraction-hint="quiet"]').textContent()).not.toBe('')
    await page.locator('[data-inspector-tab="display"]').click()
    expect(await page.locator('[data-desktop-display-refresh]').isVisible()).toBe(true)
    expect(await page.locator('[data-desktop-display-preview]').isVisible()).toBe(true)
    await page.screenshot({ path: path.join(SHOTS, 'studio-panels-browser.png') })
    expect(await moved(page)).toBe('none')
    await close()
  })

  it('list the displays the Window Management API gives once the person allows it, and tell the server', async () => {
    await call('/api/desktop/settings', 'PUT', { formrec: 1 })
    const { page, close } = await studio(false, (p) => p.addInitScript(() => {
      ;(window as any).getScreenDetails = async () => ({ screens: [
        { label: 'Laptop', left: 0, top: 0, width: 1440, height: 900, devicePixelRatio: 2, isPrimary: true },
        { label: 'Studio Display', left: 1440, top: 0, width: 2560, height: 1440, devicePixelRatio: 1, isPrimary: false },
      ] })
    }))
    await expect.poll(() => page.locator('[data-desktop-display-status]').textContent()).toContain('Allow FormREC to see your displays')
    await page.locator('[data-inspector-tab="display"]').click()
    await page.locator('[data-desktop-display-refresh]').click()
    await page.locator('[data-desktop-display="1440,0,2560x1440"]').waitFor()
    expect(await page.locator('[data-desktop-display="0,0,2880x1800"] [data-desktop-display-name]').textContent()).toBe('Laptop, 1440 x 900 (main)')
    await page.locator('[data-desktop-display="1440,0,2560x1440"]').click()
    await expect.poll(async () => (await call('/api/desktop/displays')).picked).toBe('1440,0,2560x1440')
    expect((await call('/api/desktop/displays')).source).toBe('browser')
    expect(await moved(page)).toBe('none')
    await close()
  })
})

/* The title bar and the panels paint while the page is still being parsed and the shell's data arrives; under a slow CPU
   the browser paints in between. 0.7.0 measured 0.0003 here once (the title bar's tools grew from one button to three). */
describe.each([4, 8])('the first paint of the studio at %ix CPU throttling', (rate) => {
  it.each([true, false])('moves nothing (in the desktop shell: %s)', async (inShell) => {
    await call('/api/desktop/settings', 'PUT', { formrec: 1 })
    const { page, close } = await studio(inShell, inShell ? undefined : (p) => p.addInitScript(() => { delete (window as any).getScreenDetails }), rate)
    await page.locator('[data-desktop-distraction-hint="quiet"]').waitFor({ state: 'attached' })
    await expect.poll(() => page.locator('[data-desktop-distraction-hint="quiet"]').textContent()).not.toBe('')
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    expect(await page.locator('.titlebar-tools [data-tool]').count()).toBe(3)
    expect(await moved(page)).toBe('none')
    await close()
  })
})

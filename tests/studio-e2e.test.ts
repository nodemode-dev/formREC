/**
 * The 0.4.0 studio in Chromium with fake devices: layouts (screen only, canvas), the countdown, Live Rewind,
 * the camera switch, screenshots, cancel and restart, recovering an unsaved take, the shortcuts, and the layout
 * shift of the studio at 4x CPU throttling. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { EBML_MAGIC } from '../src/store/sessions.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env['FORMREC_SHOTS']
const TOKEN = 'f'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'studio-logic.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
  })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

/** Each test gets its own context and always closes it. */
async function withStudio(settings: Record<string, unknown>, work: (page: Page) => Promise<void>): Promise<void> {
  const context: BrowserContext = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  try {
    const page = await context.newPage()
    const errors: Error[] = []
    page.on('pageerror', (e) => errors.push(e))
    await page.addInitScript((s) => { localStorage.setItem('formrec.studio', JSON.stringify(s)) }, { countdownS: 0, ...settings })
    await page.goto(`${base}/?token=${TOKEN}#/record`)
    await page.locator('[data-view="studio"]').waitFor()
    await work(page)
    expect(errors.map((e) => e.message)).toEqual([])
  } finally {
    await context.close()
  }
}

const act = (page: Page, name: string) => page.locator(`[data-studio-action="${name}"]`)
const status = (page: Page) => page.locator('[data-studio-status]')
const attr = (loc: Locator, name: string, timeout = 10_000) => expect.poll(() => loc.getAttribute(name), { timeout })
const state = (page: Page, timeout = 10_000) => attr(page.locator('[data-view="studio"]'), 'data-state', timeout)

async function ready(page: Page, dataMode: string): Promise<void> {
  await page.locator(`[data-mode="${dataMode}"]`).click()
  await act(page, 'ready').click()
  await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
}

async function stopAndSave(page: Page): Promise<any> {
  await act(page, 'stop').click()
  await expect.poll(() => status(page).textContent(), { timeout: 20_000 }).toMatch(/^(Stopped|\d+ of your tracks)/)
  expect(`${await status(page).textContent()} ${await page.locator('[data-studio-uploads]').textContent()}`).toMatch(/^Stopped/)
  await act(page, 'save').click()
  await page.waitForURL(/#\/f\//, { timeout: 30_000 })
  return api(`/api/recordings/${decodeURIComponent(page.url().split('#/f/')[1]!)}`)
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}

const observeShift = (page: Page) => page.evaluate(() => {
  ;(window as any).__cls = 0
  new PerformanceObserver((list) => { for (const e of list.getEntries() as any[]) if (!e.hadRecentInput) (window as any).__cls += e.value }).observe({ type: 'layout-shift', buffered: true })
})

describe('the 0.4.0 studio', () => {
  it('draws every layout, panel and overlay in the first frame with no layout shift at 4x CPU throttling', async () => {
    await withStudio({}, async (page) => {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
      try {
        await page.reload()
        await page.locator('[data-view="studio"]').waitFor()
        await observeShift(page)
        for (const m of ['screen', 'screen-only', 'camera', 'audio', 'meeting', 'presentation', 'canvas']) expect(await page.locator(`[data-mode="${m}"]`).count()).toBe(1)
        for (const sel of ['[data-studio-target]', '[data-studio-quality]', '[data-studio-region-field]', '[data-studio-system-field]', '[data-studio-notes-panel]', '[data-studio-recover-panel]', '[data-studio-shots-panel]', '[data-studio-scene]', '[data-studio-countdown]', '[data-studio-rewind-sheet]', '[data-studio-prompter]', '[data-studio-tools]']) {
          expect(await page.locator(sel).count(), sel).toBe(1)
        }
        await page.waitForTimeout(1500)
        const atLoad = await page.evaluate(() => (window as any).__cls as number)
        await ready(page, 'camera')
        // The encoders need the CPU: recording itself runs unthrottled, the observer keeps counting.
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
        await act(page, 'record').click()
        await page.waitForTimeout(2000)
        // The camera switch mid-take (R1-19): off, then on again, kept as a range on the take's timeline.
        await act(page, 'camera').click()
        await attr(page.locator('[data-view="studio"]'), 'data-camera').toBe('off')
        await page.waitForTimeout(700)
        await act(page, 'camera').click()
        await attr(page.locator('[data-view="studio"]'), 'data-camera').toBe('on')
        const id = (await api('/api/studio/state')).sessionId
        await expect.poll(async () => (await api(`/api/studio/takes/${id}`)).cameraOff?.length).toBe(1)
        await act(page, 'pause').click()
        await page.waitForTimeout(500)
        const cls = await page.evaluate(() => (window as any).__cls as number)
        if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); writeFileSync(path.join(SHOTS, 'layout-shift.txt'), `load ${atLoad}\nready, record, camera switch, pause ${cls}\n`) }
        expect(cls).toBeLessThan(0.01)
        await shot(page, 'studio-paused')
        await act(page, 'stop').click()
      } finally {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
      }
    })
  }, 120_000)

  it('records screen only with no camera, counting down first, and reports the live state', async () => {
    await withStudio({ countdownS: 2 }, async (page) => {
      await ready(page, 'screen-only')
      await act(page, 'record').click()
      await attr(page.locator('[data-studio-countdown]'), 'data-shown').toBe('true')
      await state(page).toBe('countdown')
      await state(page).toBe('recording')
      await expect.poll(async () => (await api('/api/studio/state')).state).toBe('recording')
      expect((await api('/api/studio/state')).layout).toBe('screen')
      await page.waitForTimeout(3000)
      const rec = await stopAndSave(page)
      expect(rec.mode).toBe('screen')
      expect(rec.tracks.map((t: any) => t.kind).sort()).toEqual(['mic', 'screen'])
      expect(rec.video).toBe('track-host-screen.webm')
      expect((await api(`/api/studio/takes/${rec.id}`)).layout).toBe('screen')
    })
  }, 120_000)

  it('records a canvas: a composed picture with the camera kept as its own track and hidden from the player bubble', async () => {
    await withStudio({}, async (page) => {
      await page.locator('[data-inspector-tab="scene"]').click()
      await page.locator('[data-mode="canvas"]').click()
      await page.locator('[data-studio-heading]').fill('Quarterly update')
      await page.locator('[data-studio-words]').fill('Three things changed this quarter.')
      await ready(page, 'canvas')
      await page.waitForTimeout(500)
      await shot(page, 'studio-canvas')
      await act(page, 'record').click()
      await page.waitForTimeout(3000)
      // Live Rewind: trim the last second, then resume.
      await act(page, 'rewind').click()
      await attr(page.locator('[data-studio-rewind-sheet]'), 'data-shown').toBe('true')
      await shot(page, 'studio-rewind')
      await page.locator('[data-studio-rewind-range]').fill('1')
      await page.locator('[data-studio-rewind="trim"]').click()
      await state(page).toBe('recording')
      // A screenshot of the stage.
      await act(page, 'screenshot').click()
      await expect.poll(() => page.locator('[data-studio-shots-count]').textContent(), { timeout: 10_000 }).toBe('1')
      await page.waitForTimeout(1500)
      const rec = await stopAndSave(page)
      expect(rec.tracks.map((t: any) => t.id).sort()).toEqual(['host-camera', 'host-mic', 'host-screen'])
      const meta = await api(`/api/studio/takes/${rec.id}`)
      expect(meta).toMatchObject({ layout: 'canvas', composedCamera: true })
      expect(meta.trims).toHaveLength(1)
      expect(meta.trims[0].lengthMs).toBeGreaterThan(900)
      const shots = (await api('/api/studio/screenshots')).screenshots
      expect(shots[0]).toMatchObject({ kind: 'screenshot', width: 1920, height: 1080 })
      await page.locator('[data-player-stage] [data-studio-player]').waitFor({ state: 'attached' })
      await attr(page.locator('[data-player-stage] [data-studio-bubble]'), 'data-studio-bubble').toBe('hidden')
      expect(await page.locator('[data-player-stage] video.bubble').evaluate((v) => getComputedStyle(v).visibility)).toBe('hidden')
      await shot(page, 'player-canvas')
    })
  }, 120_000)

  it('restarts and cancels a take, discarding it explicitly, by button and by shortcut', async () => {
    await withStudio({}, async (page) => {
      await ready(page, 'audio')
      await act(page, 'record').click()
      await page.waitForTimeout(2500)
      const first = (await api('/api/studio/state')).sessionId
      await act(page, 'restart').click()
      await expect.poll(async () => (await api('/api/studio/state')).sessionId, { timeout: 15_000 }).not.toBe(first)
      await state(page).toBe('recording')
      expect((await api('/api/sessions?unsaved=1')).takes.some((t: any) => t.id === first)).toBe(false)
      // The desktop app's floating controls: formrec:desktop-control with detail.action.
      const control = (action: string) => page.evaluate((a) => window.dispatchEvent(new CustomEvent('formrec:desktop-control', { detail: { action: a } })), action)
      await control('pause')
      await state(page).toBe('paused')
      await control('toggle-pause')
      await state(page).toBe('recording')
      await page.waitForTimeout(1000)
      await page.locator('body').click({ position: { x: 5, y: 5 } })
      await page.keyboard.press('Alt+Shift+C')
      await attr(act(page, 'cancel'), 'data-armed').toBe('true')
      await page.keyboard.press('Alt+Shift+C')
      await expect.poll(() => status(page).textContent(), { timeout: 15_000 }).toBe('Take discarded.')
      await state(page).toBe('idle')
      const second = (await api('/api/studio/state')).sessionId
      expect((await api('/api/sessions?unsaved=1')).takes.some((t: any) => t.id === second)).toBe(false)
    })
  }, 120_000)

  it('shows an unsaved take and recovers it into a recording', async () => {
    const s = await api('/api/sessions', 'POST', { title: 'Before the crash', mode: 'audio' })
    await api(`/api/sessions/${s.id}/control`, 'POST', { action: 'start' })
    await api(`/api/sessions/${s.id}/tracks`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: Date.now() })
    await fetch(`${base}/api/sessions/${s.id}/tracks/host-mic/chunks?seq=0`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: Buffer.concat([EBML_MAGIC, Buffer.alloc(64)]) })
    await api(`/api/sessions/${s.id}/control`, 'POST', { action: 'stop' })
    // As after a restart: the room no longer follows that take.
    await api('/api/sessions', 'POST', { title: 'Later', mode: 'audio' })
    await withStudio({}, async (page) => {
      const panel = page.locator('[data-studio-recover-panel]')
      await attr(panel, 'data-unsaved').toMatch(/^[1-9]/)
      await page.locator('[data-inspector-tab="takes"]').click()
      await shot(page, 'studio-recover')
      await page.locator(`[data-studio-recover="${s.id}"]`).click()
      await page.waitForURL(new RegExp(`#/f/${s.id}`), { timeout: 20_000 })
      expect((await api(`/api/recordings/${s.id}`)).title).toBe('Before the crash')
    })
  }, 120_000)

  it('lists its commands in Settings and opens the studio by shortcut', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      await page.goto(`${base}/?token=${TOKEN}#/`)
      await page.waitForFunction(() => (document.getElementById('view')?.childElementCount ?? 0) > 0)
      await page.keyboard.press('Alt+Shift+O')
      await page.waitForURL(/#\/record$/)
      await page.locator('[data-view="studio"]').waitFor()
      await page.evaluate(() => (document.querySelector('[data-settings]') as HTMLDialogElement).showModal())
      await page.locator('[data-settings-tab="studio"]').click()
      expect(await page.locator('[data-studio-shortcuts] li').count()).toBe(10)
      await page.locator('[data-studio-setting-countdown]').selectOption('5')
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('formrec.studio') ?? '{}').countdownS)).toBe(5)
      await shot(page, 'settings-recording-extras')
    } finally {
      await context.close()
    }
  }, 60_000)

  it('refills the device lists on devicechange, by Refresh devices and for an agent, keeping the choice and the layout', async () => {
    await withStudio({}, async (page) => {
      const micSel = page.locator('[data-studio-mic]')
      await expect.poll(() => micSel.locator('option').count(), { timeout: 10_000 }).toBeGreaterThan(0)
      const chosen = await micSel.inputValue()
      const source = page.locator('[data-studio-source]')
      const before = await source.boundingBox()
      // A microphone is plugged in: the page's list grows and the browser fires devicechange.
      await page.evaluate(() => {
        const md = navigator.mediaDevices
        const real = md.enumerateDevices.bind(md)
        md.enumerateDevices = async () => [...await real(), { deviceId: 'usb-test-mic', groupId: 'usb', kind: 'audioinput', label: 'USB test microphone', toJSON() { return this } } as MediaDeviceInfo]
        md.dispatchEvent(new Event('devicechange'))
      })
      await expect.poll(() => micSel.locator('option[value="usb-test-mic"]').textContent(), { timeout: 10_000 }).toBe('USB test microphone')
      expect(await micSel.inputValue()).toBe(chosen)
      // The button, by keyboard: a plain count in the status line, and nothing in the panel moves.
      const refresh = page.locator('[data-studio-devices-refresh]')
      expect(await refresh.getAttribute('title')).toBeTruthy()
      await refresh.focus()
      await page.keyboard.press('Enter')
      const line = page.locator('[data-studio-devices-status]')
      await expect.poll(() => line.textContent(), { timeout: 10_000 }).toMatch(/^Found \d+ microphones? and \d+ cameras?\.$/)
      expect(await line.getAttribute('data-permission')).toBe('granted')
      expect(await source.boundingBox()).toEqual(before)
      // An agent's refresh (formrec_studio_refresh_devices writes the same request): the studio answers with the names.
      const request = await api('/api/studio/devices/refresh', 'POST', {})
      await expect.poll(async () => (await api('/api/studio/devices')).requestId, { timeout: 15_000 }).toBe(request.id)
      const report = await api('/api/studio/devices')
      expect(report.mics.map((m: { label: string }) => m.label)).toContain('USB test microphone')
      expect(report.mics.filter((m: { chosen: boolean }) => m.chosen)).toHaveLength(1)
      await shot(page, 'studio-devices')
    })
  }, 60_000)

  it('asks for permission once when the names are hidden, then shows the real names', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    try {
      const page = await context.newPage()
      await page.addInitScript(() => {
        localStorage.setItem('formrec.studio', JSON.stringify({ countdownS: 0 }))
        // A browser before permission: the fake devices' names stay hidden until getUserMedia has succeeded once.
        const md = navigator.mediaDevices
        const list = md.enumerateDevices.bind(md)
        const open = md.getUserMedia.bind(md)
        const w = window as unknown as { allowed: boolean; asked: MediaStreamConstraints[]; opened: MediaStream[] }
        w.allowed = false
        w.asked = []
        w.opened = []
        md.enumerateDevices = async () => (await list()).map((d) => (w.allowed ? d : { deviceId: d.deviceId, groupId: d.groupId, kind: d.kind, label: '', toJSON() { return this } } as MediaDeviceInfo))
        md.getUserMedia = async (c?: MediaStreamConstraints) => {
          w.asked.push(c ?? {})
          const s = await open(c)
          w.allowed = true
          w.opened.push(s)
          return s
        }
      })
      await page.goto(`${base}/?token=${TOKEN}#/record`)
      await page.locator('[data-view="studio"]').waitFor()
      const micSel = page.locator('[data-studio-mic]')
      await expect.poll(() => micSel.locator('option').count(), { timeout: 10_000 }).toBeGreaterThan(0)
      expect((await micSel.locator('option').allTextContents()).every((l) => /^Microphone \d+$/.test(l))).toBe(true)
      await page.locator('[data-studio-devices-refresh]').click()
      await expect.poll(() => page.locator('[data-studio-devices-status]').textContent(), { timeout: 10_000 }).toMatch(/^Found \d+ microphones? and \d+ cameras?\.$/)
      const labels = await micSel.locator('option').allTextContents()
      expect(labels.length).toBeGreaterThan(0)
      expect(labels.every((l) => !/^Microphone \d+$/.test(l))).toBe(true)
      // One prompt, for the microphone and the camera (the default layout records both), and its tracks are stopped at once.
      const asked = await page.evaluate(() => (window as unknown as { asked: MediaStreamConstraints[] }).asked)
      expect(asked).toEqual([{ audio: true, video: true }])
      expect(await page.evaluate(() => (window as unknown as { opened: MediaStream[] }).opened.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'))).toBe(true)
    } finally {
      await context.close()
    }
  }, 60_000)
})

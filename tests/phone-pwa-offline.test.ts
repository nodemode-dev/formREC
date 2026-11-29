/**
 * The phone page as an installed web app, in Chromium with a fake camera and microphone: the service worker takes the
 * shell into its cache; a recording keeps going while the connection drops (Playwright's offline mode), its chunks
 * wait in IndexedDB; the web app is then closed and opened again with the connection still down (it starts from the
 * cache and says the computer is out of reach); when the connection returns the queue is replayed to the computer in
 * order, the interrupted take is closed and saved as a library recording. A second test records a whole take with
 * the new controls (install guidance, floating controls, wake lock, orientation) and measures layout shift: it must
 * be 0. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, devices, type Browser, type BrowserContext, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.resolve(import.meta.dirname, '..', 'dist', 'shots', 'phone-pwa')
const TOKEN = 'w'.repeat(40)
const PIXEL = { ...devices['Pixel 7'], deviceScaleFactor: 1 }
let app: App
let browser: Browser
let base: string
let guest: string

beforeAll(async () => {
  vi.setConfig({ expect: { poll: { timeout: 20_000, interval: 100 } } })
  if (!existsSync(path.join(WEB, 'phone-sw.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await api('/api/guests', 'PUT', { enabled: true })
  guest = `https://127.0.0.1:${on.port}`
  // Chromium refuses a service worker script behind a certificate error even when the page was let through
  // (ignoreHTTPSErrors does not reach the worker's own fetch); --ignore-certificate-errors stands in for a phone that trusts the certificate.
  browser = await chromium.launch({ args: ['--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

async function watchShifts(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __shifts: { value: number; input: boolean }[] }
    w.__shifts = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) w.__shifts.push({ value: e.value, input: e.hadRecentInput })
    }).observe({ type: 'layout-shift', buffered: true })
  })
}
const shiftTotal = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __shifts: { value: number; input: boolean }[] }).__shifts.filter((s) => !s.input).reduce((n, s) => n + s.value, 0))

/** How many chunks the phone is holding in IndexedDB for the computer. */
const queued = (page: Page): Promise<number> =>
  page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open('formrec-phone')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const count = open.result.transaction('chunks').objectStore('chunks').count()
      count.onsuccess = () => { open.result.close(); resolve(count.result) }
    }
  }))

async function pairFresh(context: BrowserContext, name: string): Promise<Page> {
  const code = (await api('/api/guests/code', 'POST')).code as string
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  await watchShifts(page)
  await page.goto(`${guest}/phone/#pair=${code}`)
  await page.locator('[data-phone-name]').fill(name)
  await page.locator('[data-phone-pair]').tap()
  await expect.poll(() => page.locator('[data-view="phone"]').getAttribute('data-phone-step')).toBe('ready')
  return page
}

describe('the phone page as an installed web app', () => {
  it('keeps recording through a dropped connection, starts from its cache offline, and replays the queue in order', async () => {
    const context = await browser.newContext({ ...PIXEL, ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'], colorScheme: 'dark' })
    const page = await pairFresh(context, 'Pixel test')
    const root = page.locator('[data-view="phone"]')

    // The service worker is active and has taken the shell into its cache.
    await expect.poll(() => root.getAttribute('data-phone-worker')).toBe('on')
    await page.evaluate(() => navigator.serviceWorker.ready)
    const cached = await page.evaluate(async () => (await (await caches.open('formrec-phone-shell-2')).keys()).map((r) => new URL(r.url).pathname))
    for (const p of ['/phone/', '/phone/phone.js', '/phone/phone-queue.js', '/phone/phone-send.js', '/phone/manifest.webmanifest', '/app.css', '/styles/phone.css']) expect(cached, p).toContain(p)
    expect(cached.some((p) => p.startsWith('/phone/api/'))).toBe(false)
    // Add to Home Screen guidance for Android, closed, with its steps.
    const install = page.locator('[data-phone-install]:visible')
    expect(await install.getAttribute('data-phone-install')).toBe('android')
    expect(await install.locator('li').count()).toBeGreaterThanOrEqual(3)

    // Every chunk the computer confirms, in the order it was confirmed.
    const confirmed: { track: string; seq: number }[] = []
    page.on('response', (res) => {
      const m = /\/tracks\/([^/]+)\/chunks\?seq=(\d+)$/.exec(res.url())
      if (m && res.request().method() === 'POST' && res.ok()) confirmed.push({ track: decodeURIComponent(m[1]!), seq: Number(m[2]) })
    })

    await expect.poll(() => page.locator('[data-phone-preview]').evaluate((v) => (v as HTMLVideoElement).videoWidth)).toBeGreaterThan(0)
    await page.locator('[data-phone-action="record"]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step'), { timeout: 30_000 }).toBe('recording')
    await expect.poll(() => confirmed.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
    await page.screenshot({ path: path.join(SHOTS, 'recording-online.png') })
    const take = await page.evaluate(async () => ((await (await fetch('/phone/api/me')).json()) as { takes: { id: string }[] }).takes[0]!.id)
    const before = confirmed.length

    // The connection drops: chunks pile up on the phone, in the queue.
    await context.setOffline(true)
    await expect.poll(() => page.locator('[data-phone-upload]').getAttribute('data-state'), { timeout: 20_000 }).toBe('offline')
    await expect.poll(() => queued(page), { timeout: 20_000 }).toBeGreaterThanOrEqual(3)
    const held = await queued(page)
    await page.screenshot({ path: path.join(SHOTS, 'recording-offline.png') })

    // The web app is closed and opened again, still offline: it starts from the cache and says so.
    await watchShifts(page)
    await page.reload()
    await expect.poll(() => root.getAttribute('data-phone-offline'), { timeout: 20_000 }).toBe('on')
    expect(await root.getAttribute('data-phone-step')).toBe('ready')
    expect(await page.locator('[data-phone-action="record"]').isDisabled()).toBe(true)
    expect(await queued(page)).toBeGreaterThanOrEqual(held)
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SHOTS, 'reopened-offline.png') })
    expect(await shiftTotal(page)).toBeLessThan(Number.EPSILON)
    expect(confirmed.length).toBe(before)

    // The connection returns: the queue goes up, in order, from where the computer stopped; the take is closed.
    await context.setOffline(false)
    await expect.poll(() => root.getAttribute('data-phone-step'), { timeout: 40_000 }).toBe('stopped')
    await expect.poll(() => queued(page), { timeout: 40_000 }).toBe(0)
    expect(confirmed.length).toBeGreaterThan(before)
    const tracks = [...new Set(confirmed.map((c) => c.track))]
    expect(tracks.sort()).toEqual(['phone-camera', 'phone-mic'])
    for (const track of tracks) {
      // Each track's chunks were confirmed one after the other, none twice, none skipped, none out of order.
      expect(confirmed.filter((c) => c.track === track).map((c) => c.seq), track).toEqual([...Array(confirmed.filter((c) => c.track === track).length).keys()])
    }
    const state = await page.evaluate(async (id) => (await (await fetch(`/phone/api/takes/${id}`)).json()) as { tracks: { id: string; chunks: number; ended: boolean }[] }, take)
    for (const t of state.tracks) {
      expect(t.ended, t.id).toBe(true)
      expect(t.chunks, t.id).toBe(confirmed.filter((c) => c.track === t.id).length)
    }

    await expect.poll(() => page.locator('[data-phone-save]').isDisabled()).toBe(false)
    await page.locator('[data-phone-title]').fill('Recorded through a dropped connection')
    await page.locator('[data-phone-save]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step'), { timeout: 30_000 }).toBe('saved')
    const rec = await api(`/api/recordings/${(await root.getAttribute('data-saved-id'))!}`)
    expect(rec).toMatchObject({ title: 'Recorded through a dropped connection', mode: 'camera' })
    expect(rec.tracks.map((t: any) => t.id).sort()).toEqual(['phone-camera', 'phone-mic'])
    for (const t of rec.tracks) {
      expect(t.complete).toBe(true)
      expect(t.bytes).toBeGreaterThan(3000)
    }
    await context.close()
  }, 240_000)

  it('records a take with the new controls and nothing on the page moves', async () => {
    const context = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1, ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'], colorScheme: 'light' })
    const code = (await api('/api/guests/code', 'POST')).code as string
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    await watchShifts(page)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(`${guest}/phone/#pair=${code}`)
    const root = page.locator('[data-view="phone"]')
    await expect.poll(() => root.getAttribute('data-phone-step')).toBe('pair')
    expect(await page.locator('[data-phone-install]').first().getAttribute('data-phone-install')).toBe('ios')
    await page.waitForTimeout(500)
    await page.locator('[data-phone-pair]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step')).toBe('ready')
    await expect.poll(() => page.locator('[data-phone-preview]').evaluate((v) => (v as HTMLVideoElement).videoWidth)).toBeGreaterThan(0)
    expect(await root.getAttribute('data-phone-orientation')).toBe('portrait')
    // iPhone Safari words for Add to Home Screen are in the closed disclosure.
    expect(await page.locator('[data-phone-install]:visible li').first().textContent()).toMatch(/Safari/)
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SHOTS, 'ios-ready.png') })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

    await page.locator('[data-phone-action="record"]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step'), { timeout: 30_000 }).toBe('recording')
    // The floating controls sit in the page's flow, stuck to the bottom; the wake lock is requested where the browser has one.
    expect(await page.locator('[data-phone-controls]').evaluate((el) => getComputedStyle(el).position)).toBe('sticky')
    await page.waitForTimeout(1500)
    await page.locator('[data-phone-action="pause"]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step')).toBe('paused')
    await page.locator('[data-phone-action="pause"]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step')).toBe('recording')
    await page.waitForTimeout(1500)
    // Rotating the phone changes the layout only through the orientation attribute.
    await page.setViewportSize({ width: 844, height: 390 })
    await expect.poll(() => root.getAttribute('data-phone-orientation')).toBe('landscape')
    await page.screenshot({ path: path.join(SHOTS, 'ios-landscape-recording.png') })
    await page.setViewportSize({ width: 390, height: 664 })
    await expect.poll(() => root.getAttribute('data-phone-orientation')).toBe('portrait')
    await page.locator('[data-phone-action="record"]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step')).toBe('stopped')
    await expect.poll(() => page.locator('[data-phone-save]').isDisabled(), { timeout: 30_000 }).toBe(false)
    await page.locator('[data-phone-save]').tap()
    await expect.poll(() => root.getAttribute('data-phone-step'), { timeout: 30_000 }).toBe('saved')
    await page.waitForTimeout(500)
    const total = await shiftTotal(page)
    console.log(`phone page layout shift with the new controls: ${total}`)
    expect(total).toBeLessThan(Number.EPSILON)
    await context.close()
  }, 180_000)
})

/**
 * The studio in a real browser with fake camera and microphone devices: a
 * host records alone, then with a paired guest who joins over HTTPS, calls
 * the host and records itself. Needs `npm run build` (the test serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { holdWindowKey, tempDir, TEST_WINDOW, WINDOW_HEADERS } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'e'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'guest.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'], windowKey: TEST_WINDOW })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--auto-select-desktop-capture-source=Entire screen',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function hostPage(): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
  await holdWindowKey(context)
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  await page.goto(`${base}/?token=${TOKEN}#/record`)
  await page.getByRole('heading', { name: 'Studio' }).waitFor()
  return page
}

async function api(path: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...WINDOW_HEADERS, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

async function takeUntilSaved(page: Page, title: string, recordMs: number, guestCheck?: () => Promise<void>): Promise<any> {
  await page.locator('[data-inspector-tab="source"]').click()
  await page.getByPlaceholder('What this recording is').fill(title)
  await page.getByRole('button', { name: 'Record', exact: true }).click()
  await page.waitForTimeout(recordMs / 2)
  await guestCheck?.()
  await page.getByRole('button', { name: 'Pause' }).click()
  await page.waitForTimeout(600)
  await page.getByRole('button', { name: 'Resume' }).click()
  await page.keyboard.press('m')
  await page.waitForTimeout(recordMs / 2)
  await page.getByRole('button', { name: 'Stop' }).click()
  await page.getByText(/^Stopped/).waitFor({ timeout: 20_000 })
  const save = page.getByRole('button', { name: /^Save/ })
  await expect.poll(async () => (await save.textContent()) ?? '', { timeout: 20_000 }).toBe('Save')
  await save.click()
  await page.waitForURL(/#\/f\//, { timeout: 30_000 })
  const id = decodeURIComponent(page.url().split('#/f/')[1]!)
  return api(`/api/recordings/${id}`)
}

describe('studio in a browser', () => {
  it('records the host camera and microphone to their own tracks and plays them back', async () => {
    const page = await hostPage()
    await page.locator('[data-mode="camera"]').click()
    await page.getByRole('button', { name: 'Get ready' }).click()
    await page.getByText('Ready. Guests can join now.').waitFor()
    const rec = await takeUntilSaved(page, 'Solo camera', 5000)
    expect(rec.mode).toBe('camera')
    expect(rec.tracks.map((t: any) => [t.id, t.complete])).toEqual(expect.arrayContaining([['host-camera', true], ['host-mic', true]]))
    for (const t of rec.tracks) expect(t.bytes).toBeGreaterThan(1000)
    expect(rec.video).toBe('track-host-camera.webm')
    expect(rec.chapters.length).toBeGreaterThanOrEqual(1)
    await page.locator('[data-view="player"] video.main').waitFor()
    await page.getByRole('button', { name: 'Open in FormCut' }).waitFor()
    await page.context().close()
  }, 90_000)

  it('records an audio-only take with a guest who pairs over HTTPS and joins the call', async () => {
    const host = await hostPage()
    await host.locator('[data-mode="audio"]').click()
    await host.getByRole('button', { name: 'Get ready' }).click()
    await host.getByText('Ready. Guests can join now.').waitFor()
    await host.locator('[data-inspector-tab="guests"]').click()
    await host.getByText('Let guests join on this network').click()
    const link = (await host.locator('.link').first().textContent())!.trim()
    await expect.poll(async () => (await host.locator('.code').textContent())?.replace(/\D/g, '').length).toBe(6)
    const code = (await host.locator('.code').textContent())!.replace(/\D/g, '')

    const guestContext = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] })
    const guest = await guestContext.newPage()
    guest.on('pageerror', (e) => { throw e })
    await guest.goto(link)
    await guest.getByPlaceholder('123 456').fill(code)
    await guest.getByPlaceholder('Your name').fill('Ada')
    await guest.getByRole('button', { name: 'Join', exact: true }).click()
    await guest.getByRole('button', { name: 'Join with my camera and microphone' }).click()
    await guest.getByText('Waiting for the host to record').waitFor({ timeout: 15_000 })
    await host.locator('.people .here', { hasText: 'Ada' }).waitFor({ timeout: 10_000 })
    await host.locator('.tiles video').first().waitFor({ timeout: 20_000 })

    const rec = await takeUntilSaved(host, 'Pod with Ada', 6000, async () => {
      await guest.locator('.state', { hasText: /^Recording$/ }).waitFor({ timeout: 10_000 })
    })
    await guest.getByText('Sent: the host has your recording').waitFor({ timeout: 20_000 })
    const ids = rec.tracks.map((t: any) => t.id)
    expect(ids).toContain('host-mic')
    expect(ids.some((id: string) => /^g[0-9a-f]{16}-mic$/.test(id))).toBe(true)
    // audio-only: the guest's camera stays off, so there is no picture at all
    expect(ids.some((id: string) => id.endsWith('-camera'))).toBe(false)
    expect(rec.video).toBeUndefined()
    expect(rec.mode).toBe('audio')
    const guestMic = rec.tracks.find((t: any) => t.kind === 'mic' && !t.host)
    expect(guestMic.person).toBe('Ada')
    expect(guestMic.complete).toBe(true)
    expect(Math.abs(guestMic.offsetMs)).toBeLessThan(3000)
    await guestContext.close()
    await host.context().close()
  }, 120_000)

  it('records screen, camera and a guest camera, with the camera as a bubble in the player', async () => {
    const host = await hostPage()
    await host.locator('[data-mode="screen"]').click()
    await host.getByRole('button', { name: 'Get ready' }).click()
    await host.getByText('Ready. Guests can join now.').waitFor({ timeout: 15_000 })
    await host.locator('.composed video.bubble').waitFor()
    const guests = await api('/api/guests')
    if (!guests.enabled) await api('/api/guests', 'PUT', { enabled: true })
    const { links } = await api('/api/guests')
    const { code } = await api('/api/guests/code', 'POST')
    const guestContext = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] })
    const guest = await guestContext.newPage()
    await guest.goto(links[0])
    await guest.getByPlaceholder('123 456').fill(code)
    await guest.getByRole('button', { name: 'Join', exact: true }).click()
    await guest.getByRole('button', { name: 'Join with my camera and microphone' }).click()
    await host.locator('.tiles video').first().waitFor({ timeout: 20_000 })
    const rec = await takeUntilSaved(host, 'Screen with guest', 5000)
    const kinds = rec.tracks.map((t: any) => `${t.host ? 'host' : 'guest'}-${t.kind}`).sort()
    expect(kinds).toEqual(['guest-camera', 'guest-mic', 'host-camera', 'host-mic', 'host-screen'])
    expect(rec.video).toBe('track-host-screen.webm')
    // The studio (with its own preview bubble) stays mounted until the player has fetched the recording: wait on the player view.
    const player = host.locator('[data-view="player"]')
    await player.locator('.composed video.bubble').waitFor()
    expect(await player.locator('.tiles video').count()).toBe(1)
    await guestContext.close()
    await host.context().close()
  }, 120_000)
})

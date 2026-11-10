/**
 * Settings, Public link and the Share dialog's "Make a public link" in Chromium against the real app with a fake
 * cloudflared: turn the tunnel on (the link appears, Copy works), see it in the Share dialog before the LAN link, turn it
 * off, switch provider, save a token (write-only), and measure layout shift (4x CPU throttling) while the section loads,
 * the status changes and the provider changes: it must be 0. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'
import { writeFakeCloudflared } from './tunnel-fake.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.resolve(import.meta.dirname, '..', 'dist', 'shots', 'tunnel')
const TOKEN = 'u'.repeat(40)
let app: App
let browser: Browser
let base: string
const shifts: Record<string, number> = {}

beforeAll(async () => {
  vi.setConfig({ expect: { poll: { timeout: 15_000, interval: 100 } } })
  if (!existsSync(path.join(WEB, 'styles', 'tunnel.css'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  process.env['FORMREC_TUNNEL_PORT'] = '0'
  process.env['FAKE_CF_DIR'] = await tempDir('formrec-tunnel-fake-')
  const dataDir = await tempDir('formrec-tunnel-e2e-')
  await writeFakeCloudflared(path.join(dataDir, 'bin'))
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const library = app.features.library
  await library.prepare('tour')
  await writeFile(path.join(library.folder('tour'), 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]))
  await library.save({
    formrec: 1, id: 'tour', title: 'Tunnel tour', summary: 'About it', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 20_000,
    chapters: [{ stepId: 'a', title: 'Opening', say: 'Hello', startMs: 0, endMs: 20_000, code: [] }],
  })
  await api('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
  delete process.env['FORMREC_TUNNEL_PORT']
})

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

async function watchShifts(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const w = window as unknown as { __shifts: { value: number; input: boolean }[] }
    w.__shifts = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources: { node?: Element }[] }[]) {
        w.__shifts.push({ value: e.value, input: e.hadRecentInput })
        if (!e.hadRecentInput) console.log(`layout-shift ${e.value} ${e.sources.map((s) => s.node ? `${s.node.nodeName}.${(s.node as Element).className}` : '?').join(',')}`)
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
}
const shiftTotal = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __shifts: { value: number; input: boolean }[] }).__shifts.filter((s) => !s.input).reduce((n, s) => n + s.value, 0))

describe('Settings, Public link', () => {
  it('turns the tunnel on and off, shows and copies the link, switches provider and keeps the token write-only, with no layout shift', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark', permissions: ['clipboard-read', 'clipboard-write'] })
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    page.on('console', (m) => { if (m.text().startsWith('layout-shift')) console.log(m.text()) })
    await watchShifts(page)
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.locator('[data-home-settings]').click()
    await page.locator('[data-menu="home-settings"] [data-settings-open]:visible').first().click()
    await page.waitForTimeout(600)
    const opened = await shiftTotal(page)
    await page.locator('[data-settings-tab="public-link"]').click()
    const root = page.locator('[data-tunnel-settings]')
    await root.waitFor()
    await expect.poll(() => root.locator('[data-tunnel-state]').getAttribute('data-tunnel-state')).toBe('off')
    await expect.poll(() => root.locator('[data-tunnel-cf]').textContent()).toContain('Found')
    const box = async (sel: string) => (await root.locator(sel).boundingBox())!
    const sizes = async () => ({ page: (await root.boundingBox())!.height, url: await box('[data-tunnel-url]'), panels: (await box('[data-tunnel-panels]')).height })
    const before = await sizes()
    expect(await root.locator('[data-tunnel-url]').textContent()).toContain('No link')
    expect(await root.locator('[data-tunnel-changes]').textContent()).toContain('changes every time it starts')
    await page.screenshot({ path: path.join(SHOTS, 'off.png') })

    await root.locator('[data-tunnel-toggle]').click()
    await expect.poll(() => root.locator('[data-tunnel-state]').getAttribute('data-tunnel-state')).toBe('running')
    await expect.poll(() => root.locator('[data-tunnel-url]').textContent()).toBe('https://fake-1.trycloudflare.com')
    await expect.poll(() => root.locator('[data-tunnel-toggle]').textContent()).toBe('Turn off')
    await root.locator('[data-tunnel-copy]').click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://fake-1.trycloudflare.com')
    await page.screenshot({ path: path.join(SHOTS, 'on.png') })
    expect(await sizes()).toEqual(before)

    // Provider: the other providers' fields take the same place.
    await root.locator('[data-tunnel-provider]').selectOption('named')
    await expect.poll(async () => (await api('/api/tunnel')).settings.provider).toBe('named')
    await expect.poll(() => root.locator('[data-tunnel-panel="named"]').getAttribute('data-active')).toBe('true')
    expect(await root.locator('[data-tunnel-changes]').textContent()).toContain('keeps its link')
    await root.locator('[data-tunnel-token]').fill('eyJhIjoiZmFrZSIsInQiOiJ0b2tlbiJ9AAAAAAAAAAAAAAAA')
    await root.locator('[data-tunnel-token-save]').click()
    await expect.poll(() => root.locator('[data-tunnel-token-state]').textContent()).toBe('A token is saved.')
    expect(await root.locator('[data-tunnel-token]').inputValue()).toBe('')
    expect(JSON.stringify(await api('/api/tunnel'))).not.toContain('eyJhIjoi')
    await page.screenshot({ path: path.join(SHOTS, 'named.png') })
    await root.locator('[data-tunnel-provider]').selectOption('custom')
    await expect.poll(() => root.locator('[data-tunnel-panel="custom"]').getAttribute('data-active')).toBe('true')
    await root.locator('[data-tunnel-field="custom.preset"]').selectOption('ngrok')
    await expect.poll(async () => (await api('/api/tunnel')).settings.custom.command).toBe('ngrok http {port} --log stdout')
    await expect.poll(() => root.locator('[data-tunnel-field="custom.command"]').inputValue()).toBe('ngrok http {port} --log stdout')
    await root.locator('[data-tunnel-provider]').selectOption('quick')
    await expect.poll(() => root.locator('[data-tunnel-panel="quick"]').getAttribute('data-active')).toBe('true')
    expect(await sizes()).toEqual(before)

    await root.locator('[data-tunnel-toggle]').click()
    await expect.poll(() => root.locator('[data-tunnel-state]').getAttribute('data-tunnel-state')).toBe('off')
    await expect.poll(() => root.locator('[data-tunnel-url]').textContent()).toContain('No link')
    shifts['settings'] = (await shiftTotal(page)) - opened
    await context.close()
  }, 90_000)
})

describe('the Share dialog', () => {
  it('offers "Make a public link" while the tunnel is off, then shows the tunnel link before the LAN link', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' })
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    page.on('console', (m) => { if (m.text().startsWith('layout-shift')) console.log(`share ${m.text()}`) })
    await watchShifts(page)
    await api('/api/tunnel/stop', 'POST')
    await api('/api/share/recordings/tour', 'PUT', { privacy: 'link' })
    await page.goto(`${base}/?token=${TOKEN}#/f/tour`)
    await page.locator('[data-share-open]').waitFor()
    await page.locator('[data-share-open]').click()
    const dialog = page.locator('[data-share-modal]')
    await expect.poll(async () => (await dialog.locator('[data-share-link]').inputValue()).startsWith('https://')).toBe(true)
    const lanLink = await dialog.locator('[data-share-link]').inputValue()
    expect(lanLink).not.toContain('trycloudflare')
    const make = dialog.locator('[data-tunnel-make]')
    await expect.poll(() => make.getAttribute('data-state')).toBe('off')
    await expect.poll(() => make.isEnabled()).toBe(true)
    const slotBefore = await dialog.locator('[data-share-public-slot]').boundingBox()
    const linkBefore = await dialog.locator('[data-share-link]').boundingBox()
    await page.waitForTimeout(400)
    const base0 = await shiftTotal(page)
    await make.click()
    await expect.poll(async () => await dialog.locator('[data-share-link]').inputValue(), { timeout: 20_000 }).toMatch(/^https:\/\/fake-\d+\.trycloudflare\.com\/v\/[A-Za-z0-9_-]{22}$/)
    await expect.poll(() => make.isDisabled()).toBe(true)
    await expect.poll(() => dialog.locator('[data-tunnel-share-text]').textContent()).toContain('A public link is on')
    await page.screenshot({ path: path.join(SHOTS, 'share-on.png') })
    expect(await dialog.locator('[data-share-public-slot]').boundingBox()).toEqual(slotBefore)
    expect(await dialog.locator('[data-share-link]').boundingBox()).toEqual(linkBefore)
    expect(await dialog.locator('[data-share-embed]').inputValue()).toContain('trycloudflare.com/e/')
    shifts['share'] = (await shiftTotal(page)) - base0
    expect((await api('/api/share/recordings/tour')).links[1]).toBe(lanLink)
    await api('/api/tunnel/stop', 'POST')
    await context.close()
    console.log(`layout shift (4x CPU): ${JSON.stringify(shifts)}`)
    for (const [view, value] of Object.entries(shifts)) expect(value, view).toBe(0)
  }, 90_000)
})

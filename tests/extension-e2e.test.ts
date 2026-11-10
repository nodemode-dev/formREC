/**
 * The unpacked extension loaded in Chromium (a persistent context with --load-extension): the popup pairs with a code
 * from FormRec's API, records a take into FormRec with its scoped token (the same lib/record.js the offscreen document
 * and the recorder window use), lists it, and forgets a revoked pairing. On a GitHub page (served locally through
 * Playwright's router), the content script adds the record button to the compose box, inserts a saved take's link,
 * and plays a FormRec link inline. Settings' Browser extension section is drawn with no layout shift.
 * Needs `npm run build` (the server serves dist/web). Screenshots go to FORMREC_SHOTS (default: the OS temp folder).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type BrowserContext, type Page, type Worker } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const EXT = path.join(ROOT, 'extension')
const SHOTS = process.env.FORMREC_SHOTS ?? path.join(os.tmpdir(), 'formrec-extension-shots')
const TOKEN = 'x'.repeat(40)
let app: App
let base: string
let context: BrowserContext
let worker: Worker
let extId: string

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'extension.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  context = await chromium.launchPersistentContext(await tempDir('formrec-profile-'), {
    channel: 'chromium',
    headless: true,
    deviceScaleFactor: 1,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  extId = new URL(worker.url()).host
}, 60_000)

afterAll(async () => {
  await context?.close()
  await app?.close()
})

async function popup(): Promise<Page> {
  const page = await context.newPage()
  await page.setViewportSize({ width: 340, height: 560 })
  await page.goto(`chrome-extension://${extId}/popup.html`)
  return page
}

describe('the FormRec extension in Chromium', () => {
  let recordingId = ''
  let recordingTitle = ''

  it('loads as a Manifest V3 extension with its service worker', () => {
    expect(worker.url()).toBe(`chrome-extension://${extId}/background.js`)
  })

  it('pairs from the popup with a code from Settings', async () => {
    const page = await popup()
    await page.locator('[data-view-pane="pair"]').waitFor()
    await page.screenshot({ path: path.join(SHOTS, 'extension-popup-pair.png') })
    await page.fill('[data-pair-code]', 'not a code')
    await page.click('[data-action="pair"]')
    await expect.poll(() => page.locator('[data-pair-status]').getAttribute('data-tone')).toBe('error')
    const code = await api('/api/extension/code', 'POST')
    await page.fill('[data-pair-code]', code.pairing)
    await page.click('[data-action="pair"]')
    await page.locator('[data-view-pane="record"]').waitFor()
    const browsers = await api('/api/extension/browsers')
    expect(browsers.browsers).toHaveLength(1)
    expect(browsers.browsers[0].browser).toBe('chrome')
    // The stored token is the extension's own, never the main one.
    const stored = await worker.evaluate(async () => (await chrome.storage.local.get('formrec.pairing'))['formrec.pairing'])
    expect(stored.token).toMatch(/^fre_/)
    expect(stored.token).not.toBe(TOKEN)
    await page.close()
  })

  it('records a take into FormRec with the extension token, and lists it', async () => {
    const page = await popup()
    await page.locator('[data-view-pane="record"]').waitFor()
    // A string, so the test runner does not rewrite the page's dynamic imports.
    const saved = (await page.evaluate(`(async () => {
      const { Take } = await import('./lib/record.js')
      const { pairing } = await import('./lib/client.js')
      const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 })
      const g = canvas.getContext('2d')
      let n = 0
      const timer = setInterval(() => { g.fillStyle = 'hsl(' + ((n += 12) % 360) + ' 70% 50%)'; g.fillRect(0, 0, 320, 180) }, 50)
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true })
      const take = new Take(await pairing(), 'Tab recorded by the extension', 'screen', { screen: canvas.captureStream(20), mic })
      await take.start()
      await new Promise((r) => setTimeout(r, 2500))
      const rec = await take.stop()
      clearInterval(timer)
      return rec
    })()`)) as { id: string; title: string; tracks?: { kind: string; bytes: number }[] }
    expect(saved.title).toBe('Tab recorded by the extension')
    expect(saved.tracks?.map((t) => t.kind).sort()).toEqual(['mic', 'screen'])
    expect(saved.tracks?.every((t) => t.bytes > 0)).toBe(true)
    recordingId = saved.id
    recordingTitle = saved.title
    const all = await api('/api/recordings')
    expect(all.some((r: any) => r.id === saved.id)).toBe(true)
    await page.reload()
    await page.locator(`[data-recent-id="${saved.id}"]`).waitFor()
    await page.screenshot({ path: path.join(SHOTS, 'extension-popup-record.png') })
    await page.close()
  })

  it('adds a record button to a GitHub compose box, inserts the link, and plays FormRec links inline', async () => {
    const port = new URL(base).port
    const link = `http://127.0.0.1:${port}/#/f/${recordingId}`
    await context.route('https://github.com/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><title>Issue 1</title><style>body{font:14px system-ui;margin:24px;max-width:760px}textarea{width:100%;height:140px;box-sizing:border-box}</style></head><body>
        <h1>Bug: the save button does nothing</h1>
        <p>Here is a walkthrough: <a href="${link}" data-test-link>${link}</a></p>
        <form><textarea name="comment[body]" data-test-compose placeholder="Leave a comment"></textarea></form></body></html>`,
    }))
    const page = await context.newPage()
    await page.setViewportSize({ width: 900, height: 760 })
    await page.goto('https://github.com/acme/app/issues/1')
    await page.locator('[data-formrec-record="github"]').waitFor({ state: 'attached' })
    await page.locator('[data-formrec-card="local"]').waitFor({ state: 'attached' })
    const frame = await expect.poll(() => page.frames().find((f) => f.url().includes('/player.html'))?.url()).toContain(`id=${recordingId}`)
    void frame
    const player = page.frames().find((f) => f.url().includes('/player.html'))!
    await expect.poll(() => player.locator('[data-player-title]').textContent()).toBe(recordingTitle)
    await expect.poll(() => player.locator('[data-player-video]').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(0)
    // The compose box's button opens the recorder window for this tab; when the take is saved there, the service
    // worker makes its link and inserts it into the compose box the button belongs to. (The button is in a closed
    // shadow root, so it is clicked by position; the take itself is the one recorded above.)
    const box = (await page.locator('[data-formrec-record="github"]').boundingBox())!
    const opened = context.waitForEvent('page')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    const recorder = await opened
    await recorder.waitForLoadState()
    expect(recorder.url()).toContain('/recorder.html?mode=screen&compose=')
    await recorder.evaluate(`chrome.runtime.sendMessage({ type: 'recorder-saved', recording: { id: ${JSON.stringify(recordingId)}, title: ${JSON.stringify(recordingTitle)} }, composeTab: new URLSearchParams(location.search).get('compose') })`)
    await recorder.close()
    await expect.poll(() => page.inputValue('[data-test-compose]')).toBe(`[${recordingTitle}](${link})`)
    await page.screenshot({ path: path.join(SHOTS, 'extension-github.png') })
    await page.close()
  })

  it('shows the Browser extension section in Settings without layout shift', async () => {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 820 })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.addInitScript(() => {
      ;(window as any).__shift = 0
      ;(window as any).__shifted = []
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as any[]) {
          if (e.hadRecentInput) continue
          ;(window as any).__shift += e.value
          for (const s of e.sources ?? []) (window as any).__shifted.push(`${s.node?.nodeName}.${s.node?.className ?? ''}`)
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.click('[data-tool="settings"]')
    await page.click('[data-settings-tab="extension"]')
    await page.locator('[data-extension-browser]').first().waitFor()
    await page.click('[data-extension-make]')
    await expect.poll(() => page.locator('[data-extension-code]').textContent()).toMatch(/^\d+-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    await page.waitForTimeout(300)
    const shift = await page.evaluate(() => (window as any).__shift as number)
    process.stdout.write(`extension settings layout shift: ${shift} ${JSON.stringify(await page.evaluate(() => (window as any).__shifted))}\n`)
    expect(shift).toBeLessThan(0.001)
    await page.locator('[data-settings-page="extension"]').screenshot({ path: path.join(SHOTS, 'extension-settings.png') })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    await page.close()
  })

  it('forgets a pairing revoked in Settings', async () => {
    const { browsers } = await api('/api/extension/browsers')
    await api(`/api/extension/browsers/${browsers[0].id}`, 'DELETE')
    const page = await popup()
    await page.locator('[data-view-pane="pair"]').waitFor()
    expect(await page.locator('[data-pair-status]').getAttribute('data-tone')).toBe('error')
    await page.close()
  })
})

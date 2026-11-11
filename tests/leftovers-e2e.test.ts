/**
 * The 0.4.0 leftovers in Chromium (needs `npm run build`; serves dist/web), at 4x CPU throttling with the layout-shift
 * observer:
 * - the duplicate Settings rows are gone (integrations' "Show poster and summary", engage Notifications' "Your name")
 *   and the workspace's own rows (Policies, Link previews; People, Your name) edit the same settings;
 * - the player's action row and the library card menu each have ONE export control (data-export-control): the main
 *   part downloads the MP4 through edit's exporter, the caret opens a menu of the export dialog's options and the
 *   package, reachable and closable with the keyboard, with no layout shift.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { mediaTools } from '../src/features/library/media.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'm'.repeat(40)
let app: App
let browser: Browser
let page: Page
let base: string
let id = ''
let hasFfmpeg = false

async function call(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}
const poll = <T>(fn: () => Promise<T> | T) => expect.poll(fn, { timeout: 45_000, interval: 250 })
const cls = (): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)
const open = (hash: string): Promise<unknown> => page.goto(`${base}/?token=${TOKEN}${hash}`)

async function settingsPage(section: string): Promise<void> {
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
  await page.locator(`[data-settings-tab="${section}"]`).click()
  await page.locator(`[data-settings-page="${section}"]`).waitFor({ state: 'visible' })
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'export-control.js'))) throw new Error('run npm run build first')
  const dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  hasFfmpeg = (await mediaTools()).ffmpeg
  if (hasFfmpeg) {
    const clip = path.join(await tempDir('formrec-leftovers-e2e-'), 'clip.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip])
    const res = await fetch(`${base}/api/library/import?name=${encodeURIComponent('Export clip.mp4')}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(clip) })
    id = ((await res.json()) as { recording: { id: string } }).recording.id
  }
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number; __sources: string[] }
    w.__cls = 0
    w.__sources = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources: { node?: Element }[] })[]) {
        if (e.hadRecentInput) continue
        w.__cls += e.value
        w.__sources.push(`${e.value}: ${e.sources.map((s) => s.node?.nodeName ?? 'unknown').join(',')}`)
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { throw e })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
}, 120_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('one Settings row for each workspace setting', () => {
  it('has no second link-previews switch in Integrations and no second name in Notifications', async () => {
    await open('#/')
    await settingsPage('integrations')
    await page.locator('[data-integrations-settings]').waitFor()
    expect(await page.locator('[data-ig-previews]').count()).toBe(0)
    expect(await page.locator('[data-ig-public-base]').count()).toBe(1)
    await settingsPage('notifications')
    await page.locator('[data-engage-settings]').waitFor()
    expect(await page.locator('[data-eg-pref="ownerName"]').count()).toBe(0)
    expect(await page.locator('[data-eg-pref="ownerEmail"]').count()).toBe(1)
    expect(await cls()).toBe(0)
  })

  it('the workspace\'s Link previews row is the one switch for integrations\' messages', async () => {
    await open('#/')
    await settingsPage('policies')
    const select = page.locator('[data-ws-policy="previews"]')
    await select.waitFor()
    await select.selectOption('off')
    await poll(async () => (await call('/api/integrations')).previews).toBe(false)
    await select.selectOption('public')
    await poll(async () => (await call('/api/integrations')).previews).toBe(true)
    expect(await cls()).toBe(0)
  })

  it('the workspace\'s Your name row is the one name on comments', async () => {
    await open('#/')
    await settingsPage('people')
    const name = page.locator('[data-ws-field="account-name"]')
    await name.waitFor()
    await name.fill('Mack Tester')
    await name.dispatchEvent('change')
    await poll(async () => (await call('/api/engage/settings')).ownerName).toBe('Mack Tester')
    expect(await cls()).toBe(0)
  })
})

describe('one export control', () => {
  it('the player has one: the MP4 downloads from its main part and its menu offers the dialog\'s options', async (t) => {
    if (!hasFfmpeg) return t.skip()
    await open(`#/f/${id}`)
    const control = page.locator('[data-export-control]')
    await control.waitFor()
    expect(await control.count()).toBe(1)
    expect(await page.locator('[data-player-download], [data-documents-export]').count()).toBe(0)
    const before = await control.boundingBox()

    // The main part: render (when the version has no MP4 yet) and download.
    const download = page.waitForEvent('download', { timeout: 90_000 })
    await control.locator('[data-export-main]').click()
    expect((await download).suggestedFilename()).toBe(`${id}.mp4`)
    await page.locator('[data-export-main]:not([disabled])').waitFor()
    expect(await control.locator('[data-export-main] .rv-label').textContent()).toBe('Download MP4')

    // The caret by keyboard: ArrowDown opens and focuses the first option, ArrowDown moves, Escape closes.
    const toggle = control.locator('[data-export-toggle]')
    await toggle.focus()
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    await page.keyboard.press('ArrowDown')
    expect(await toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-export-item'))).toBe('dialog')
    await page.keyboard.press('ArrowDown')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-export-item'))).toBe('webm')
    await page.keyboard.press('Escape')
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-export-toggle'))).toBe(true)

    // An option opens the export dialog with that format chosen; Enter on the first option opens it as it is.
    await toggle.click()
    await control.locator('[data-export-item="webm"]').click()
    const dialog = page.locator('[data-documents-dialog="export"]')
    await dialog.waitFor()
    expect(await dialog.locator('[data-documents-field="format"]').inputValue()).toBe('webm')
    await dialog.locator('[data-documents-close]').click()
    await toggle.focus()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await dialog.waitFor()
    expect(await dialog.locator('[data-documents-field="format"]').inputValue()).toBe('mp4')
    await dialog.locator('[data-documents-close]').click()

    // The package is an item of the same menu.
    await toggle.click()
    const pack = page.waitForEvent('download')
    await control.locator('[data-export-item="package"]').click()
    expect((await pack).suggestedFilename()).toMatch(/\.frec$/)

    // Nothing moved: the control kept its box through the render, the menu and the label changes.
    const after = await control.boundingBox()
    expect(after).toEqual(before)
    expect(await page.evaluate(() => (window as unknown as { __sources: string[] }).__sources)).toEqual([])
    expect(await cls()).toBe(0)
    // And the More menu does not offer it a second time.
    await page.locator('[data-player-more] summary').click()
    const more = await page.$$eval('[data-player-more] [data-recording-action]', (b) => b.map((x) => x.getAttribute('data-recording-action')))
    expect(more).not.toContain('documents-export')
    expect(more).not.toContain('documents-package')
  }, 180_000)

  it('the library card menu has the same control, with the same parts', async (t) => {
    if (!hasFfmpeg) return t.skip()
    await open('#/library')
    const card = page.locator(`[data-recording="${id}"]`)
    await card.waitFor()
    await card.locator('[data-library-card-menu] summary').click()
    const control = card.locator('[data-export-control]')
    expect(await control.count()).toBe(1)
    expect(await card.locator('[data-recording-action="documents-package"], [data-recording-action="documents-export"]').count()).toBe(0)
    const toggle = control.locator('[data-export-toggle]')
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    await toggle.click()
    expect(await toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await control.locator('[data-export-item]').evaluateAll((items) => items.map((i) => i.getAttribute('data-export-item')))).toEqual(['dialog', 'webm', 'm4a', 'wav', 'package'])
    await control.locator('[data-export-item="m4a"]').click()
    const dialog = page.locator('[data-documents-dialog="export"]')
    await dialog.waitFor()
    expect(await dialog.locator('[data-documents-field="format"]').inputValue()).toBe('m4a')
    await dialog.locator('[data-documents-close]').click()
    expect(await cls()).toBe(0)
  }, 90_000)
})

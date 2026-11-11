/**
 * The editor in Chromium against the built client (dist/web, so run `npm run build` first): it opens with nothing
 * moving (layout shift measured at 4x CPU throttling), cuts a selection and transcript words, reverts, exports, and the
 * player offers Edit and plays the edited version. Screenshots go to FORMREC_SHOTS when set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { editLibrary } from './edit-helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'd'.repeat(40)
const SHOTS = process.env.FORMREC_SHOTS
let app: App
let browser: Browser
let base: string
let ids: Awaited<ReturnType<typeof editLibrary>>

function report(line: string): void {
  if (SHOTS) appendFileSync(path.join(SHOTS, 'edit-layout-shift.txt'), `${line}\n`)
}

const built = existsSync(path.join(WEB, 'edit-editor.js'))

beforeAll(async () => {
  if (!built) return
  process.env.FORMREC_EDIT_POSTERS = '0'
  ids = await editLibrary()
  app = createApp({ dataDir: ids.dir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 120_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function open(hash: string): Promise<{ page: Page; shift: () => Promise<number> }> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 })
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number }
    w.__cls = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) w.__cls += e.value
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.goto(`${base}/?token=${TOKEN}#${hash}`)
  return { page, shift: () => page.evaluate(() => (window as unknown as { __cls: number }).__cls) }
}

describe.skipIf(!built)('the editor', () => {
  it('opens complete, with no layout shift while the waveform and filmstrip arrive', async () => {
    const { page, shift } = await open(`/edit/${ids.studio}`)
    await page.locator('[data-edit-root]').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-edit-seg="0"]')?.getAttribute('style')?.includes('url(') === true, undefined, { timeout: 30_000 })
    await page.locator('[data-edit-ffmpeg="found"]').waitFor({ timeout: 30_000 })
    await expect.poll(() => page.locator('[data-edit-word]').count(), { timeout: 30_000 }).toBe(7)
    expect(await page.locator('[data-edit-ffmpeg="found"]').count()).toBe(1)
    const cls = await shift()
    report(`edit view layout shift (4x CPU): ${cls}`)
    expect(cls).toBeLessThan(0.001)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'edit-editor.png') })
    await page.close()
  }, 120_000)

  it('cuts a selection and transcript words, keeps versions, reverts and exports', async () => {
    const { page, shift } = await open(`/edit/${ids.studio}`)
    await page.locator('[data-edit-root]').waitFor()
    const box = (await page.locator('[data-edit-timeline]').boundingBox())!
    await page.mouse.move(box.x + box.width * 0.4, box.y + 20)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.6, box.y + 20, { steps: 5 })
    await page.mouse.up()
    await page.locator('[data-edit-delete]').click()
    await page.locator('[data-edit-current="1"]').waitFor()
    expect(await page.locator('[data-edit-seg]').count()).toBe(2)
    await page.locator('[data-edit-word="1"]').click()
    await page.locator('[data-edit-words-delete]').click()
    await page.locator('[data-edit-current="2"]').waitFor()
    expect(await page.locator('[data-edit-word="1"].is-cut').count()).toBe(1)
    await page.locator('[data-edit-tab="enhance"]').click()
    await page.locator('[data-edit-bg]').selectOption('gradient')
    await page.locator('[data-edit-current="3"]').waitFor()
    await page.locator('[data-edit-tab="versions"]').click()
    expect(await page.locator('[data-edit-version]').count()).toBe(4)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'edit-versions.png') })
    await page.locator('[data-edit-restore="2"]').click()
    await page.locator('[data-edit-current="4"]').waitFor()
    await page.locator('[data-edit-tab="export"]').click()
    await page.locator('[data-edit-height]').selectOption('360')
    await page.locator('[data-edit-export]').click()
    await page.locator('[data-edit-download][aria-disabled="false"]').waitFor({ timeout: 90_000 })
    expect(await page.locator('[data-edit-outputs] a').count()).toBeGreaterThan(0)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'edit-export.png') })
    await page.locator('[data-edit-tab="cleanup"]').click()
    await page.locator('[data-edit-find="silences"]').click()
    await page.locator('[data-edit-sug="0"]').waitFor()
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'edit-cleanup.png') })
    report(`edit view layout shift after edits, user input excluded (4x CPU): ${await shift()}`)
    await page.close()
  }, 180_000)

  it('gives the player an Edit action and the Edited switch, without moving anything', async () => {
    const { page, shift } = await open(`/f/${ids.studio}`)
    await page.locator('[data-player-edit]').waitFor()
    await page.locator('[data-edit-toggle]:not(.is-off)').waitFor()
    expect(await page.locator('[data-export-control] [data-export-main]').count()).toBe(1)
    expect(await page.locator('[data-player-download]').count()).toBe(0)
    await page.waitForTimeout(500)
    const cls = await shift()
    report(`player layout shift (4x CPU): ${cls}`)
    expect(cls).toBeLessThan(0.001)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'edit-player.png') })
    await page.locator('[data-player-more] summary').click()
    expect(await page.locator('[data-recording-action="duplicate"]').count()).toBe(1)
    await page.close()
  }, 60_000)
})

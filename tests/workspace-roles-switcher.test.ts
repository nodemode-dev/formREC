/**
 * The title-bar workspace switcher in Chromium (R4-22): it lists the workspaces, switching one records it as the one that
 * opens next, the neighbours in the title bar do not move, and layout shift stays 0 at 4x CPU throttling from the first
 * paint through opening the menu and switching. Also the roles section of Settings draws its seats and role selects.
 * Needs `npm run build` (the test serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { addPeople } from '../src/features/workspace/people.js'
import { addProfile } from '../src/features/workspace/profiles.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env.FORMREC_SHOTS ?? path.join(os.tmpdir(), 'formrec-workspace-shots')
const TOKEN = 'k'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'workspace-api.js'))) throw new Error('run npm run build first')
  const dir = await tempDir()
  app = createApp({ dataDir: dir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await addProfile(dir, { name: 'Client work with a rather long name' })
  await addPeople(dir, [{ name: 'Ann Lee', email: 'ann@example.com', role: 'creator' }, { name: 'Bo Chen', email: 'bo@example.org', role: 'admin' }])
  browser = await chromium.launch()
  await mkdir(SHOTS, { recursive: true })
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('the workspace switcher in a browser', () => {
  it('lists the workspaces and switches without moving anything', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.addInitScript(() => {
      const w = window as unknown as { __cls: number; __shifts: string[] }
      w.__cls = 0
      w.__shifts = []
      new PerformanceObserver((l) => {
        for (const e of l.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
          if (e.hadRecentInput) continue
          w.__cls += e.value
          w.__shifts.push(String((e.sources?.[0]?.node as Element | undefined)?.className ?? '?'))
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(`${base}/?token=${TOKEN}#/`)
    const button = page.locator('[data-ws-switcher-button]')
    const settings = page.locator('[data-tool="settings"]')
    await button.waitFor()
    const box = async (loc: typeof button) => (await loc.boundingBox())!
    const switcherBefore = await box(button)
    const settingsBefore = await box(settings)
    await page.locator('[data-ws-switcher-name]').filter({ hasText: 'Personal' }).waitFor()

    await button.click()
    await page.locator('[data-ws-switch]').first().waitFor({ state: 'attached' })
    expect(await page.locator('[data-ws-switch]').count()).toBe(2)
    expect(await page.locator('[data-ws-switch][aria-checked="true"]').count()).toBe(1)

    await page.locator('[data-ws-switch]').filter({ hasText: 'Client work' }).click()
    await page.locator('[data-ws-switcher-note]').filter({ hasText: /opens the next time|is open/ }).waitFor({ state: 'attached' })
    const profiles = (await (await fetch(`${base}/api/workspace/profiles`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { profiles: { name: string; active: boolean }[] }
    expect(profiles.profiles.find((p) => p.active)?.name).toBe('Client work with a rather long name')

    expect((await box(button)).width).toBe(switcherBefore.width)
    expect(await box(settings)).toEqual(settingsBefore)
    const cls = await page.evaluate(() => {
      const w = window as unknown as { __cls: number; __shifts: string[] }
      return { __cls: w.__cls, __shifts: w.__shifts }
    })
    await writeFile(path.join(SHOTS, 'switcher-layout-shift.txt'), `workspace switcher layout shift at 4x CPU: ${cls.__cls.toFixed(4)} ${JSON.stringify(cls.__shifts)}\n`)
    expect(cls.__cls).toBe(0)
    expect(errors).toEqual([])
    await page.screenshot({ path: path.join(SHOTS, 'workspace-switcher.png'), clip: { x: 0, y: 0, width: 1280, height: 320 } })
    await page.close()
  })

  it('draws the roles and seats section in Settings in place', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.locator('[data-tool="settings"]').click()
    await page.locator('dialog[data-settings][open]').waitFor()
    await page.locator('[data-settings-tab="roles"]').click()
    await page.locator('[data-ws="roles"]').waitFor()
    await page.locator('[data-ws="roles"] [data-roles-person]').first().waitFor({ state: 'attached' })
    const roleSelects = await page.locator('[data-ws="roles"] select[data-roles-field="person-role"]').count()
    expect(roleSelects).toBeGreaterThanOrEqual(2)
    const before = await page.locator('[data-ws="roles"]').boundingBox()
    await page.locator('[data-ws="roles"] select[data-roles-field="person-role"]').first().selectOption('viewer')
    await page.locator('[data-ws-status="roles"]').filter({ hasText: /\S/ }).waitFor()
    expect((await page.locator('[data-ws="roles"]').boundingBox())?.width).toBe(before?.width)
    await page.locator('dialog[data-settings]').screenshot({ path: path.join(SHOTS, 'workspace-roles.png') })
    expect(errors).toEqual([])
    await page.close()
  })
})

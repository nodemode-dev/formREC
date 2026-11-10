/**
 * The workspace feature's Settings sections in Chromium: each section is drawn with seeded data, a screenshot of each
 * is saved (FORMREC_SHOTS, default the system temp folder), and layout shift is measured at 4x CPU throttling from
 * the first paint through opening Settings and visiting every section. Also the client's pure helpers.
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
import { addPeople, addGroup } from '../src/features/workspace/people.js'
import { addProfile } from '../src/features/workspace/profiles.js'
import { logActivity } from '../src/features/workspace/activity.js'
import { setBranding, setPolicy } from '../src/features/workspace/policy.js'
import { bytes, lastMonths, list, maybeInt, meter } from '../web/src/workspace-api.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env.FORMREC_SHOTS ?? path.join(os.tmpdir(), 'formrec-workspace-shots')
const TOKEN = 'k'.repeat(40)
const SECTIONS = ['profiles', 'people', 'policies', 'branding', 'activity', 'privacy-security']
let app: App
let browser: Browser
let base: string

describe('workspace client helpers', () => {
  it('formats sizes, lists, numbers, the meter and the months', () => {
    expect(bytes(512)).toBe('512 B')
    expect(bytes(1536)).toBe('1.5 KB')
    expect(bytes(5 * 1024 ** 3)).toBe('5.0 GB')
    expect(list(' A.com, b.org;c.net ')).toEqual(['a.com', 'b.org', 'c.net'])
    expect(maybeInt('')).toBeNull()
    expect(maybeInt('0')).toBeNull()
    expect(maybeInt('12')).toBe(12)
    expect(meter({ bytes: 50, recordings: 9, state: 'near', overLength: [], limits: { maxBytes: 100, maxRecordings: 10, maxDurationMinutes: null } }).fill).toBe(0.9)
    expect(meter({ bytes: 50, recordings: 9, state: 'ok', overLength: [], limits: { maxBytes: null, maxRecordings: null, maxDurationMinutes: null } }).fill).toBe(0)
    const months = lastMonths([{ month: '2026-10', count: 3 }], new Date('2026-11-10T00:00:00Z'), 3)
    expect(months).toEqual([{ month: '2026-09', count: 0 }, { month: '2026-10', count: 3 }, { month: '2026-11', count: 0 }])
  })
})

describe('workspace settings in a browser', () => {
  beforeAll(async () => {
    if (!existsSync(path.join(WEB, 'workspace-api.js'))) throw new Error('run npm run build first')
    const dir = await tempDir()
    app = createApp({ dataDir: dir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    await addProfile(dir, { name: 'Client work' })
    await addGroup(dir, 'Sales')
    await addPeople(dir, [{ name: 'Ann Lee', email: 'ann@example.com', groups: ['sales'] }, { name: 'Bo Chen', email: 'bo@example.org' }])
    await setPolicy(dir, { allowedDomains: ['example.com'], linkExpiryDefaultDays: 14, linkExpiryMaxDays: 90, retention: { library: { action: 'archive', days: 180 } }, limits: { maxRecordings: 10 } })
    await setBranding(dir, { name: 'Acme Studio', accent: '#3b82f6' })
    for (const [i, title] of ['Onboarding tour', 'Release notes', 'Bug repro'].entries()) {
      await app.features.library.save({ formrec: 1, id: `rec-${i}`, title, summary: '', source: i === 2 ? 'agent' : 'person', createdAt: `2026-${String(9 + i).padStart(2, '0')}-04T10:00:00.000Z`, durationMs: 90_000 * (i + 1), chapters: [] })
    }
    await logActivity(app.features.dataDir, { actor: 'owner', action: 'shared', target: 'rec-0', detail: 'people link' })
    await logActivity(app.features.dataDir, { actor: 'owner', action: 'exported', target: 'rec-1', detail: 'package' })
    browser = await chromium.launch()
    await mkdir(SHOTS, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await app?.close()
  })

  it('draws every section with its data, without layout shift', async () => {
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
    for (const id of SECTIONS) await page.locator(`[data-settings-tab="${id}"]`).waitFor({ state: 'attached' })
    // The sections fill before Settings is opened.
    await page.locator('[data-ws-list="people"] [data-ws-person]').first().waitFor({ state: 'attached' })
    await page.locator('[data-ws-list="activity"] [data-ws-entry]').first().waitFor({ state: 'attached' })
    await page.locator('[data-tool="settings"]').click()
    await page.locator('dialog[data-settings][open]').waitFor()
    for (const id of SECTIONS) {
      await page.locator(`[data-settings-tab="${id}"]`).click()
      await page.waitForTimeout(400)
      await page.locator('dialog[data-settings]').screenshot({ path: path.join(SHOTS, `workspace-${id}.png`) })
    }
    expect(await page.locator('[data-ws-profile]').count()).toBe(2)
    expect(await page.locator('[data-ws-profile="personal"] [data-ws-badge="current"]').count()).toBe(1)
    expect(await page.locator('[data-ws-person]').count()).toBe(2)
    expect(await page.locator('[data-ws-group="sales"]').count()).toBe(1)
    expect(await page.locator('[data-ws-policy="allowedDomains"]').inputValue()).toBe('example.com')
    expect(await page.locator('[data-ws-policy="retention-action"]').inputValue()).toBe('archive')
    expect(await page.locator('[data-ws-value="preview-name"]').textContent()).toBe('Acme Studio')
    expect(await page.locator('[data-ws-stat="recordings"]').textContent()).toBe('3')
    expect(await page.locator('[data-ws-value="folder-mode"]').textContent()).toBe('0700')
    const claims = await page.locator('[data-ws-claims]').allTextContents()
    expect(claims.join(' ')).toContain('relay you run')
    expect(claims.join(' ')).not.toContain('sends nothing anywhere')
    const cls = await page.evaluate(() => {
      const w = window as unknown as { __cls: number; __shifts: string[] }
      return { __cls: w.__cls, __shifts: w.__shifts }
    })
    await writeFile(path.join(SHOTS, 'layout-shift.txt'), `workspace layout shift at 4x CPU: ${cls.__cls.toFixed(4)} ${JSON.stringify(cls.__shifts)}\n`)
    expect(cls.__cls).toBe(0)
    expect(errors).toEqual([])

    // A change made in a section is saved and logged, and the line updates in place.
    await page.locator('[data-settings-tab="policies"]').click()
    const before = await page.locator('[data-ws="policies"]').boundingBox()
    await page.locator('[data-ws-policy="downloads"]').uncheck()
    await page.locator('[data-ws-status="policies"]').filter({ hasText: /\S/ }).waitFor()
    expect((await (await fetch(`${base}/api/workspace/policy`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).downloads).toBe(false)
    expect(await page.locator('[data-ws="policies"]').boundingBox()).toEqual(before)
    await page.close()
  }, 120_000)
})

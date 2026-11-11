/**
 * Settings, Analytics export in Chromium against the real app: add a folder destination, run it and see the files and
 * the last-run line, add a PostgreSQL destination that cannot connect and see its error in the row, change a schedule,
 * download a table, remove a destination; the password is typed once and never comes back. The page is measured the
 * whole time (4x CPU throttling): the section keeps its size while destinations come and go and the form switches
 * target, and layout shift is 0. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { startWorld, TOKEN, type World } from './analytics-world.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.resolve(import.meta.dirname, '..', 'dist', 'shots', 'analytics')
let w: World
let browser: Browser

beforeAll(async () => {
  vi.setConfig({ expect: { poll: { timeout: 15_000, interval: 100 } } })
  if (!existsSync(path.join(WEB, 'styles', 'analytics.css'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  w = await startWorld()
  const shareId = await w.recording('ae-2026-11-10-aaaaaa', 'Analytics tour')
  await w.visit(shareId, 'visit-aeae-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'complete', atMs: 20_000, percent: 100 }])
  await w.visit(shareId, 'visit-aeae-0002', [{ type: 'view', atMs: 0 }, { type: 'cta', atMs: 1000, label: 'Book' }])
  browser = await chromium.launch()
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await w?.close()
})

async function watchShifts(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const win = window as unknown as { __shifts: { value: number; input: boolean }[] }
    win.__shifts = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources: { node?: Element }[] }[]) {
        win.__shifts.push({ value: e.value, input: e.hadRecentInput })
        if (!e.hadRecentInput) console.log(`layout-shift ${e.value} ${e.sources.map((s) => (s.node ? `${s.node.nodeName}.${(s.node as Element).className}` : '?')).join(',')}`)
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
}
const shiftTotal = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __shifts: { value: number; input: boolean }[] }).__shifts.filter((s) => !s.input).reduce((n, s) => n + s.value, 0))

describe('Settings, Analytics export', () => {
  it('adds, runs, schedules, downloads and removes destinations with no layout shift, and keeps credentials write-only', async () => {
    const dir = await tempDir('formrec-an-ui-')
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark', acceptDownloads: true })
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    page.on('console', (m) => { if (m.text().startsWith('layout-shift')) console.log(m.text()) })
    await watchShifts(page)
    await page.goto(`${w.base}/?token=${TOKEN}#/`)
    await page.locator('[data-home-settings]').click()
    await page.locator('[data-menu="home-settings"] [data-settings-open]:visible').first().click()
    await page.waitForTimeout(600)
    const opened = await shiftTotal(page)
    await page.locator('[data-settings-tab="analytics-export"]').click()
    const root = page.locator('[data-analytics-settings]')
    await root.waitFor()
    await expect.poll(() => root.locator('[data-an-empty]').isVisible()).toBe(true)
    await expect.poll(() => root.locator('[data-an-table] option').count()).toBe(13)
    const sizes = async () => ({ root: (await root.boundingBox())!.height, list: (await root.locator('[data-an-list]').boundingBox())!.height, panels: (await root.locator('[data-an-panels]').boundingBox())!.height })
    const before = await sizes()
    await page.screenshot({ path: path.join(SHOTS, 'empty.png') })

    // The form's panels share one place: switching the target moves nothing.
    for (const kind of ['postgres', 'bigquery', 'snowflake', 'webhook', 'folder']) {
      await root.locator('[data-an-field="kind"]').selectOption(kind)
      await expect.poll(() => root.locator(`[data-an-panel="${kind}"]`).getAttribute('data-active')).toBe('true')
      expect(await sizes()).toEqual(before)
    }

    // A folder destination: add, run, see the files and the line.
    await root.locator('[data-an-field="label"]').fill('My files')
    await root.locator('[data-an-field="folder.path"]').fill(dir)
    await root.locator('[data-an-save]').click()
    const item = root.locator('[data-an-item]').first()
    await item.waitFor()
    const id = (await item.getAttribute('data-an-item'))!
    await expect.poll(() => root.locator(`[data-an-status="${id}"]`).textContent()).toBe('Never run')
    expect(await sizes()).toEqual(before)
    await root.locator(`[data-an-run="${id}"]`).click()
    await expect.poll(() => root.locator(`[data-an-status="${id}"]`).textContent()).toMatch(/^Last run .+: \d+ rows sent$/)
    expect(await item.getAttribute('data-an-state')).toBe('ok')
    expect((await readdir(dir)).some((n) => n.startsWith('fact_views-') && n.endsWith('.csv'))).toBe(true)
    expect(await sizes()).toEqual(before)
    await page.screenshot({ path: path.join(SHOTS, 'ran.png') })

    // A PostgreSQL destination that cannot connect: its error is in the row, the password is gone from the form.
    await root.locator('[data-an-field="kind"]').selectOption('postgres')
    await root.locator('[data-an-field="label"]').fill('Warehouse')
    await root.locator('[data-an-field="postgres.host"]').fill('127.0.0.1')
    await root.locator('[data-an-field="postgres.port"]').fill('1')
    await root.locator('[data-an-field="postgres.database"]').fill('analytics')
    await root.locator('[data-an-field="postgres.user"]').fill('formrec')
    await root.locator('[data-an-field="postgres.password"]').fill('ui-secret-pw')
    await root.locator('[data-an-field="postgres.tls"]').selectOption('off')
    await root.locator('[data-an-save]').click()
    await expect.poll(() => root.locator('[data-an-item]').count()).toBe(2)
    expect(await root.locator('[data-an-field="postgres.password"]').inputValue()).toBe('')
    const pgItem = root.locator('[data-an-item]').nth(1)
    const pgId = (await pgItem.getAttribute('data-an-item'))!
    await root.locator(`[data-an-run="${pgId}"]`).click()
    await expect.poll(() => root.locator(`[data-an-status="${pgId}"]`).textContent()).toMatch(/^Failed .+: .*ECONNREFUSED/)
    expect(await pgItem.getAttribute('data-an-state')).toBe('error')
    expect(JSON.stringify((await w.owner('/api/analytics')).body)).not.toContain('ui-secret-pw')
    expect(await root.locator(`[data-an-item="${pgId}"] .an-item-meta`).textContent()).toContain('credentials saved')
    expect(await sizes()).toEqual(before)
    await page.screenshot({ path: path.join(SHOTS, 'error.png') })

    // The schedule changes in place.
    await root.locator(`[data-an-schedule="${pgId}"]`).selectOption('hourly')
    await expect.poll(async () => ((await w.owner('/api/analytics')).body.destinations as { id: string; schedule: string }[]).find((d) => d.id === pgId)?.schedule).toBe('hourly')

    // A table downloads as a file.
    await root.locator('[data-an-table]').selectOption('fact_views')
    await root.locator('[data-an-format]').selectOption('ndjson')
    const [download] = await Promise.all([page.waitForEvent('download'), root.locator('[data-an-download]').click()])
    expect(download.suggestedFilename()).toBe('fact_views.ndjson')
    const lines = (await readFile((await download.path())!, 'utf8')).split('\n').filter(Boolean)
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toHaveProperty('view_id')
    await expect.poll(() => root.locator('[data-an-message]').textContent()).toBe('2 rows downloaded.')

    // Removing both leaves the box as it was.
    await root.locator(`[data-an-remove="${pgId}"]`).click()
    await root.locator(`[data-an-remove="${id}"]`).click()
    await expect.poll(() => root.locator('[data-an-item]').count()).toBe(0)
    await expect.poll(() => root.locator('[data-an-empty]').isVisible()).toBe(true)
    expect(await sizes()).toEqual(before)
    const total = (await shiftTotal(page)) - opened
    await context.close()
    console.log(`layout shift (4x CPU): ${total}`)
    expect(total).toBe(0)
  }, 120_000)
})

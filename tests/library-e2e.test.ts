/**
 * The library in Chromium (needs `npm run build`; serves dist/web): the empty state, then hundreds of recordings with
 * folders, a space, tags, a playlist and the Trash. Every card is drawn once; switching folders, searching, sorting,
 * selecting, trashing and restoring change only visibility and order, measured with the layout-shift observer at 4x
 * CPU throttling. Uploads go through the file input (the same path as a drop), keyboard shortcuts work, and the
 * playlist route plays in order. Screenshots go to FORMREC_SHOTS when set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { mediaTools } from '../src/features/library/media.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'b'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
const COUNT = 240
let app: App
let browser: Browser
let base: string
let page: Page

async function call(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}

/** The machine may be busy (other suites run at the same time, and the CPU is throttled): wait generously. */
const poll = <T>(fn: () => Promise<T> | T, opts: { timeout?: number } = {}) => expect.poll(fn, { timeout: 45_000, ...opts })

async function shot(name: string): Promise<void> {
  if (!SHOTS) return
  // eslint-disable-next-line no-console
  console.log(`${name}: unexpected layout shift so far ${(await shifts()).unexpected.toFixed(4)}`)
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}

/** Layout shifts since the page loaded, split by whether they followed input (Chromium's own rule). */
async function shifts(): Promise<{ unexpected: number; total: number }> {
  return page.evaluate(() => (window as unknown as { __cls: { unexpected: number; total: number } }).__cls)
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'library.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: { unexpected: number; total: number } }
    w.__cls = { unexpected: 0, total: 0 }
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
        w.__cls.total += e.value
        if (!e.hadRecentInput) w.__cls.unexpected += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  page = await context.newPage()
  page.setDefaultTimeout(90_000)
  page.on('pageerror', (e) => { throw e })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('the library in a browser', () => {
  it('shows the empty state with ways to start', async () => {
    await page.goto(`${base}/?token=${TOKEN}#/library`)
    await page.locator('[data-library-empty]').waitFor()
    expect(await page.locator('[data-library-empty] [data-library-start]').isVisible()).toBe(true)
    expect(await page.locator('[data-library-empty] [data-library-upload]').isVisible()).toBe(true)
    await shot('library-empty')
  })

  it('draws hundreds of recordings once and filters them in place without moving anything', async () => {
    const lib = app.features.library
    for (let i = 0; i < COUNT; i++) {
      await lib.save({
        formrec: 1, id: `rec-${String(i).padStart(3, '0')}`, title: i % 7 === 0 ? `Customer call ${i}` : `Walkthrough ${i}`, summary: i === 42 ? 'The pelican release' : '',
        source: i % 3 === 0 ? 'agent' : 'person', mode: i % 3 === 0 ? 'walkthrough' : 'screen', createdAt: new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString(),
        durationMs: (i % 17) * 61_000 + 5000, chapters: [{ stepId: 'a', title: 'Start', say: i === 10 ? 'open the invoices page' : 'hello', startMs: 0, endMs: 1000, code: [] }],
      })
    }
    const clients = await call('/api/library/folders', 'POST', { name: 'Clients' })
    const acme = await call('/api/library/folders', 'POST', { name: 'Acme', parentId: clients.id })
    await call('/api/library/folders', 'POST', { name: 'Onboarding' })
    const space = await call('/api/library/spaces', 'POST', { name: 'Sales team' })
    const calls = Array.from({ length: COUNT }, (_, i) => i).filter((i) => i % 7 === 0).map((i) => `rec-${String(i).padStart(3, '0')}`)
    await call('/api/library/place', 'POST', { ids: calls.slice(0, 20), folderId: acme.id })
    await call('/api/library/place', 'POST', { ids: calls.slice(0, 10), spaceId: space.id, mode: 'add' })
    await call('/api/library/tags', 'POST', { ids: calls.slice(5, 15), add: ['renewal'] })
    await call('/api/library/playlists', 'POST', { name: 'Start here', items: ['rec-003', 'rec-001', 'rec-002'] })
    await call('/api/library/archive', 'POST', { ids: ['rec-100'], archived: true })
    await call('/api/library/trash', 'POST', { ids: ['rec-101', 'rec-102'] })

    await page.goto(`${base}/?token=${TOKEN}#/library`)
    await page.locator('[data-library-cards] .card').first().waitFor()
    expect(await page.locator('[data-library-cards] [data-recording]').count()).toBe(COUNT)
    expect(await page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(COUNT - 3)
    await page.waitForTimeout(400)
    const load = await shifts()

    // A folder (and its subfolder), the space, the tag, the playlist: visibility and order only.
    await page.locator(`[data-library-scope="folder:${clients.id}"]`).click()
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(20)
    await shot('library-folders')
    await page.locator(`[data-library-scope="space:${space.id}"]`).click()
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(10)
    await page.locator('[data-library-scope="tag:renewal"]').click()
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(10)
    await page.locator('[data-library-scope^="playlist:"]').click()
    const order = await page.locator('[data-library-cards] [data-recording]:visible').evaluateAll((els) => els.map((e) => ({ id: e.getAttribute('data-recording'), order: Number((e as HTMLElement).style.order) })).sort((a, b) => a.order - b.order).map((e) => e.id))
    expect(order).toEqual(['rec-003', 'rec-001', 'rec-002'])

    // Search over chapters, summaries and titles.
    await page.locator('[data-library-scope="videos"]').click()
    await page.keyboard.press('/')
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-library-search'))).toBe(true)
    await page.keyboard.type('invoices')
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(1)
    await poll(() => page.locator('[data-recording="rec-010"] [data-library-note]').textContent()).toContain('invoices')
    await shot('library-search')
    await page.keyboard.press('Escape')
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(COUNT - 3)

    // Sort by length and by title: the same cards, reordered with CSS order.
    await page.locator('[data-library-sort] [data-sort="length"]').click()
    expect(await page.locator('[data-library-sort] [data-sort="length"]').getAttribute('aria-pressed')).toBe('true')
    await page.locator('[data-library-sort] [data-sort="title"]').click()

    // Select a range and archive it in bulk; restore something from the Trash.
    await page.locator('[data-library-sort] [data-sort="newest"]').click()
    const first = page.locator('[data-recording="rec-239"] [data-library-select]')
    await page.locator('[data-recording="rec-239"]').hover()
    await first.check()
    await page.locator('[data-recording="rec-236"]').hover()
    await page.locator('[data-recording="rec-236"] [data-library-select]').click({ modifiers: ['Shift'] })
    await poll(() => page.locator('[data-library-bulk-count]').textContent()).toBe('4 selected')
    await shot('library-bulk')
    await page.locator('[data-library-bulk="archive"]').click()
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(COUNT - 7)
    await page.locator('[data-library-scope="trash"]').click()
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(2)
    await shot('library-trash')
    await page.locator('[data-recording="rec-101"]').hover()
    await page.locator('[data-recording="rec-101"] [data-library-card-menu] summary').click()
    await page.locator('[data-recording="rec-101"] [data-library-action="restore"]').click()
    await poll(() => page.locator('[data-library-cards] [data-recording]:visible').count()).toBe(1)
    await poll(() => app.features.library.exists('rec-101')).toBe(true)

    const after = await shifts()
    // eslint-disable-next-line no-console
    console.log(`library layout shift at 4x CPU throttling: load ${load.unexpected.toFixed(4)}, unexpected after interactions ${after.unexpected.toFixed(4)}, total including input-driven ${after.total.toFixed(4)}`)
    if (SHOTS) await writeFile(path.join(SHOTS, 'layout-shift.json'), JSON.stringify({ recordings: COUNT, cpuThrottling: 4, load: load.unexpected, unexpected: after.unexpected, total: after.total }, null, 2))
    expect(after.unexpected).toBeLessThan(0.001)
  }, 400_000)

  it('empty states for an empty Trash and a search with no match', async () => {
    await call('/api/library/purge', 'POST', {})
    await page.goto(`${base}/?token=${TOKEN}#/library/trash`)
    await page.locator('[data-library-empty]').waitFor()
    expect(await page.locator('[data-library-empty-title]').textContent()).toBe('The Trash is empty')
    await shot('library-trash-empty')
    await page.locator('[data-library-scope="videos"]').click()
    await page.locator('[data-library-search]').fill('zzzz-nothing')
    await poll(() => page.locator('[data-library-empty-title]').textContent()).toBe('Nothing matches')
    await shot('library-search-empty')
  }, 200_000)

  it('uploads a video picked or dropped, plays a playlist in order, and runs the shortcuts help', async (t) => {
    if (!(await mediaTools()).ffmpeg) return t.skip()
    const dir = await tempDir('formrec-up-')
    const file = path.join(dir, 'Demo upload.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file])
    await page.goto(`${base}/?token=${TOKEN}#/library`)
    await page.locator('[data-library-cards] .card:visible').first().waitFor()
    await page.locator('[data-library-file]').setInputFiles(file)
    await poll(() => page.locator('[data-library-upload-row][data-state="done"]').count(), { timeout: 30_000 }).toBe(1)
    const imported = (await app.features.library.list()).find((r) => r.title === 'Demo upload')
    expect(imported?.video).toBe('library-import.mp4')
    await poll(() => page.locator(`[data-recording="${imported!.id}"]:visible`).count()).toBe(1)
    await page.locator('[data-library-where-title]').click()
    await page.keyboard.press('Shift+?')
    await poll(() => page.locator('[data-library-dialog]').evaluate((d) => (d as HTMLDialogElement).open)).toBe(true)
    await page.keyboard.press('Escape')
    const pl = await call('/api/library/playlists', 'POST', { name: 'Uploads', items: [imported!.id] })
    await page.goto(`${base}/?token=${TOKEN}#/playlist/${pl.id}`)
    await page.locator(`[data-playlist-item="${imported!.id}"][aria-current="true"]`).waitFor()
    await page.locator('[data-playlist-video]').evaluate((v) => new Promise((r) => { const video = v as HTMLVideoElement; if (video.readyState >= 1) r(null); else video.addEventListener('loadedmetadata', () => r(null), { once: true }) }))
    expect(await page.locator('[data-playlist-video]').evaluate((v) => (v as HTMLVideoElement).duration)).toBeGreaterThan(0.5)
    await shot('library-playlist')
  }, 200_000)
})

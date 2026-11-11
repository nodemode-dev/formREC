/**
 * The 0.4.0 de-duplication in Chromium (needs `npm run build`; serves dist/web), at 4x CPU throttling with the
 * layout-shift observer: one Duplicate and one Rename in each menu (item 25, 26), the card's Duplicate going through
 * edit's route and keeping the folder, nothing in the player's More menu that is also a button in its row, Shared with
 * me opening engage's Received tab (22), the transfer picker listing a workspace profile (19), and the poster edit
 * makes drawn on library and Home cards with Home's Recent in documents' order (28, 40), with no layout shift.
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
import { addProfile } from '../src/features/workspace/profiles.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'e'.repeat(40)
let app: App
let browser: Browser
let page: Page
let base: string
let dataDir: string
let ids: string[] = []
let other = ''
let hasFfmpeg = false

async function call(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return res.json()
}
const poll = <T>(fn: () => Promise<T> | T) => expect.poll(fn, { timeout: 45_000, interval: 250 })
const cls = (): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)

async function open(hash: string): Promise<void> {
  await page.goto(`${base}/?token=${TOKEN}${hash}`)
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'library.js'))) throw new Error('run npm run build first')
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  hasFfmpeg = (await mediaTools()).ffmpeg
  if (hasFfmpeg) {
    const clip = path.join(await tempDir('formrec-dedupe-e2e-'), 'clip.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip])
    for (const name of ['First clip.mp4', 'Second clip.mp4']) {
      const res = await fetch(`${base}/api/library/import?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(clip) })
      ids.push(((await res.json()) as { recording: { id: string } }).recording.id)
    }
    // Edit makes each poster in the background after the save.
    for (let i = 0; i < 180 && Object.keys((await call(`/api/library/posters?ids=${ids.join(',')}`)).posters).length < 2; i++) await new Promise((r) => setTimeout(r, 250))
    // The older one was opened last: documents' recent list puts it first on Home.
    await call('/api/documents/recent', 'POST', { id: ids[0] })
  }
  other = await tempDir('formrec-dedupe-other-')
  await addProfile(dataDir, { name: 'Team library', dir: other })
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number; __src: string[] }
    w.__cls = 0
    w.__src = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Element }[] })[]) {
        if (e.hadRecentInput) continue
        w.__cls += e.value
        w.__src.push(`${e.value.toFixed(6)} ${(e.sources ?? []).map((s) => s.node ? `${s.node.nodeName}.${(s.node as HTMLElement).className}` : 'none').join(' | ')}`)
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { throw e })
  page.on('dialog', (d) => void d.dismiss())
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
}, 120_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('one of each, in the browser', () => {
  it('Home draws edit\'s posters in documents\' recent order without moving anything', async (t) => {
    if (!hasFfmpeg) return t.skip()
    await open('#/')
    await page.locator('[data-recent] [data-thumb-poster]').first().waitFor()
    expect(await page.$$eval('[data-recent]', (cards) => cards.map((c) => c.getAttribute('data-recent')))).toEqual([ids[0], ids[1]])
    await poll(() => page.$$eval('[data-recent] img[data-thumb-poster]', (imgs) => imgs.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0))).toBe(true)
    const sizes = await page.$$eval('[data-recent]', (cards) => cards.map((c) => Math.round(c.getBoundingClientRect().height)))
    expect(new Set(sizes).size).toBe(1)
    expect([await cls(), await page.evaluate(() => (window as unknown as { __src: string[] }).__src)]).toEqual([0, []])
  })

  it('library cards: the poster, one Duplicate and one Rename, and Duplicate keeps the folder', async (t) => {
    if (!hasFfmpeg) return t.skip()
    const folder = await call('/api/library/folders', 'POST', { name: 'Clients' })
    await call('/api/library/place', 'POST', { ids: [ids[1]], folderId: folder.id })
    await open('#/library')
    const card = page.locator(`[data-recording="${ids[1]}"]`)
    await card.locator('img[data-thumb-poster]').waitFor()
    await card.locator('[data-library-card-menu] summary').click()
    const labels = await card.locator('[data-library-card-menu] [role="menuitem"]').evaluateAll((items) => items.filter((i) => getComputedStyle(i).display !== 'none').map((i) => i.getAttribute('data-library-action') ?? i.getAttribute('data-recording-action')))
    expect(labels.filter((l) => l === 'duplicate')).toHaveLength(1)
    expect(labels).not.toContain('documents-rename')
    expect(labels.filter((l) => l === 'rename')).toHaveLength(1)
    await card.locator('[data-library-action="duplicate"]').click()
    await poll(async () => (await call('/api/recordings')).length).toBe(3)
    const copy = ((await call('/api/recordings')) as { id: string; title: string }[]).find((r) => !ids.includes(r.id))!
    expect(copy.title).toBe('Copy of Second clip')
    await poll(async () => (await call('/api/library')).org.placements[copy.id]?.folderId).toBe(folder.id)
    expect(await cls()).toBe(0)
  })

  it('the transfer picker offers the workspace profile', async (t) => {
    if (!hasFfmpeg) return t.skip()
    await open('#/library')
    const card = page.locator(`[data-recording="${ids[0]}"]`)
    await card.locator('[data-library-card-menu] summary').click()
    await card.locator('[data-library-action="transfer"]').click()
    await page.locator('select[name="profile"]').waitFor({ state: 'attached', timeout: 45_000 })
    const options = await page.locator('select[name="profile"] option').evaluateAll((o) => o.map((x) => [(x as HTMLOptionElement).value, x.textContent]))
    expect(options).toContainEqual([other, 'Team library'])
    await page.keyboard.press('Escape')
  })

  it('the player\'s More menu has one Duplicate and nothing that is already a button', async (t) => {
    if (!hasFfmpeg) return t.skip()
    await open(`#/f/${ids[0]}`)
    await page.locator('[data-player-more] summary').click()
    const more = await page.$$eval('[data-player-more] [data-recording-action]', (b) => b.map((x) => x.getAttribute('data-recording-action')))
    expect(more.filter((m) => m === 'duplicate' || m === 'library-duplicate')).toEqual(['duplicate'])
    expect(more).not.toContain('share')
    expect(more).not.toContain('edit')
    expect(more).not.toContain('documents-export')
    expect(more.filter((m) => /rename/.test(m ?? ''))).toEqual(['documents-rename'])
    // The open menu stays inside the window.
    const box = await page.locator('[data-player-more] > [role="menu"]').boundingBox()
    expect(box!.x).toBeGreaterThan(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(1440)
  })

  it('Shared with me opens engage\'s Received tab', async () => {
    await open('#/library')
    await page.locator('[data-library-link="received"]').click()
    await page.locator('[data-view="notifications"]').waitFor()
    expect(await page.getAttribute('[data-eg-note-tab="received"]', 'aria-pressed')).toBe('true')
    expect(await page.locator('[data-library-link="notifications"]').count()).toBe(0)
  })
})

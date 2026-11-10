/**
 * The Zoom panel in Chromium against the built client (needs `npm run build`): suggestions listed in a box of reserved
 * size, Preview plays one in the player zoomed as the suggestion says, Apply and Apply all add zoom items the
 * annotate layer draws, Remove takes them off. Layout shift is measured from the first frame to the end at 4x CPU
 * throttling, with the page's own elements, and must be 0. Screenshots go to FORMREC_SHOTS when set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'u'.repeat(40)
const FFMPEG = process.env.FORMREC_FFMPEG || 'ffmpeg'
const SHOTS = process.env['FORMREC_SHOTS']
const built = existsSync(path.join(WEB, 'features', 'autozoom.js'))
let app: App
let base: string
let browser: Browser

const CLS = `window.__cls = 0; window.__clsDom = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__clsDom += e.value } }).observe({ type: 'layout-shift', buffered: true })`

const chapter = (stepId: string, startMs: number, action: string, actionMs: number, box: { x: number; y: number; width: number; height: number }) =>
  ({ stepId, title: `Step ${stepId}`, say: '', startMs, endMs: startMs + 3000, code: [], action, actionMs, box })

beforeAll(async () => {
  if (!built) return
  const dir = await tempDir('formrec-autozoom-web-')
  app = createApp({ dataDir: dir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  const folder = await app.features.library.prepare('zoom-demo')
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=960x540:r=15:d=14', '-c:v', 'libvpx', '-b:v', '600k', path.join(folder, 'video.webm')])
  await app.features.library.save({
    formrec: 1, id: 'zoom-demo', title: 'Zoom demo', summary: '', source: 'agent', createdAt: '2026-11-10T09:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 14_000,
    viewport: { width: 960, height: 540 }, tracks: [], pauses: [],
    chapters: [
      chapter('one', 0, 'click', 2000, { x: 440, y: 250, width: 80, height: 40 }),
      chapter('two', 3000, 'fill', 5500, { x: 200, y: 380, width: 200, height: 40 }),
      chapter('three', 6000, 'click', 9000, { x: 820, y: 470, width: 120, height: 44 }),
      chapter('four', 9500, 'hover', 10_000, { x: 100, y: 100, width: 80, height: 40 }),
    ],
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 120_000)

afterAll(async () => {
  await browser?.close()
  if (app) { await runtimeFor(app.features).stop(); await app.close() }
})

const api = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

async function open(): Promise<{ page: Page; shift: () => Promise<{ all: number; dom: number }> }> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.goto(`${base}/?token=${TOKEN}#/f/zoom-demo`)
  return { page, shift: () => page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } }) }
}

describe.skipIf(!built)('the Zoom panel', () => {
  it('lists, previews, applies, applies all and removes, with no layout shift at 4x throttling', async () => {
    await mkdir(SHOTS ?? '/tmp', { recursive: true })
    const { page, shift } = await open()
    await page.click('[data-player-tab="autozoom"]')
    const panel = page.locator('[data-autozoom-panel]')
    await panel.waitFor()
    const list = panel.locator('[data-autozoom-list]')
    const before = await list.boundingBox()
    await expect.poll(() => panel.getAttribute('data-state'), { timeout: 30_000 }).toBe('ready')
    // The hover step is not a place to zoom to: three rows, and the box that holds them did not change size.
    const rows = panel.locator('[data-autozoom-row]')
    expect(await rows.count()).toBe(3)
    expect(await list.boundingBox()).toEqual(before)
    expect(await panel.locator('[data-autozoom-status]').textContent()).toMatch(/3 zooms from the walkthrough/)

    const suggestions = (await api('/api/autozoom/zoom-demo')).suggestions as { id: string; startMs: number; endMs: number; easeMs: number; x: number; y: number; scale: number }[]
    expect(suggestions).toHaveLength(3)
    const first = suggestions[0]!
    const rowId = (n: number): string => suggestions[n]!.id

    // Preview: the player seeks there and plays it zoomed as the suggestion says; nothing is applied.
    await panel.locator(`[data-autozoom-preview="${rowId(0)}"]`).click()
    const sampled = await page.evaluate(({ s }) => new Promise<{ inset: string; t: number } | null>((resolve) => {
      const video = document.querySelector('video') as HTMLVideoElement
      const until = performance.now() + 20_000
      const look = (): void => {
        const ms = video.currentTime * 1000
        const inset = video.style.getPropertyValue('object-view-box')
        if (ms >= s.startMs + s.easeMs + 100 && ms <= s.endMs - s.easeMs - 100 && inset) return resolve({ inset, t: ms })
        if (performance.now() > until) return resolve(null)
        requestAnimationFrame(look)
      }
      look()
    }), { s: first })
    expect(sampled).not.toBeNull()
    const nums = [...sampled!.inset.matchAll(/([\d.]+)px/g)].map((m) => Number(m[1]))
    const [top, right, bottom, left] = nums as [number, number, number, number]
    const w = 960 - left - right
    expect(w / 960).toBeCloseTo(1 / first.scale, 2)
    expect((left + w / 2) / 960).toBeCloseTo(first.x, 2)
    expect((top + (540 - top - bottom) / 2) / 540).toBeCloseTo(first.y, 2)
    expect((await api('/api/annotate/zoom-demo')).items).toHaveLength(0)
    // It stops by itself after the zoom: the picture is whole again and the video paused.
    await expect.poll(() => page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).paused), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).style.getPropertyValue('object-view-box')), { timeout: 10_000 }).toBe('')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'autozoom-panel.png') })

    // Apply one.
    await panel.locator(`[data-autozoom-apply="${rowId(1)}"]`).click()
    await expect.poll(() => panel.locator(`[data-autozoom-row="${rowId(1)}"]`).getAttribute('data-applied')).toBe('true')
    expect((await api('/api/annotate/zoom-demo')).items.map((i: any) => i.id)).toEqual([rowId(1)])
    expect(await panel.locator(`[data-autozoom-apply="${rowId(1)}"]`).isDisabled()).toBe(true)
    // Apply all: the other two.
    await panel.locator('[data-autozoom-apply-all]').click()
    await expect.poll(async () => (await api('/api/annotate/zoom-demo')).items.length).toBe(3)
    await expect.poll(() => panel.locator('[data-applied="true"]').count()).toBe(3)
    expect(await panel.locator('[data-autozoom-apply-all]').isDisabled()).toBe(true)
    // The player layer draws an applied zoom without reloading: seek into the second one.
    await page.evaluate((ms) => { (document.querySelector('video') as HTMLVideoElement).currentTime = ms / 1000 }, suggestions[1]!.startMs + suggestions[1]!.easeMs + 300)
    await expect.poll(() => page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).style.getPropertyValue('object-view-box')), { timeout: 10_000 }).toMatch(/inset/)
    // Remove.
    await panel.locator('[data-autozoom-clear]').click()
    await expect.poll(async () => (await api('/api/annotate/zoom-demo')).items.length).toBe(0)
    await expect.poll(() => panel.locator('[data-applied="true"]').count()).toBe(0)
    await expect.poll(() => page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).style.getPropertyValue('object-view-box')), { timeout: 10_000 }).toBe('')

    expect(await list.boundingBox()).toEqual(before)
    const s = await shift()
    expect(s.all).toBe(0)
    expect(s.dom).toBe(0)
    await page.context().close()
  }, 240_000)

  it('says why when a recording has nowhere to zoom to, in the same reserved box', async () => {
    await app.features.library.save({
      formrec: 1, id: 'no-clicks', title: 'No clicks', summary: '', source: 'person', createdAt: '2026-11-10T09:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 5000, tracks: [], pauses: [], chapters: [],
    })
    execFileSync('cp', [path.join(app.features.library.folder('zoom-demo'), 'video.webm'), path.join(app.features.library.folder('no-clicks'), 'video.webm')])
    const { page, shift } = await open()
    await page.goto(`${base}/?token=${TOKEN}#/f/no-clicks`)
    await page.click('[data-player-tab="autozoom"]')
    const panel = page.locator('[data-autozoom-panel]')
    const list = panel.locator('[data-autozoom-list]')
    const before = await list.boundingBox()
    await expect.poll(() => panel.getAttribute('data-state'), { timeout: 30_000 }).toBe('empty')
    expect(await panel.locator('[data-autozoom-empty]').textContent()).toMatch(/nowhere to zoom/)
    expect(await list.boundingBox()).toEqual(before)
    expect(await panel.locator('[data-autozoom-apply-all]').isDisabled()).toBe(true)
    expect((await shift()).all).toBe(0)
    await page.context().close()
  }, 120_000)
})

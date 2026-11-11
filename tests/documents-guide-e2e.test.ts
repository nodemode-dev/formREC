/**
 * The Guide action in Chromium: More > Guide... on a recording with steps opens a dialog whose space is reserved from the
 * first frame, makes an HTML guide, and downloads it. Layout shift is counted from first paint at 4x CPU throttling for
 * the page, and the dialog keeps its box while the guide is made. Needs `npm run build` (serves dist/web) and FFmpeg.
 * FORMREC_SHOTS=<folder> saves screenshots.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import type { Recording } from '../src/model/recording.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'h'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
const REC = 'guide-e2e'
let app: App
let browser: Browser
let base: string
let ffmpeg = true

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'documents.js'))) throw new Error('run npm run build first')
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { ffmpeg = false; return }
  const dataDir = await tempDir('formrec-guide-e2e-')
  const library = new Library(dataDir)
  await library.prepare(REC)
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(library.folder(REC), 'video.mp4')])
  await library.save({
    formrec: 1, id: REC, title: 'Billing tour', summary: 'A short tour.', source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.mp4', durationMs: 6000, viewport: { width: 640, height: 360 },
    chapters: [
      { stepId: 'a', title: 'Open billing', say: 'Click Billing.', startMs: 0, endMs: 3000, code: [], action: 'click', actionMs: 1000, box: { x: 100, y: 80, width: 200, height: 100 } },
      { stepId: 'b', title: 'Confirm', say: 'Confirm it.', startMs: 3000, endMs: 6000, code: [] },
    ],
  } as Recording)
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, addresses: () => [] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
}, 90_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('the Guide action in the browser', () => {
  it('opens a dialog of fixed size, makes the guide and downloads it, with layout shift 0 at 4x CPU throttling', async () => {
    if (!ffmpeg) return
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, acceptDownloads: true })
    const p = await context.newPage()
    p.on('pageerror', (e) => { throw e })
    const cdp = await context.newCDPSession(p)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await p.addInitScript(() => {
      ;(window as unknown as { __shift: number }).__shift = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) (window as unknown as { __shift: number }).__shift += e.value
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await p.goto(`${base}/?token=${TOKEN}#/f/${REC}`)
    await p.locator('.rv-player-title h1', { hasText: 'Billing tour' }).waitFor()
    await p.locator('[data-player-more] summary').click()
    await p.locator('[data-recording-action="documents-guide"]').click()
    const dialog = p.locator('[data-documents-dialog="guide"]')
    await dialog.waitFor()
    const status = dialog.locator('[data-documents-status]')
    expect(await status.textContent()).toContain('pictures are taken from the recording')
    const options = await dialog.locator('[data-documents-field="format"] option').evaluateAll((os) => os.map((o) => [(o as HTMLOptionElement).value, (o as HTMLOptionElement).disabled]))
    expect(options.map((o) => o[0])).toEqual(['html', 'markdown', 'pdf', 'formmd', 'confluence'])
    expect(options.find((o) => o[0] === 'formmd')![1]).toBe(true)
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'documents-guide-dialog.png') })
    const before = await dialog.boundingBox()

    await dialog.locator('[data-documents-start]').click()
    await dialog.locator('[data-documents-guide-download]').waitFor({ timeout: 90_000 })
    expect(await status.textContent()).toMatch(/^Done: 2 steps\./)
    const after = await dialog.boundingBox()
    expect(after).toEqual(before)
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'documents-guide-done.png') })

    const [download] = await Promise.all([p.waitForEvent('download'), dialog.locator('[data-documents-guide-download]').click()])
    expect(download.suggestedFilename()).toBe('billing-tour-guide.html')
    const html = await readFile((await download.path())!, 'utf8')
    expect((html.match(/<img src="data:image\/webp;base64,/g) ?? []).length).toBe(2)
    expect(html).toContain('Open billing')

    await p.waitForTimeout(500)
    expect(await p.evaluate(() => (window as unknown as { __shift: number }).__shift)).toBe(0)
    await context.close()
  }, 120_000)
})

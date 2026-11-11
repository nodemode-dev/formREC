/**
 * The documents feature in Chromium: File > Open with a package, Open Recent, drag and drop of a video, Export to MP4
 * and Rename, with the layout shift measured at 4x CPU throttling. Needs `npm run build` (serves dist/web) and FFmpeg
 * (skips without it). FORMREC_SHOTS=<folder> saves screenshots.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'f'.repeat(40)
const SHOTS = process.env.FORMREC_SHOTS
let app: App
let browser: Browser
let base: string
let work: string
let webm = ''
let ffmpeg = true

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'documents.js'))) throw new Error('run npm run build first')
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { ffmpeg = false; return }
  process.env.FORMREC_REVEAL = 'off'
  work = await tempDir('formrec-docs-e2e-')
  webm = path.join(work, 'Product demo.webm')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=330', '-t', '3', '-c:v', 'libvpx', '-c:a', 'libopus', webm])
  app = createApp({ dataDir: await tempDir(), token: TOKEN, webDir: WEB, addresses: () => [] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
  if (SHOTS) await mkdir(SHOTS, { recursive: true })
}, 90_000)
afterAll(async () => {
  delete process.env.FORMREC_REVEAL
  await browser?.close()
  await app?.close()
})

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}

async function page(hash: string): Promise<{ page: Page; shift: () => Promise<number> }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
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
  await p.goto(`${base}/?token=${TOKEN}${hash}`)
  return { page: p, shift: () => p.evaluate(() => (window as unknown as { __shift: number }).__shift) }
}

async function api<T>(route: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${base}${route}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${TOKEN}` } })
  return (await res.json()) as T
}

describe('documents in the browser', () => {
  it('opens, lists recent, drops, exports and renames without moving the layout', async () => {
    if (!ffmpeg) return
    const { recording } = await api<{ recording: { id: string } }>(`/api/documents/import?name=${encodeURIComponent('Product demo.webm')}`, { method: 'POST', body: await readFile(webm) })
    const shifts: Record<string, number> = {}

    // The player: the Export action is drawn in the first frame, and opening it puts it in Open Recent.
    const player = await page(`#/f/${recording.id}`)
    const p = player.page
    await p.locator('[data-export-control]').waitFor()
    await p.locator('video').evaluate((v: HTMLVideoElement) => new Promise((r) => (v.readyState >= 1 ? r(null) : v.addEventListener('loadedmetadata', () => r(null), { once: true }))))
    await p.waitForTimeout(800)
    shifts.player = await player.shift()
    await shot(p, 'documents-player')

    // File menu: Open..., Open Recent with this recording, Export as FormRec Package enabled on a recording.
    await p.locator('[data-menu="file"] .menu-button').click()
    await p.locator(`[data-documents-recent-item="${recording.id}"]`).waitFor()
    expect(await p.locator('[data-documents-cmd="documents-export-package"]').isDisabled()).toBe(false)
    await shot(p, 'documents-file-menu')
    await p.keyboard.press('Escape')

    // Export to MP4.
    await p.locator('[data-export-toggle]').click()
    await p.locator('[data-export-item="dialog"]').click()
    const dialog = p.locator('[data-documents-dialog="export"]')
    await dialog.waitFor()
    await shot(p, 'documents-export-dialog')
    await dialog.locator('[data-documents-start]').click()
    await dialog.locator('[data-documents-download]').first().waitFor({ timeout: 60_000 })
    expect(await dialog.locator('[data-documents-download]').first().getAttribute('download')).toMatch(/^edit-v\d+-720p\.mp4$/)
    await shot(p, 'documents-export-done')
    await dialog.locator('[data-documents-close]').click()

    // Rename from the More menu; the id stays.
    await p.locator('[data-player-more] summary').click()
    await p.locator('[data-recording-action="documents-rename"]').click()
    const rename = p.locator('[data-documents-dialog="rename"]')
    await rename.locator('[data-documents-field="title"]').fill('Product demo, final')
    await shot(p, 'documents-rename')
    await rename.locator('[data-documents-save]').click()
    await p.locator('.rv-player-title h1', { hasText: 'Product demo, final' }).waitFor()
    expect(p.url()).toContain(`#/f/${recording.id}`)

    // Drag a video onto the window: the sheet shows, the drop opens a new recording.
    const bytes = [...(await readFile(webm))]
    const transfer = await p.evaluateHandle((data) => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array(data)], 'Dropped clip.webm', { type: 'video/webm' }))
      return dt
    }, bytes)
    await p.dispatchEvent('body', 'dragenter', { dataTransfer: transfer })
    await p.locator('[data-documents-sheet]:not([hidden])').waitFor()
    await shot(p, 'documents-drop-sheet')
    await p.dispatchEvent('body', 'drop', { dataTransfer: transfer })
    await p.waitForFunction((old) => /^#\/f\//.test(location.hash) && !location.hash.endsWith(old), recording.id)
    await p.locator('.rv-player-title h1', { hasText: 'Dropped clip' }).waitFor()

    // File > Open with a .frec package.
    const pkg = await fetch(`${base}/api/documents/package/${recording.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const frec = path.join(work, 'demo.frec')
    await writeFile(frec, Buffer.from(await pkg.arrayBuffer()))
    await p.locator('[data-menu="file"] .menu-button').click()
    const chooser = p.waitForEvent('filechooser')
    await p.locator('[data-documents-cmd="documents-open"]').click()
    await (await chooser).setFiles(frec)
    await p.locator('.rv-player-title h1', { hasText: 'Product demo, final' }).waitFor()
    expect(p.url()).not.toContain(recording.id)

    // Home, loaded cold, for the layout shift.
    const home = await page('#/')
    await home.page.locator('[data-home-section="recent"]').waitFor()
    await home.page.waitForTimeout(1200)
    shifts.home = await home.shift()
    await home.page.locator('[data-menu="file"] .menu-button').click()
    await home.page.locator('[data-documents-recent-item]').first().waitFor()
    expect(await home.page.locator('[data-documents-cmd="documents-export-package"]').isDisabled()).toBe(true)
    await shot(home.page, 'documents-home-file-menu')
    if (SHOTS) await writeFile(path.join(SHOTS, 'layout-shift.json'), JSON.stringify(shifts))
    expect(shifts.player).toBe(0)
    expect(shifts.home).toBe(0)
  }, 180_000)
})

/**
 * The frame scan: a page with a known fake key and email is rendered, made into a video with FFmpeg, and scanned with
 * Tesseract. The scan must suggest a blur of the right kind over each, with the time span of the video, a box that
 * covers the element, and nothing that was read in the reply or in redact.json. Applying puts blur items on the annotate
 * track. Without Tesseract the scan says so. The Tesseract parts skip when it is not installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { findTesseract } from '../src/features/redact/ocr.js'
import { scanFrames } from '../src/features/redact/scan.js'
import { overview } from '../src/features/redact/service.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { tempDir } from './helpers.js'
import { FAKE_EMAIL, FAKE_KEY, KEY_PIECES, startRedactSite, type RedactSite } from './fixtures/redact-site.js'

const TOKEN = 's'.repeat(40)
const VIEW = { width: 1100, height: 760 }
const haveTesseract = (await findTesseract()) !== undefined
const ready = ffmpegAvailable()
let app: App
let base: string
let site: RedactSite
let browser: Browser
let keyBox: { x: number; y: number; width: number; height: number }
let mailBox: { x: number; y: number; width: number; height: number }

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let json: any
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text }
}

beforeAll(async () => {
  site = await startRedactSite()
  browser = await chromium.launch()
  const dataDir = await tempDir('formrec-redact-scan-')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const page = await browser.newPage({ viewport: VIEW })
  await page.goto(site.url)
  keyBox = (await page.locator('#key').boundingBox())!
  mailBox = (await page.locator('#mail').boundingBox())!
  const png = path.join(dataDir, 'frame.png')
  await page.screenshot({ path: png })
  await page.close()
  const library = app.features.library
  await library.prepare('shot-one')
  execFileSync('ffmpeg', ['-v', 'error', '-loop', '1', '-framerate', '5', '-i', png, '-t', '4', '-c:v', 'libvpx-vp9', '-b:v', '1M', '-pix_fmt', 'yuv420p', path.join(library.folder('shot-one'), 'video.webm')])
  await library.save({ formrec: 1, id: 'shot-one', title: 'A still page', summary: '', source: 'agent', createdAt: new Date().toISOString(), durationMs: 4000, video: 'video.webm', viewport: VIEW, chapters: [] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await site?.close()
  await app?.close()
})

const covers = (box: { x: number; y: number; w: number; h: number }, el: { x: number; y: number; width: number; height: number }): boolean => {
  const ex = el.x / VIEW.width
  const ey = el.y / VIEW.height
  const ew = el.width / VIEW.width
  const eh = el.height / VIEW.height
  // The suggestion's box lies over most of the element and is not much larger than it.
  const ix = Math.max(0, Math.min(box.x + box.w, ex + ew) - Math.max(box.x, ex))
  const iy = Math.max(0, Math.min(box.y + box.h, ey + eh) - Math.max(box.y, ey))
  return (ix * iy) / (ew * eh) > 0.6 && box.w < ew * 1.6 && box.h < eh * 2.5
}

describe('a scan without Tesseract', () => {
  it.skipIf(!ready)('says so, finds nothing and keeps nothing', async () => {
    const library = app.features.library
    const env = { ...process.env, FORMREC_TESSERACT: '/nonexistent/tesseract' }
    const scan = await scanFrames(library, 'shot-one', { env })
    expect(scan).toMatchObject({ available: false, frames: 0, suggestions: [] })
    expect(scan.reason).toContain('Tesseract')
    const view = await overview(library, 'shot-one', env)
    expect(view.frames.tesseract).toBe(false)
    expect(view.frames.note).toContain('Tesseract')
  })
})

describe.skipIf(!haveTesseract || !ready)('a scan with Tesseract', () => {
  it('suggests a blur over the key and the email, for the span of the video, and keeps no text', async () => {
    expect((await call('/api/redact/shot-one/scan', 'POST')).status).toBe(202)
    let view = await call('/api/redact/shot-one')
    for (let i = 0; i < 240 && view.json.scanning; i++) {
      await new Promise((r) => setTimeout(r, 500))
      view = await call('/api/redact/shot-one')
    }
    expect(view.json.scanning).toBeNull()
    const s = view.json.frames.suggestions as { id: string; kind: string; startMs: number; endMs: number; box: { x: number; y: number; w: number; h: number }; applied: boolean }[]
    const key = s.find((x) => x.kind === 'key' && covers(x.box, keyBox))
    const mail = s.find((x) => x.kind === 'email' && covers(x.box, mailBox))
    expect(key, 'a key suggestion over the key').toBeDefined()
    expect(mail, 'an email suggestion over the email').toBeDefined()
    expect(key!.startMs).toBe(0)
    expect(key!.endMs).toBeGreaterThanOrEqual(3000)
    expect(key!.endMs).toBeLessThanOrEqual(5000)
    expect(view.json.frames.frames).toBeGreaterThanOrEqual(3)
    // Nothing that was read is in the reply or in the file.
    const record = await readFile(path.join(app.features.library.folder('shot-one'), 'redact.json'), 'utf8')
    for (const text of [view.text, record]) {
      for (const v of [FAKE_KEY, FAKE_EMAIL, ...KEY_PIECES, 'acme-fake', 'billing']) expect(text).not.toContain(v)
    }

    // Apply: a blur on the annotate track over the same box, drawn by the export filter.
    const applied = await call('/api/redact/shot-one', 'POST', { ids: [key!.id], what: 'frames' })
    expect(applied.json.frames).toEqual({ blurred: 1, byKind: { key: 1 } })
    const track = (await call('/api/annotate/shot-one')).json
    const blur = track.items.find((i: { id: string }) => i.id === `redact-${key!.id}`)
    expect(blur).toMatchObject({ kind: 'blur', startMs: key!.startMs, strength: 1 })
    expect(blur.x).toBeCloseTo(key!.box.x, 3)
    expect(blur.w).toBeCloseTo(key!.box.w, 3)
    expect((await call('/api/redact/shot-one')).json.frames.suggestions.find((x: { id: string }) => x.id === key!.id).applied).toBe(true)
    const filter = await call(`/api/annotate/shot-one/filter?width=${VIEW.width}&height=${VIEW.height}`)
    expect(filter.text).toContain('boxblur')
    // Applying again replaces the blur instead of adding another.
    await call('/api/redact/shot-one', 'POST', { ids: [key!.id], what: 'frames' })
    expect(((await call('/api/annotate/shot-one')).json.items as { kind: string }[]).filter((i) => i.kind === 'blur')).toHaveLength(1)
  }, 180_000)

  it('is not fooled by a picture without secrets', async () => {
    const library = app.features.library
    const page = await browser.newPage({ viewport: VIEW })
    await page.setContent('<body style="font:32px system-ui;margin:40px"><h1>Quarterly plan</h1><p>The meeting is on 2024-01-02 about internationalization.</p></body>')
    const dir = await tempDir('formrec-redact-blank-')
    const png = path.join(dir, 'f.png')
    await page.screenshot({ path: png })
    await page.close()
    await library.prepare('shot-two')
    execFileSync('ffmpeg', ['-v', 'error', '-loop', '1', '-framerate', '5', '-i', png, '-t', '3', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', path.join(library.folder('shot-two'), 'video.webm')])
    await library.save({ formrec: 1, id: 'shot-two', title: 'Plain', summary: '', source: 'agent', createdAt: new Date().toISOString(), durationMs: 3000, video: 'video.webm', chapters: [] })
    const scan = await scanFrames(library, 'shot-two')
    expect(scan.available).toBe(true)
    expect(scan.frames).toBeGreaterThan(0)
    expect(scan.suggestions).toEqual([])
  }, 120_000)
})

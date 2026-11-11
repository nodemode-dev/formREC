/**
 * The player's Privacy panel in the running app and a browser (needs `npm run build`): findings by kind and time from a
 * transcript, blur suggestions from a saved scan, Apply on one row, Apply all, seeking from a row. Layout shift is
 * measured at 4x CPU throttling for the page's own elements and must be 0; rows keep one fixed height; nothing the
 * panel shows is a found value. Screenshots go to FORMREC_SHOTS (default: the OS temp folder).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { writeRedact } from '../src/features/redact/transcript.js'
import { finish, readTranscript, writeTranscript } from '../src/features/transcripts/store.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'e'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-redact-shots')
const CLS = `window.__cls = 0; window.__clsDom = 0; window.__clsWhy = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__clsDom += e.value; const name = (n) => n ? (n.nodeType === 1 ? n.tagName.toLowerCase() + '[' + [...n.attributes].map((a) => a.name).filter((a) => a.startsWith('data-')).join(' ') + ']' : '#text') : '?'; window.__clsWhy.push(Math.round(e.startTime) + 'ms ' + e.value.toFixed(5) + ' ' + e.sources.map((s) => name(s.node) + ' ' + JSON.stringify(s.previousRect) + '->' + JSON.stringify(s.currentRect)).join(' | ')) } }).observe({ type: 'layout-shift', buffered: true })`
/** CPU throttling rate: 4x as the rules say; FORMREC_CPU_RATE raises it to look for a shift that only a slow machine shows. */
const CPU_RATE = Number(process.env['FORMREC_CPU_RATE'] ?? 4)
const SAY = 'Mail jane.doe@example.org about card 4242 4242 4242 4242 or call +1 415 555 0132 and use sk-test-Q7vK2mXw9LpR4tZbN8cYd3HsJ1uE5gAf please'
const ID = 'privacy-tour'
let app: App
let base: string
let browser: Browser

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'redact.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir('formrec-redact-e2e-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [] }) })
  const library = app.features.library
  await library.prepare(ID)
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-t', '4', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', path.join(library.folder(ID), 'video.webm')])
  await library.save({ formrec: 1, id: ID, title: 'Privacy tour', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 4000, video: 'video.webm', chapters: [] })
  const words = SAY.split(' ').map((text, i) => ({ text, startMs: i * 150, endMs: i * 150 + 120 }))
  await writeTranscript(library, ID, finish({ language: 'en', engine: 'test', words, edited: false, durationMs: 4000 }))
  await writeRedact(library, ID, {
    redact: 1, applied: [],
    scan: {
      at: new Date().toISOString(), available: true, frames: 4, intervalMs: 1000,
      suggestions: [
        { id: 'aaaaaaaaa1', kind: 'key', startMs: 0, endMs: 2000, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 } },
        { id: 'aaaaaaaaa2', kind: 'email', startMs: 2000, endMs: 4000, box: { x: 0.2, y: 0.5, w: 0.3, h: 0.05 } },
      ],
    },
  })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

const shift = (page: Page): Promise<{ all: number; dom: number }> =>
  page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } })
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 30_000 })

describe.skipIf(!ffmpegAvailable())('the Privacy panel', () => {
  it('lists what looks secret by kind and time, applies one and all, and moves nothing', async () => {
    browser = await chromium.launch()
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
    await ctx.addInitScript(CLS)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { throw e })
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE })

    await page.goto(`${base}/?token=${TOKEN}#/f/${ID}`)
    await page.click('[data-player-tab="privacy"]')
    const panel = page.locator('[data-redact-panel]')
    await panel.waitFor()
    const list = panel.locator('[data-redact-list]')
    const listBox = await list.boundingBox()
    await poll(() => list.getAttribute('data-count')).toBe('6')
    expect(await list.boundingBox()).toEqual(listBox)

    // Kinds, places and times; every row the same height; no found text anywhere in the panel.
    const rows = panel.locator('[data-redact-row]')
    expect(await rows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['kind']).sort())).toEqual(['card', 'email', 'email', 'key', 'key', 'phone'])
    const heights = await rows.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))
    expect(new Set(heights).size).toBe(1)
    expect(await rows.evaluateAll((els) => els.filter((e) => (e as HTMLElement).dataset['source'] === 'picture').length)).toBe(2)
    const text = (await panel.textContent()) ?? ''
    for (const piece of ['jane.doe', 'example.org', '4242', '415 555', 'Q7vK2mXw9']) expect(text).not.toContain(piece)
    expect(text).toContain('Email address')
    expect(text).toContain('Key or token')
    expect(await panel.locator('[data-redact-note]').textContent()).toBeTypeOf('string')
    await page.screenshot({ path: path.join(SHOTS, 'redact-privacy-panel.png') })

    // A row seeks to its moment.
    const phone = panel.locator('[data-redact-row][data-kind="phone"]')
    await phone.locator('[data-redact-seek]').click()
    await poll(() => page.evaluate(() => Math.round((document.querySelector('video') as HTMLVideoElement).currentTime * 1000))).toBeGreaterThan(1000)

    // Apply one word finding: the player is drawn again; the transcript lost that one only.
    await page.click('[data-player-tab="privacy"]')
    const card = panel.locator('[data-redact-row][data-kind="card"] [data-redact-apply]')
    await card.click()
    await poll(async () => (await readTranscript(app.features.library, ID))!.words.map((w) => w.text).join(' ').includes('[redacted card]')).toBe(true)
    const afterOne = (await readTranscript(app.features.library, ID))!.words.map((w) => w.text).join(' ')
    expect(afterOne).toContain('jane.doe@example.org')
    expect(afterOne).not.toContain('4242')

    // Apply all.
    await page.click('[data-player-tab="privacy"]')
    await panel.locator('[data-redact-list]').waitFor()
    await poll(() => panel.locator('[data-redact-apply-all]').isEnabled()).toBe(true)
    await panel.locator('[data-redact-apply-all]').click()
    await poll(async () => (await readTranscript(app.features.library, ID))!.words.map((w) => w.text).join(' ').includes('jane.doe')).toBe(false)
    await page.click('[data-player-tab="privacy"]')
    await poll(() => panel.locator('[data-redact-line]').textContent()).toContain('Everything found has been removed')
    expect(await panel.locator('[data-redact-apply-all]').isDisabled()).toBe(true)
    await page.screenshot({ path: path.join(SHOTS, 'redact-privacy-after.png') })

    const s = await shift(page)
    process.stdout.write(`redact layout shift (${CPU_RATE}x CPU throttling): ${JSON.stringify(s)}\n`)
    if (s.all > 0) process.stdout.write(`${(await page.evaluate(() => (window as unknown as { __clsWhy: string[] }).__clsWhy)).join('\n')}\n`)
    expect(s.dom).toBe(0)
    await ctx.close()
  }, 240_000)
})

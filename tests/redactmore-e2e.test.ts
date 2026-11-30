/**
 * The Privacy panel with the places redaction 0.9.0 adds (chapter titles and words, a comment, an exported captions file,
 * digits said aloud) and Settings, Redaction, in the running app and a browser (needs `npm run build`). Rows keep one
 * fixed height and the list keeps its box; nothing the panel shows is a found value; Apply on one row and Apply all
 * change the files; the Settings switch is on by default, is saved, and moves nothing. Layout shift is counted from first
 * paint at 4x CPU throttling for the page's own elements and must be 0. Screenshots go to FORMREC_SHOTS.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { EngageStore } from '../src/features/engage/store.js'
import { addComment } from '../src/features/engage/handlers.js'
import { finish, writeTranscript } from '../src/features/transcripts/store.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'f'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-redact-shots')
const CLS = `window.__cls = 0; window.__clsDom = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__clsDom += e.value } }).observe({ type: 'layout-shift', buffered: true })`
const EMAIL = 'jane.doe@example.org'
const KEY = 'sk-test-Q7vK2mXw9LpR4tZbN8cYd3HsJ1uE5gAf'
const SAY = 'The number is four two four two four two four two four two four two four two four two thanks'
const ID = 'privacy-more'
let app: App
let base: string
let dataDir: string
let browser: Browser

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'redact.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  dataDir = await tempDir('formrec-redactmore-e2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [] }) })
  const library = app.features.library
  await library.prepare(ID)
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-t', '4', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', path.join(library.folder(ID), 'video.webm')])
  await library.save({
    formrec: 1, id: ID, title: 'Privacy more', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 4000, video: 'video.webm',
    chapters: [{ stepId: 'a', title: `Sign in as ${EMAIL}`, say: `Paste ${KEY} here`, startMs: 500, endMs: 2000, code: [] }],
  })
  const words = SAY.split(' ').map((text, i) => ({ text, startMs: i * 150, endMs: i * 150 + 120 }))
  await writeTranscript(library, ID, finish({ language: 'en', engine: 'test', words, edited: false, durationMs: 4000 }))
  await addComment(new EngageStore(library, dataDir), { id: 'owner', name: 'Owner', owner: true }, ID, { text: `Write to ${EMAIL}`, atMs: 1500 })
  await writeFile(path.join(library.folder(ID), 'documents-export-abcd1234.srt'), `1\n00:00:01,000 --> 00:00:03,000\nMail ${EMAIL} now\n`)
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

const shift = (page: Page): Promise<{ all: number; dom: number }> =>
  page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } })
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 30_000 })

describe.skipIf(!ffmpegAvailable())('the Privacy panel and Settings, Redaction', () => {
  it('lists the new places, applies them, saves the switch, and moves nothing', async () => {
    browser = await chromium.launch()
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
    await ctx.addInitScript(CLS)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { throw e })
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })

    await page.goto(`${base}/?token=${TOKEN}#/f/${ID}`)
    await page.click('[data-player-tab="privacy"]')
    const panel = page.locator('[data-redact-panel]')
    await panel.waitFor()
    const list = panel.locator('[data-redact-list]')
    const listBox = await list.boundingBox()
    // A card said aloud, a chapter title (email), a chapter's words (key), a comment (email) and an exported captions file (email).
    await poll(() => list.getAttribute('data-count')).toBe('5')
    expect(await list.boundingBox()).toEqual(listBox)
    const rows = panel.locator('[data-redact-row]')
    expect(await rows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['kind']).sort())).toEqual(['card', 'email', 'email', 'email', 'key'])
    const heights = await rows.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))
    expect(new Set(heights).size).toBe(1)
    const labels = await panel.locator('.prv-where').evaluateAll((els) => els.map((e) => e.textContent).sort())
    expect(labels).toEqual(['Chapter title', 'Chapter words', 'Comment', 'Exported captions', 'Transcript'])
    const text = (await panel.textContent()) ?? ''
    for (const piece of ['jane.doe', 'example.org', 'Q7vK2mXw9', 'four two']) expect(text).not.toContain(piece)
    await page.screenshot({ path: path.join(SHOTS, 'redact-privacy-more.png') })

    // Apply one row (the chapter title): only that file changes.
    const title = rows.filter({ hasText: 'Chapter title' })
    await title.locator('[data-redact-apply]').click()
    const recordingJson = path.join(dataDir, 'recordings', ID, 'recording.json')
    await poll(async () => (await readFile(recordingJson, 'utf8')).includes('Sign in as [redacted email]')).toBe(true)
    expect(await readFile(recordingJson, 'utf8')).toContain(KEY)

    // Apply all. The player is drawn again after an apply: open the panel once it is back.
    await poll(async () => {
      if (!(await list.isVisible())) await page.click('[data-player-tab="privacy"]')
      return (await list.getAttribute('data-count')) === '4'
    }).toBe(true)
    await poll(() => panel.locator('[data-redact-apply-all]').isEnabled()).toBe(true)
    // The apply answers once every file is written (the recording first, then the comments and the exports).
    const applied = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/redact/${ID}`, { timeout: 60_000 })
    await panel.locator('[data-redact-apply-all]').click()
    expect((await applied).status()).toBe(200)
    expect(await readFile(recordingJson, 'utf8')).not.toContain(KEY)
    const engage = await new EngageStore(app.features.library, dataDir).read(ID)
    expect(engage.comments[0]!.text).toBe('Write to [redacted email]')
    expect(await readFile(path.join(dataDir, 'recordings', ID, 'documents-export-abcd1234.srt'), 'utf8')).toContain('Mail [redacted email] now')
    await poll(async () => {
      if (!(await list.isVisible())) await page.click('[data-player-tab="privacy"]')
      return list.getAttribute('data-count')
    }).toBe('0')
    await poll(() => panel.locator('[data-redact-line]').textContent()).toContain('Nothing that looks secret was found in the words')
    expect(await panel.locator('[data-redact-list]').getAttribute('data-count')).toBe('0')
    await list.waitFor()
    expect(await list.boundingBox()).toEqual(listBox)

    // Settings, Redaction: on by default, saved when changed.
    await page.click('[data-tool="settings"]')
    await page.click('[data-settings-tab="redaction"]')
    const box = page.locator('[data-redact-setting-auto]')
    await poll(() => box.isChecked()).toBe(true)
    const section = page.locator('[data-settings-page="redaction"]')
    const sectionBox = await section.boundingBox()
    await page.locator('[data-settings-page="redaction"] .rv-switch').click()
    await poll(async () => JSON.parse(await readFile(path.join(dataDir, 'redact', 'settings.json'), 'utf8')).autoRedact).toBe(false)
    expect(await box.isChecked()).toBe(false)
    expect(await section.boundingBox()).toEqual(sectionBox)
    await page.screenshot({ path: path.join(SHOTS, 'redact-settings.png') })
    await page.locator('[data-settings-page="redaction"] .rv-switch').click()
    await poll(async () => JSON.parse(await readFile(path.join(dataDir, 'redact', 'settings.json'), 'utf8')).autoRedact).toBe(true)

    const s = await shift(page)
    process.stdout.write(`redactmore layout shift (4x CPU throttling): ${JSON.stringify(s)}\n`)
    expect(s.dom).toBe(0)
    await ctx.close()
  }, 300_000)
})

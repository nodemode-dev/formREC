/**
 * Redaction while recording: a real walkthrough over a local page that shows a fake API key, a fake email and a fake
 * card number, has a password field, adds a second fake key after load and has a second page. The recorded frames are
 * read with Tesseract: with redaction on none of the values show; with it off the same run shows them (so the check can
 * fail). Also: a walkthrough's `redact` targets, and that the walkthrough, the recording and the log hold no value.
 * Skips without FFmpeg or Tesseract.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { findTesseract } from '../src/features/redact/ocr.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import { FAKE_CARD, FAKE_EMAIL, FAKE_KEY, KEY_PIECES, LATE_KEY, LATE_PIECES, startRedactSite, type RedactSite } from './fixtures/redact-site.js'
import { ocrFrames } from './fixtures/redact-ocr.js'

const ready = ffmpegAvailable() && (await findTesseract()) !== undefined
const run = ready ? describe : describe.skip
let site: RedactSite
let browser: Browser

beforeAll(async () => {
  site = await startRedactSite()
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  await site?.close()
})

const PASSWORD = 'correct-horse-9'
const fast = { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 }

function walkthrough(extra: Record<string, unknown> = {}) {
  const parsed = parseWalkthrough({
    formrec: 1,
    title: 'Settings tour',
    baseUrl: site.url,
    viewport: { width: 1100, height: 760 },
    pace: fast,
    capture: { quality: 'high' },
    ...extra,
    steps: [
      { id: 'open', title: 'Settings', say: 'The settings page.', action: { kind: 'goto', url: '/' }, holdMs: 1800 },
      { id: 'pw', title: 'Password', action: { kind: 'fill', target: { label: 'Password' }, secret: 'PAGE_PASSWORD' } },
      { id: 'nick', title: 'Nickname', action: { kind: 'fill', target: { label: 'Nickname' }, value: FAKE_KEY }, holdMs: 1200 },
      { id: 'late', title: 'Later', action: { kind: 'wait', ms: 600 }, holdMs: 1200 },
      { id: 'next', title: 'Next page', action: { kind: 'click', target: { text: 'Next page' } }, holdMs: 1800 },
    ],
  })
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
  return parsed.walkthrough
}

async function record(options: { autoRedact: boolean; redact?: Record<string, unknown>[] }) {
  const data = await tempDir('formrec-redact-')
  const library = new Library(data)
  const logs: string[] = []
  const rec = await recordWalkthrough(walkthrough(options.redact ? { redact: options.redact } : {}), {
    library, browser, autoRedact: options.autoRedact, baseline: false, quality: 'high', onNote: (n) => logs.push(n),
    env: { ...process.env, FORMREC_SECRET_PAGE_PASSWORD: PASSWORD },
  })
  return { rec, library, data, logs, video: path.join(library.folder(rec.id), rec.video ?? 'video.webm') }
}

const shows = (frames: string[], pieces: string[]): boolean => frames.some((text) => pieces.some((p) => text.includes(p)))

run('redaction while recording a walkthrough', () => {
  it('shows the values with redaction off and none of them with it on', async () => {
    const off = await record({ autoRedact: false })
    expect(off.rec.chapters.every((c) => !c.error)).toBe(true)
    const offFrames = await ocrFrames(off.video, 2)
    // The check can fail: the same run without redaction shows the key, the late key and the card.
    expect(shows(offFrames, KEY_PIECES)).toBe(true)
    expect(shows(offFrames, LATE_PIECES)).toBe(true)
    expect(shows(offFrames, ['4242 4242'])).toBe(true)

    const on = await record({ autoRedact: true, redact: [{ selector: '#acct' }] })
    expect(on.rec.chapters.every((c) => !c.error)).toBe(true)
    const frames = await ocrFrames(on.video, 2)
    expect(frames.length).toBeGreaterThan(8)
    for (const piece of [...KEY_PIECES, ...LATE_PIECES, '4242 4242', 'acme-fake', 'billing.desk', '7314', '8851']) {
      expect(shows(frames, [piece]), `a frame shows ${piece.slice(0, 4)}...`).toBe(false)
    }
    // The page around the covers still reads.
    expect(shows(frames, ['Settings'])).toBe(true)
    expect(shows(frames, ['Next page'])).toBe(true)
  }, 240_000)

  it('keeps no value in the recording, its files or the notes', async () => {
    const on = await record({ autoRedact: true })
    const names = await readdir(on.library.folder(on.rec.id))
    const text = (await Promise.all(names.filter((n) => /\.(json|vtt|srt|txt|md)$/.test(n)).map((n) => readFile(path.join(on.library.folder(on.rec.id), n), 'utf8')))).join('\n')
    for (const value of [FAKE_KEY, LATE_KEY, FAKE_EMAIL, FAKE_CARD, PASSWORD]) {
      expect(text).not.toContain(value)
      expect(on.logs.join('\n')).not.toContain(value)
    }
  }, 120_000)
})

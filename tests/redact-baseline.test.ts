/**
 * The freshness baseline (wtdiff) keeps the text of the element each step is about and of the section around it. With
 * automatic redaction on, a recording's folder must not hold a key, a card number or an email the page showed there
 * either. A real recording with the baseline on; every text file of the recording folder is searched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import { FAKE_CARD, FAKE_EMAIL, FAKE_KEY, LATE_KEY, startRedactSite, type RedactSite } from './fixtures/redact-site.js'

let site: RedactSite
let browser: Browser
beforeAll(async () => { site = await startRedactSite(); browser = await chromium.launch() })
afterAll(async () => { await browser?.close(); await site?.close() })

function walk() {
  const parsed = parseWalkthrough({
    formrec: 1, title: 'Baseline tour', baseUrl: site.url, viewport: { width: 1100, height: 760 },
    pace: { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 },
    steps: [
      { id: 'open', title: 'Open', action: { kind: 'goto', url: '/' }, holdMs: 1000 },
      { id: 'key', title: 'The key', highlight: { selector: '#key' }, holdMs: 300 },
      { id: 'mail', title: 'The email', highlight: { selector: '#mail' }, holdMs: 300 },
      { id: 'late', title: 'Later', action: { kind: 'wait', ms: 900 }, highlight: { selector: 'form' }, holdMs: 300 },
    ],
  })
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
  return parsed.walkthrough
}

async function texts(folder: string): Promise<string> {
  const out: string[] = []
  const walkDir = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) await walkDir(full)
      else if (/\.(json|vtt|srt|txt|md)$/.test(e.name)) out.push(await readFile(full, 'utf8'))
    }
  }
  await walkDir(folder)
  return out.join('\n')
}

describe('the baseline of a redacted recording', () => {
  it('holds no value the page showed, and still has a baseline', async () => {
    const library = new Library(await tempDir('formrec-redact-baseline-'))
    const rec = await recordWalkthrough(walk(), { library, browser, quality: 'standard' })
    const text = await texts(library.folder(rec.id))
    expect(text).toContain('"baseline"')
    for (const value of [FAKE_KEY, LATE_KEY, FAKE_EMAIL, FAKE_CARD]) expect(text, `the folder holds ${value.slice(0, 6)}...`).not.toContain(value)
  }, 90_000)
})

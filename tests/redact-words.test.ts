/**
 * Secrets that reach a recording through words and addresses, not through the page's pixels: a key in a step's `say`,
 * title or the walkthrough's summary (drawn as a caption by the overlay, which the page script cannot read, and written
 * to the chapters and captions), and a key or token in the page address (stored as the chapter's pageUrl, read by the AI
 * and shown on share pages). A real recording of a local page; the files of the recording are searched for the values.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { scrubUrl, typedSecrets } from '../src/runner/redact.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import { startRedactSite, type RedactSite } from './fixtures/redact-site.js'

const SAY_KEY = 'sk-test-SayWords7vK2mXw9LpR4tZbN8cYd3'
const URL_KEY = 'ghp_UrlQueryZk3Tn8Qw5Lr2Vb7Xc9Hd4Jf6'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r'
const TITLE_KEY = 'sk-test-TitleWords7vK2mXw9LpR4tZbN8c'

let site: RedactSite
let browser: Browser
beforeAll(async () => { site = await startRedactSite(); browser = await chromium.launch() })
afterAll(async () => { await browser?.close(); await site?.close() })

function walk() {
  const parsed = parseWalkthrough({
    formrec: 1, title: 'Callback tour', summary: `Use ${TITLE_KEY} to sign in.`, baseUrl: site.url, viewport: { width: 900, height: 600 },
    pace: { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 },
    steps: [
      { id: 'one', title: 'Callback', say: `The key ${SAY_KEY} is shown here, write to support@example.test.`, action: { kind: 'goto', url: `/two?token=${URL_KEY}&plain=1#access_token=${JWT}` }, holdMs: 400 },
    ],
  })
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'))
  return parsed.walkthrough
}

async function everything(folder: string): Promise<string> {
  const names = await readdir(folder)
  return (await Promise.all(names.filter((n) => /\.(json|vtt|srt|txt|md)$/.test(n)).map((n) => readFile(path.join(folder, n), 'utf8')))).join('\n')
}

describe('secrets in words and addresses', () => {
  it('scrubUrl replaces tokens in the query, the fragment and the path, and keeps the rest', () => {
    const out = scrubUrl(`https://app.example.test/reset/${URL_KEY}/done?plain=1&token=${URL_KEY}#access_token=${JWT}`)
    expect(out).not.toContain(URL_KEY)
    expect(out).not.toContain(JWT)
    expect(out).toContain('https://app.example.test/reset/')
    expect(out).toContain('plain=1')
    expect(scrubUrl('http://127.0.0.1:3000/settings/profile?tab=billing')).toBe('http://127.0.0.1:3000/settings/profile?tab=billing')
  })

  it('typedSecrets also returns keys written in say, titles and the summary, and leaves emails and plain words', () => {
    const found = typedSecrets(walk())
    expect(found).toContain(SAY_KEY)
    expect(found).toContain(TITLE_KEY)
    expect(found.some((f) => f.includes('support@'))).toBe(false)
  })

  it('a recording holds none of them: not in chapters, captions or the walkthrough, and the address says what it hid', async () => {
    const library = new Library(await tempDir('formrec-redact-words-'))
    const logs: string[] = []
    const rec = await recordWalkthrough(walk(), { library, browser, baseline: false, quality: 'standard', onNote: (n) => logs.push(n) })
    const text = await everything(library.folder(rec.id))
    for (const value of [SAY_KEY, URL_KEY, JWT, TITLE_KEY]) {
      expect(text).not.toContain(value)
      expect(logs.join('\n')).not.toContain(value)
    }
    expect(rec.chapters[0]!.pageUrl).toContain('/two?')
    expect(rec.chapters[0]!.pageUrl).toContain('plain=1')
    expect(text).toContain('support@example.test')
  }, 90_000)

  it('with autoRedact off the address is kept as it was (the person asked for no covering)', async () => {
    const library = new Library(await tempDir('formrec-redact-words-off-'))
    const rec = await recordWalkthrough(walk(), { library, browser, baseline: false, quality: 'standard', autoRedact: false })
    expect(rec.chapters[0]!.pageUrl).toContain(URL_KEY)
  }, 90_000)
})

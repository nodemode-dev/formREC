/**
 * `formrec record --no-redact` through the built CLI (needs `npm run build`): the same walkthrough of a local page that
 * shows a fake key is recorded three times, and the frames are read with Tesseract. By default the key is covered; with
 * --no-redact it shows (so the check can fail); with the owner's switch off in the data folder it shows, and --no-redact
 * is not needed. The help text names the flag. Skips without FFmpeg, Tesseract or the build.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { findTesseract } from '../src/features/redact/ocr.js'
import { writeRedactSettings } from '../src/features/redact/settings.js'
import { Library } from '../src/store/library.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { tempDir } from './helpers.js'
import { KEY_PIECES, startRedactSite, type RedactSite } from './fixtures/redact-site.js'
import { ocrFrames } from './fixtures/redact-ocr.js'

const run = promisify(execFile)
const CLI = path.resolve(import.meta.dirname, '..', 'dist', 'src', 'cli.js')
const ready = existsSync(CLI) && ffmpegAvailable() && (await findTesseract()) !== undefined
const suite = ready ? describe : describe.skip

let site: RedactSite
let walkFile = ''

beforeAll(async () => {
  site = await startRedactSite()
  const dir = await tempDir('formrec-redact-cli-walk-')
  walkFile = path.join(dir, 'tour.json')
  await writeFile(walkFile, JSON.stringify({
    formrec: 1, title: 'Settings tour', baseUrl: site.url, viewport: { width: 1100, height: 760 },
    pace: { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 }, capture: { quality: 'high' },
    steps: [{ id: 'open', title: 'Settings', say: 'The settings page.', action: { kind: 'goto', url: '/' }, holdMs: 1800 }],
  }))
})
afterAll(async () => site?.close())

async function record(data: string, flags: string[]): Promise<string[]> {
  const { stdout } = await run('node', [CLI, 'record', walkFile, '--codebase', path.dirname(walkFile), ...flags], { env: { ...process.env, FORMREC_DATA: data, FORMREC_TOKEN: 'x'.repeat(40) }, timeout: 150_000 })
  const id = (JSON.parse(stdout) as { id: string }).id
  const library = new Library(data)
  const rec = await library.get(id)
  return ocrFrames(path.join(library.folder(id), rec!.video ?? 'video.webm'), 2)
}
const shows = (frames: string[]): boolean => frames.some((text) => KEY_PIECES.some((p) => text.includes(p)))

suite('formrec record --no-redact', () => {
  it('covers the key by default and shows it with --no-redact', async () => {
    const covered = await record(await tempDir('formrec-redact-cli-'), [])
    expect(covered.length).toBeGreaterThan(2)
    expect(shows(covered)).toBe(false)
    const open = await record(await tempDir('formrec-redact-cli-'), ['--no-redact'])
    expect(shows(open)).toBe(true)
  }, 400_000)

  it('follows the owner switch in the data folder when the flag is absent', async () => {
    const data = await tempDir('formrec-redact-cli-')
    await writeRedactSettings(data, { autoRedact: false })
    expect(shows(await record(data, []))).toBe(true)
  }, 200_000)

  it('names the flag in the help', async () => {
    const { stdout } = await run('node', [CLI, 'help'])
    expect(stdout).toContain('--no-redact')
    expect((await readdir(path.dirname(CLI))).includes('cli.js')).toBe(true)
  })
})

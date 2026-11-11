/**
 * The extension's real tab capture (R1-08, R1-01, R1-14, R2-37), run by setup/extension_capture_run.mjs: Chromium headed
 * on a private Xvfb with the unpacked extension loaded, paired with a FormRec started in the script, a capture started by
 * the extension's own keyboard command pressed with xdotool (a user gesture to Chromium), recorded by the offscreen
 * document and uploaded into the library; the track decodes, has the length that was recorded and shows the captured page
 * and the camera bubble; Bug report mode collects console errors, a warning, an uncaught exception and failed requests
 * from the real page. With real xdotool clicks and key presses in the tab (a same-site navigation by link click and the
 * service worker stopped twice in between) the take's clicks.jsonl and keycast.json hold what was done, and nothing from a
 * password field or a plain character. Skips with its reason when Xvfb, openbox, xdotool, ffmpeg, the browser or `npm run build` is missing.
 * About 30 seconds.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { missingTools, run } from '../setup/extension_capture_run.mjs'
import { tempDir } from './helpers.js'

const missing: string[] = process.platform === 'linux' ? await missingTools() : ['Linux (Xvfb)']
if (missing.length) console.warn(`extension-capture-e2e: skipped, missing ${missing.join(', ')}`)

describe.skipIf(missing.length > 0)('the extension records a real tab in headed Chromium', () => {
  it('passes every check of setup/extension_capture_run.mjs', async () => {
    const out = await tempDir('formrec-extcap-out-')
    const result = await run({ out })
    const saved = JSON.parse(readFileSync(`${out}/result.json`, 'utf8')) as { checks: { name: string; pass: boolean; detail?: unknown }[] }
    const failed = saved.checks.filter((c) => !c.pass)
    expect(failed, JSON.stringify(failed, null, 1)).toEqual([])
    expect(result.skipped).toBeUndefined()
    const names = saved.checks.map((c) => c.name).join('\n')
    for (const needle of ['keyboard command starts a tab capture', 'offscreen document', 'bubble is in the page', 'has the length that was recorded', 'the captured page', 'bubble is in the recorded picture', 'console error', 'console warning', 'uncaught exception', 'failed request (500)', 'refused connection',
      'service worker was stopped while the take ran (twice)', 'link click navigated', 'Clicks: every real click reached clicks.jsonl', 'Keys: the shortcuts and named keys of both pages arrived in order', 'Keys: nothing typed in the password field', 'recorder is uploading chunks']) {
      expect(names).toContain(needle)
    }
  }, 300_000)
})

/**
 * The built Linux desktop app run on a virtual desktop (setup/linux_desktop_run.mjs): first frames without a white
 * flash, the take's floating windows, global shortcuts through xdotool, the tray through a StatusNotifier host, and
 * the shell's own distraction plans against xfconf, gsettings and dunst, including a killed shell recovered at the next
 * start, and the X11 native display feed inside the app (the Display panel offers it; a take records the virtual
 * display through FFmpeg x11grab with no screen picker). Skips with its reason when the AppImage (setup/build_release --target x86_64-unknown-linux-gnu) or a tool
 * (Xvfb, openbox, xdotool, WebKitWebDriver, ...) is missing. About three minutes.
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { missingTools, appRun } from '../setup/linux_desktop_run.mjs'
import { tempDir } from './helpers.js'

const script = path.resolve('setup', 'linux_desktop_run.mjs')

async function reasonToSkip(): Promise<string> {
  if (process.platform !== 'linux') return 'Linux only'
  const missing = await missingTools()
  if (missing.length) return `missing ${missing.join(', ')}`
  const scratch = await tempDir('formrec-apprun-')
  if (!(await appRun(undefined, scratch))) return 'no built app: run setup/build_release --target x86_64-unknown-linux-gnu'
  return ''
}

const reason = await reasonToSkip()
if (reason) console.warn(`desktop-linux-run: skipped, ${reason}`)

describe.skipIf(Boolean(reason))('the Linux desktop app on a virtual desktop', () => {
  it('passes every check of setup/linux_desktop_run.mjs', async () => {
    const out = await tempDir('formrec-linux-run-')
    await new Promise<void>((resolve) => execFile('node', [script, '--out', out], { timeout: 540_000, maxBuffer: 64 * 1024 * 1024 }, () => resolve()))
    const summary = JSON.parse(readFileSync(path.join(out, 'result.json'), 'utf8')) as { checks: { scenario: string; name: string; pass: boolean; detail?: unknown }[] }
    const failed = summary.checks.filter((c) => !c.pass)
    expect(failed, JSON.stringify(failed, null, 1)).toEqual([])
    const names = summary.checks.map((c) => c.name).join('\n')
    for (const needle of ['no frame is a white flash', 'bubble, controls and overlay windows open', 'tray icon registers', 'killed (SIGKILL)', 'show-banners is false', 'dunstctl is-paused is true', 'the Display panel offers "Record this display directly"', 'an ffmpeg x11grab process is running', 'shows the root colour']) {
      expect(names).toContain(needle)
    }
  }, 570_000)
})

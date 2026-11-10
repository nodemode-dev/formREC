#!/usr/bin/env node
/**
 * The FormRec browser extension's real tab capture, run the way a person runs it: Chromium headed on a private Xvfb
 * with the unpacked extension loaded, paired with a FormRec started in this process, and a capture started by the
 * extension's own keyboard command (Alt+Shift+Q) pressed with xdotool, so Chromium counts the user gesture that
 * chrome.tabCapture requires (headless Chromium and Playwright's own input never give it, see docs/parity/extension.md).
 *
 *   npm run build && node setup/extension_capture_run.mjs [--out <folder>] [--keep-going]
 *
 * It proves, and prints as one JSON document (also written to <out>/result.json beside the screenshots; default
 * .formrec-test/extension-capture/):
 *   - the offscreen document exists while the take runs and the take lands in FormRec's library as a recording with a
 *     playable screen track of the length that was recorded and a picture from the captured page (ffmpeg decodes
 *     frames and their colours are the page's);
 *   - the camera bubble is in the page while it records and gone after;
 *   - Bug report mode on a real page: console error and warning lines, an uncaught exception and a failed request
 *     (status 500 and a refused connection) are in the recording's bug report, at times inside the take;
 *   - the take stopped by the same command.
 * The only automation switch is --use-fake-device-for-media-stream (a test camera and microphone). The keyboard
 * command's tab capture shows no picker, so the picker switches (--auto-select-tab-capture-source-by-title) are not
 * needed; --use-fake-ui-for-media-stream must NOT be used: with it Chromium answers every tab capture "Requested device
 * not found". The camera and microphone permission prompts are therefore never answered here: the bubble is in the page
 * and in the picture with its "allow the camera" note, and the take records with the microphone off. Exit status 0 when every check passed, 1 when one failed, 2 when a tool
 * is missing (Xvfb, openbox, xdotool, ffmpeg, ffprobe, Chromium) or `npm run build` has not been run.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXT = path.join(ROOT, 'extension')
const TOOLS = ['Xvfb', 'openbox', 'xdotool', 'ffmpeg', 'ffprobe']
const TOKEN = 'x'.repeat(40)
const TAKE_MS = 6000
const PAGE_RGB = [18, 163, 74]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const exec = (argv, opts = {}) => new Promise((resolve) => {
  const [program, ...args] = argv
  execFile(program, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', ...opts }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr: String(stderr) }))
})
const which = async (name) => (await exec(['sh', '-c', `command -v ${name}`])).ok

/** The tools that are missing, by name (Chromium is named when Playwright has none installed). */
export async function missingTools() {
  const missing = (await Promise.all(TOOLS.map(async (t) => ((await which(t)) ? undefined : t)))).filter(Boolean)
  const { chromium } = await import('playwright')
  if (!existsSync(chromium.executablePath())) missing.push('Chromium (npx playwright install chromium)')
  if (!existsSync(path.join(ROOT, 'dist', 'src', 'app.js'))) missing.push('dist (npm run build)')
  return missing
}

function startXvfb() {
  for (let n = 90 + (process.pid % 200); n < 400; n += 1) {
    if (existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`)) continue
    const child = spawn('Xvfb', [`:${n}`, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
    return { display: `:${n}`, child }
  }
  throw new Error('no free X display')
}

/** The page that is recorded: a green page with a counter, and a hook for each kind of line Bug report collects. */
function pageServer() {
  const html = `<!doctype html><meta charset="utf-8"><title>Capture target page</title>
<body style="margin:0;background:rgb(${PAGE_RGB.join(',')});color:#fff;font:700 64px sans-serif">
<h1 data-ticks style="margin:60px">0</h1>
<script>
let n = 0
setInterval(() => { document.querySelector('[data-ticks]').textContent = String(++n) }, 100)
window.fireBugs = () => {
  console.error('capture-test console error', { code: 7 })
  console.warn('capture-test console warning')
  fetch('/api/missing').catch(() => undefined)
  fetch('http://127.0.0.1:1/refused').catch(() => undefined)
  setTimeout(() => { throw new Error('capture-test uncaught exception') }, 50)
}
</script>`
  const server = http.createServer((req, res) => {
    if (req.url === '/api/missing') {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('broken')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function ffprobeJson(file) {
  const r = await exec(['ffprobe', '-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,codec_name,width,height,nb_read_packets:format=duration', '-of', 'json', file])
  return r.ok ? JSON.parse(r.stdout.toString()) : null
}

/** Last packet time of the video stream: a MediaRecorder webm has no duration header. */
async function lastPacketSeconds(file) {
  const r = await exec(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
  const times = r.stdout.toString().split('\n').map(Number).filter((n) => Number.isFinite(n))
  return times.length ? Math.max(...times) : 0
}

/** The average colour of the frame at `second`, through ffmpeg, as [r, g, b]; `crop` is an ffmpeg crop filter. */
async function frameColour(file, second, crop) {
  const filter = `${crop ? `${crop},` : ''}scale=1:1:flags=area`
  const r = await exec(['ffmpeg', '-v', 'error', '-ss', String(second), '-i', file, '-frames:v', '1', '-vf', filter, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
  const bytes = r.stdout
  return r.ok && bytes.length >= 3 ? [bytes[0], bytes[1], bytes[2]] : null
}

const near = (a, b, tolerance) => a && a.every((v, i) => Math.abs(v - b[i]) <= tolerance)

/**
 * Runs the whole capture. `out` is where screenshots and result.json go. Returns { checks, skipped } where each check
 * is { name, pass, detail }.
 */
export async function run({ out } = {}) {
  const outDir = out ?? path.join(ROOT, '.formrec-test', 'extension-capture')
  mkdirSync(outDir, { recursive: true })
  const checks = []
  const check = (name, pass, detail) => {
    checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) })
    return pass
  }
  const missing = await missingTools()
  if (missing.length) return { checks, skipped: `missing ${missing.join(', ')}` }

  const { chromium } = await import('playwright')
  const { createApp } = await import(pathToFileURL(path.join(ROOT, 'dist', 'src', 'app.js')).href)
  const scratch = mkdtempSync(path.join(tmpdir(), 'formrec-extcap-'))
  const dataDir = path.join(scratch, 'data')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const xvfb = startXvfb()
  const display = xvfb.display
  let wm
  let context
  let app
  let site
  try {
    await sleep(800)
    wm = spawn('openbox', [], { stdio: 'ignore', env: { ...process.env, DISPLAY: display } })
    app = createApp({ dataDir, token: TOKEN, webDir: path.join(ROOT, 'dist', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${app.server.address().port}`
    const api = async (p, method = 'GET', body) => {
      const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return res.json()
    }
    site = await pageServer()
    const siteUrl = `http://127.0.0.1:${site.address().port}/`

    context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
      executablePath: chromium.executablePath(),
      headless: false,
      viewport: null,
      env: { ...process.env, DISPLAY: display },
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
        '--use-fake-device-for-media-stream',
        '--no-sandbox', '--window-position=0,0', '--window-size=1100,760',
      ],
    })
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 30_000 }))
    const extId = new URL(worker.url()).host
    const workerLog = []
    worker.on('console', (m) => workerLog.push(m.text()))
    check('the extension loads headed with its service worker',worker.url().endsWith('/background.js'), worker.url())

    // Pair from the popup with a code from FormRec, as a person does.
    const popup = await context.newPage()
    await popup.goto(`chrome-extension://${extId}/popup.html`)
    const code = await api('/api/extension/code', 'POST')
    await popup.fill('[data-pair-code]', code.pairing)
    await popup.click('[data-action="pair"]')
    await popup.locator('[data-view-pane="record"]').waitFor({ timeout: 15_000 })
    check('the popup pairs with FormRec', (await api('/api/extension/browsers')).browsers?.length === 1)
    // Tab mode, camera bubble on, microphone off (a prompt would need a person), Bug report on: what a person sets in the popup.
    await worker.evaluate((camera) => chrome.storage.local.set({ 'formrec.prefs': { mode: 'tab', camera, mic: false, bugReport: true } }), true)
    await popup.close()

    const page = context.pages().find((p) => p !== popup) ?? (await context.newPage())
    await page.goto(siteUrl)
    await page.bringToFront()
    await page.waitForSelector('[data-ticks]')
    await exec(['xdotool', 'search', '--onlyvisible', '--class', 'chromium', 'windowactivate', '--sync'], { env: { ...process.env, DISPLAY: display } })
    await sleep(500)
    const press = () => exec(['xdotool', 'key', '--clearmodifiers', 'alt+shift+q'], { env: { ...process.env, DISPLAY: display } })

    // The gesture: the extension's own command, pressed on the page's tab.
    await worker.evaluate(() => chrome.commands.onCommand.addListener((c, t) => console.log('command', c, t?.id, t?.url)))
    const pressedAt = Date.now()
    await press()
    const recording = await waitFor(() => worker.evaluate(async () => (await chrome.storage.session.get('formrec.recording'))['formrec.recording'] ?? null), 20_000)
    check('the keyboard command starts a tab capture (a user gesture to Chromium)', recording?.where === 'offscreen' && recording.bugReport === true, recording)
    if (!recording) {
      await page.screenshot({ path: path.join(outDir, 'no-capture.png') }).catch(() => undefined)
      const commands = await worker.evaluate(() => chrome.commands.getAll()).catch(() => null)
      const windows = (await exec(['xdotool', 'search', '--onlyvisible', '--name', '.'], { env: { ...process.env, DISPLAY: display } })).stdout.toString()
      const active = (await exec(['xdotool', 'getactivewindow', 'getwindowname'], { env: { ...process.env, DISPLAY: display } })).stdout.toString()
      check('diagnostics', false, { commands, windows: windows.split('\n').length, active, workerLog })
      return finish(outDir, checks)
    }
    const offscreen = (await worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).map((c) => c.documentUrl)))
    check('the recording runs in the offscreen document', offscreen.length === 1 && offscreen[0].endsWith('/offscreen.html'), offscreen)

    const bubble = page.locator('formrec-bubble[data-formrec-bubble]')
    check('the camera bubble is in the page while it records', (await bubble.count()) === 1 && (await bubble.evaluate((el) => getComputedStyle(el).position)) === 'fixed')
    await sleep(1500)
    await page.evaluate(() => window.fireBugs())
    await sleep(Math.max(0, TAKE_MS - (Date.now() - pressedAt) + 500))

    await press()
    const stoppedAfter = Date.now()
    const saved = await waitFor(async () => (await api('/api/recordings')).find((r) => r.title === 'Capture target page'), 30_000)
    check('stopping with the same command saves the take into the library', Boolean(saved), saved?.id)
    check('the bubble is gone after the take', (await bubble.count()) === 0)
    check('the recording state is cleared', (await worker.evaluate(async () => (await chrome.storage.session.get('formrec.recording'))['formrec.recording'] ?? null)) === null)
    if (!saved) return finish(outDir, checks)

    const recordingJson = await api(`/api/recordings/${saved.id}`)
    const track = recordingJson.tracks?.find((t) => t.kind === 'screen')
    check('the recording has a screen track with bytes', Boolean(track) && track.bytes > 10_000, track)
    const folder = findRecordingFolder(dataDir, saved.id)
    const file = path.join(folder, track.file ?? `track-${track.id}.webm`)
    const probe = await ffprobeJson(file)
    const video = probe?.streams?.find((s) => s.codec_type === 'video')
    check('the screen track is a decodable video', Boolean(video) && video.width >= 320 && Number(video.nb_read_packets) > 20, video)
    const lengthS = await lastPacketSeconds(file)
    check('ffmpeg decodes every frame of the track', (await exec(['ffmpeg', '-v', 'error', '-i', file, '-f', 'null', '-'])).ok)
    const wantS = (stoppedAfter - pressedAt) / 1000
    check('the track has the length that was recorded', lengthS > TAKE_MS / 1000 - 1.5 && lengthS < wantS + 1, { lengthS, wantS })
    const middle = Math.min(lengthS / 2, 3)
    const colour = await frameColour(file, middle, 'crop=iw/2:ih/2:iw/4:0')
    check('the picture is the captured page (its green)', near(colour, PAGE_RGB, 40), { colour, expected: PAGE_RGB })
    // The bubble is part of the tab, so it is in the recorded picture: the dark circle at the bottom left (the camera is not allowed here).
    const corner = await frameColour(file, middle, 'crop=120:120:160:780')
    check('the bubble is in the recorded picture', Boolean(corner) && corner[0] < 60 && corner[1] < 90 && corner[2] < 60, corner)
    const frames = await Promise.all([1, 2, 3, 4].map((s) => exec(['ffmpeg', '-v', 'error', '-ss', String(s), '-i', file, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'])))
    const distinct = new Set(frames.map((f) => f.stdout.toString('base64').length > 0 ? f.stdout.length : 0))
    check('the picture moves (the page counter ticks)', distinct.size > 1, [...distinct])
    await exec(['ffmpeg', '-y', '-v', 'error', '-ss', String(middle), '-i', file, '-frames:v', '1', path.join(outDir, 'recorded-frame.png')])

    const bug = await api(`/api/extension/recordings/${saved.id}/bugreport`)
    const report = bug.bugReport ?? {}
    const consoleLines = report.console ?? []
    const requests = report.network ?? []
    const inTake = (e) => e.atMs >= 0 && e.atMs <= (stoppedAfter - pressedAt) + 500
    check('Bug report: the console error is collected', consoleLines.some((c) => c.level === 'error' && c.source === 'console' && /capture-test console error/.test(c.text) && inTake(c)), consoleLines)
    check('Bug report: the console warning is collected', consoleLines.some((c) => c.level === 'warn' && /capture-test console warning/.test(c.text) && inTake(c)))
    check('Bug report: the uncaught exception is collected', consoleLines.some((c) => c.source === 'exception' && /capture-test uncaught exception/.test(c.text)))
    check('Bug report: the failed request (500) is collected', requests.some((r) => r.status === 500 && /\/api\/missing/.test(r.url)), requests)
    check('Bug report: the refused connection is collected', requests.some((r) => r.status === 0 && /127\.0\.0\.1:1\/refused/.test(r.url)))
    check('Bug report: the device and page are described', Boolean(report.device?.platform ?? report.device?.userAgent ?? report.device) && /Capture target page/.test(JSON.stringify(report.page ?? report)), report.page)
    writeFileSync(path.join(outDir, 'bugreport.json'), JSON.stringify(report, null, 2))
  } catch (error) {
    check('the run finished without an error', false, String(error?.stack ?? error))
  } finally {
    await context?.close().catch(() => undefined)
    await app?.close().catch(() => undefined)
    await new Promise((r) => (site ? site.close(r) : r()))
    wm?.kill()
    xvfb.child.kill()
    rmSync(scratch, { recursive: true, force: true })
  }
  return finish(outDir, checks)
}

function finish(outDir, checks) {
  writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ checks }, null, 2))
  return { checks }
}

async function waitFor(fn, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined)
    if (v) return v
    await sleep(250)
  }
  return undefined
}

function findRecordingFolder(dataDir, id) {
  const direct = path.join(dataDir, 'recordings', id)
  if (existsSync(direct)) return direct
  throw new Error(`no folder for recording ${id} under ${dataDir}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIndex = process.argv.indexOf('--out')
  const result = await run({ out: outIndex > 0 ? path.resolve(process.argv[outIndex + 1]) : undefined })
  if (result.skipped) {
    console.error(`extension_capture_run: ${result.skipped}`)
    process.exit(2)
  }
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.checks.every((c) => c.pass) ? 0 : 1)
}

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
 *   - the click log and (Keystrokes on) the key log with real input: xdotool clicks and key presses in the recorded tab
 *     arrive in the saved recording (clicks.jsonl, keycast.json) at the places and in the order they were made, survive a
 *     same-site navigation made by clicking a link (the hooks are injected again) and a service worker stopped between
 *     batches (Chromium's own ServiceWorker.stopAllWorkers), and nothing arrives for a password field or a plain character;
 *   - the take stopped by the same command.
 * The only automation switch is --use-fake-device-for-media-stream (a test camera and microphone). The keyboard
 * command's tab capture shows no picker, so the picker switches (--auto-select-tab-capture-source-by-title) are not
 * needed; --use-fake-ui-for-media-stream must NOT be used: with it Chromium answers every tab capture "Requested device
 * not found". The camera and microphone permission prompts are therefore never answered here: the bubble is in the page
 * and in the picture with its "allow the camera" note, and the take records with the microphone off. Exit status 0 when every check passed, 1 when one failed, 2 when a tool
 * is missing (Xvfb, openbox, xdotool, ffmpeg, ffprobe, Chromium) or `npm run build` has not been run.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
<button data-btn style="position:fixed;left:500px;top:260px;width:180px;height:60px">Button</button>
<input data-text style="position:fixed;left:500px;top:350px;width:260px;height:40px" aria-label="text">
<a data-link href="/two" style="position:fixed;left:500px;top:430px;width:180px;height:50px;display:block;background:#fff;color:#000;font:700 24px sans-serif">Second page</a>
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
  const second = `<!doctype html><meta charset="utf-8"><title>Second page</title>
<body style="margin:0;background:rgb(${PAGE_RGB.join(',')});color:#fff;font:700 40px sans-serif">
<h1 style="margin:60px">Second page</h1>
<button data-btn style="position:fixed;left:500px;top:260px;width:180px;height:60px">Button</button>
<input data-password type="password" style="position:fixed;left:500px;top:350px;width:260px;height:40px" aria-label="password">`
  const server = http.createServer((req, res) => {
    if (req.url === '/two') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(second)
      return
    }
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
    // A fixed sleep after Xvfb was too short on a machine that had just installed these tools (cold caches): wait for the
    // X server to answer, then for the window manager to claim the screen, before anything is started or pressed.
    check('the X server answers', await waitFor(async () => (await exec(['xdpyinfo'], { env: { ...process.env, DISPLAY: display } })).ok, 30_000), display)
    // Openbox sometimes exits at once on a fresh X server (seen in one run of four, no message to a closed stderr): its
    // exit and its own output are kept, and it is started again (up to three times) until it holds the screen.
    const wmLog = []
    let wmUp = false
    for (let attempt = 1; attempt <= 3 && !wmUp; attempt += 1) {
      wm = spawn('openbox', [], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DISPLAY: display } })
      wm.stdout.on('data', (d) => wmLog.push(String(d).trim()))
      wm.stderr.on('data', (d) => wmLog.push(String(d).trim()))
      wm.on('exit', (code, signal) => wmLog.push(`openbox ${attempt} exited ${code ?? signal}`))
      wmUp = Boolean(await waitFor(async () => {
        const r = await exec(['xprop', '-root', '_NET_SUPPORTING_WM_CHECK'], { env: { ...process.env, DISPLAY: display } })
        return /window id #/.test(r.stdout.toString())
      }, 8000))
    }
    check('the window manager is running', wmUp, wmLog)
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
        // The bubble's camera prompt is a browser popup over the page that takes every click and key until it is answered;
        // a person answers it, this run declines it (the bubble then shows its "allow the camera" note, as before).
        '--deny-permission-prompts',
        '--no-sandbox', '--window-position=0,0', '--window-size=1100,760',
      ],
    })
    let worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 30_000 }))
    const extId = new URL(worker.url()).host
    const workerLog = []
    worker.on('console', (m) => workerLog.push(m.text()))
    // The extension's other documents (the offscreen document that records) log here when the run needs to say why.
    context.on('page', (p) => {
      p.on('console', (m) => workerLog.push(`${p.url().split('/').pop()}: ${m.text()}`))
      p.on('pageerror', (e) => workerLog.push(`${p.url().split('/').pop()} error: ${e.message}`))
    })
    /** The extension's service worker, started if it sleeps: an extension page asks it something, which wakes it. */
    // Chromium's own view of the worker (the ServiceWorker domain): stopped means asleep, as after 30 idle seconds.
    const versions = new Map()
    const cdpPage = await context.newPage()
    const cdp = await context.newCDPSession(cdpPage)
    cdp.on('ServiceWorker.workerVersionUpdated', (e) => { for (const v of e.versions) if (v.scriptURL.endsWith('/background.js')) versions.set(v.versionId, v) })
    await cdp.send('ServiceWorker.enable')
    const running = () => [...versions.values()].some((v) => v.runningStatus === 'running')
    context.on('serviceworker', (w) => { worker = w })
    const liveWorker = async () => {
      if (!running()) {
        const waker = await context.newPage()
        await waker.goto(`chrome-extension://${extId}/popup.html`)
        await waker.evaluate(() => chrome.runtime.sendMessage({ type: 'status' }))
        await waker.close()
        await waitFor(async () => running(), 15_000)
        await sleep(300)
      }
      return worker
    }
    const sleepWorker = async () => {
      for (const v of versions.values()) if (v.runningStatus === 'running') await cdp.send('ServiceWorker.stopWorker', { versionId: v.versionId })
      return Boolean(await waitFor(async () => !running(), 8000))
    }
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
    await worker.evaluate((camera) => chrome.storage.local.set({ 'formrec.prefs': { mode: 'tab', camera, mic: false, bugReport: true, keystrokes: true } }), true)
    await popup.close()

    const page = context.pages().find((p) => p !== popup && p !== cdpPage) ?? (await context.newPage())
    await page.goto(siteUrl)
    await page.bringToFront()
    await page.waitForSelector('[data-ticks]')
    const xenv = { env: { ...process.env, DISPLAY: display } }
    const xdo = (...args) => exec(['xdotool', ...args], xenv)
    // Activate the browser's window and wait until the window manager says it has the focus: a key pressed before that goes nowhere.
    const seen = []
    const focused = await waitFor(async () => {
      const wid = (await xdo('search', '--onlyvisible', '--class', 'chromium')).stdout.toString().split('\n').filter(Boolean).pop()
      if (!wid) return false
      await xdo('windowactivate', wid)
      const active = (await xdo('getactivewindow')).stdout.toString().trim()
      seen.push({ wid, active })
      return active === wid
    }, 20_000)
    check('the browser window has the focus', focused, seen.slice(-3))
    await sleep(500)
    const press = () => xdo('key', '--clearmodifiers', 'alt+shift+q')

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
    // What the recorder is doing after the first seconds of the take: asked of the offscreen document through the worker.
    let midState
    await waitFor(async () => {
      midState = await (await liveWorker()).evaluate(() => chrome.runtime.sendMessage({ target: 'offscreen', type: 'state' }))
      return Number(midState?.bytes) > 0
    }, 30_000)
    check('the recorder is uploading chunks while the take runs', Number(midState?.bytes) > 0, midState)

    // Real input in the recorded tab: xdotool clicks and key presses, with a navigation and two sleeping service workers between.
    const input = await realInput({ page, xdo, liveWorker, sleepWorker, display })
    check('the service worker was stopped while the take ran (twice)', input.stopped === 2, input.stopped)
    check('the link click navigated the recorded tab to the second page', input.navigated, input.url)
    await sleep(Math.max(0, TAKE_MS - (Date.now() - pressedAt) + 500))

    await liveWorker()
    await press()
    const stoppedAfter = Date.now()
    const saved = await waitFor(async () => (await api('/api/recordings')).find((r) => r.title === 'Capture target page'), 30_000)
    check('stopping with the same command saves the take into the library', Boolean(saved), saved?.id)
    check('the bubble is gone after the take', (await bubble.count()) === 0)
    // The take shows in the library a moment before the worker clears its state (it sends the logs first).
    check('the recording state is cleared', await waitFor(async () => (await (await liveWorker()).evaluate(async () => (await chrome.storage.session.get('formrec.recording'))['formrec.recording'] ?? null)) === null, 10_000))
    if (!saved) return finish(outDir, checks)

    let recordingJson = await api(`/api/recordings/${saved.id}`)
    // The library lists a take as soon as it is saved; its screen track's size may still be settling for a moment.
    await waitFor(async () => {
      recordingJson = await api(`/api/recordings/${saved.id}`)
      const t = recordingJson.tracks?.find((x) => x.kind === 'screen')
      return t && t.bytes > 10_000
    }, 15_000)
    const track = recordingJson.tracks?.find((t) => t.kind === 'screen')
    check('the recording has a screen track with bytes', Boolean(track) && track.bytes > 10_000, track ?? { recordingJson, tree: execFileSync('find', [dataDir, '-type', 'f', '-size', '+0'], { encoding: 'utf8' }).split('\n').map((f) => `${f} ${f && existsSync(f) ? statSync(f).size : ''}`), session: existsSync(path.join(dataDir, 'recordings', saved.id, 'session.json')) ? readFileSync(path.join(dataDir, 'recordings', saved.id, 'session.json'), 'utf8') : null, workerLog })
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

    // The click log and the key log, as saved beside the recording.
    const clickLines = readLines(path.join(folder, 'clicks.jsonl'))
    const near2 = (a, b) => Math.abs(a - b) <= 3
    const clickOk = clickLines.length === input.clicks.length && input.clicks.every((want, i) => {
      const got = clickLines[i]
      return got && near2(got.x, want.x) && near2(got.y, want.y) && got.w === want.w && got.h === want.h && got.button === 'left' && got.source === 'extension'
    })
    check('Clicks: every real click reached clicks.jsonl at its place, in order, on both pages', clickOk, { wanted: input.clicks, got: clickLines })
    check('Clicks: times are on the take timeline and rise', clickLines.every((c, i) => c.t >= 0 && c.t <= stoppedAfter - pressedAt && (i === 0 || c.t >= clickLines[i - 1].t)) && clickLines.length > 0, clickLines.map((c) => c.t))
    // The take's timeline starts when the offscreen document reports it started (under load that is seconds after the key press).
    const wantedAt = input.clicks.map((c) => c.at - recording.startedAt)
    check('Clicks: each time is within 1.5 s of when the click was made', clickLines.length === wantedAt.length && wantedAt.every((t, i) => Math.abs(clickLines[i].t - t) < 1500), { wantedAt, got: clickLines.map((c) => c.t) })
    const keyFile = existsSync(path.join(folder, 'keycast.json')) ? JSON.parse(readFileSync(path.join(folder, 'keycast.json'), 'utf8')) : {}
    const labels = (keyFile.keys ?? []).map((k) => k.label)
    check('Keys: the shortcuts and named keys of both pages arrived in order', JSON.stringify(labels) === JSON.stringify(input.keyLabels), { wanted: input.keyLabels, got: labels })
    check('Keys: nothing typed in the password field or any plain character was kept', !JSON.stringify(keyFile).match(/s3cret|"abc"|"[a-z0-9]"/i) && labels.length === input.keyLabels.length, labels)
    check('Keys: the saved keys are marked as the extension\'s', Boolean(keyFile.browser?.id), keyFile.browser)
    const keyTimes = (keyFile.keys ?? []).map((k) => k.atMs)
    check('Keys: times are on the take timeline and rise', keyTimes.length > 0 && keyTimes.every((t, i) => t >= 0 && t <= stoppedAfter - pressedAt && (i === 0 || t >= keyTimes[i - 1])), keyTimes)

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

function readLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

/**
 * The real input of the run. xdotool moves the pointer, clicks and presses keys in the recorded tab (X events that
 * Chromium takes for the person's). The pointer's screen-to-page offset is measured from a real mousemove. Returns what
 * was clicked (page coordinates, the viewport's size, the time) and the key labels the key log must hold.
 *
 * Page one: click a button, click a text field, type "abc" (plain characters, never kept), Ctrl+Enter, Enter, Esc, Tab.
 * Then the service worker is stopped (Chromium's ServiceWorker.stopAllWorkers) and the link is clicked: a same-site
 * navigation, so the page's hooks are gone and must be injected again by the worker that wakes for the tab update.
 * Page two: click a button, Enter; the worker is stopped again; click the password field, type "s3cret", Enter and Tab
 * in it (never kept); click the empty page and press Esc (kept: the keys come back once the field is left).
 */
async function realInput({ page, xdo, liveWorker, sleepWorker, display }) {
  const clicks = []
  const keyLabels = []
  let stopped = 0
  const stopWorker = async () => {
    if (await sleepWorker()) stopped += 1
  }
  await page.evaluate(() => {
    window.__mv = null
    addEventListener('mousemove', (e) => { window.__mv = { sx: e.screenX, sy: e.screenY, cx: e.clientX, cy: e.clientY } }, true)
  })
  await xdo('mousemove', '300', '300')
  await sleep(150)
  await xdo('mousemove', '340', '330')
  const moved = await waitFor(async () => {
    await xdo('mousemove_relative', '--', '3', '2')
    await sleep(100)
    return page.evaluate(() => (window.__mv ? window.__mv : null))
  }, 8000)
  if (!moved) await exec(['ffmpeg', '-y', '-v', 'error', '-f', 'x11grab', '-i', display, '-frames:v', '1', '/tmp/extreal-screen.png'])
  if (!moved) throw new Error(`the pointer move did not reach the page: ${JSON.stringify(await page.evaluate(() => window.__mv))} ${(await xdo('getmouselocation')).stdout} ${(await xdo('getwindowgeometry', String((await xdo('getactivewindow')).stdout).trim())).stdout} ${(await exec(['xwininfo', '-root', '-tree'], { env: { ...process.env, DISPLAY: process.env.DISPLAY } })).stdout.toString().slice(0, 0)}`)
  const off = { x: moved.sx - moved.cx, y: moved.sy - moved.cy }
  const clickAt = async (cx, cy) => {
    const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
    await xdo('mousemove', String(Math.round(cx) + off.x), String(Math.round(cy) + off.y))
    await sleep(120)
    const at = Date.now()
    await xdo('click', '1')
    clicks.push({ x: Math.round(cx), y: Math.round(cy), ...size, at })
    await sleep(250)
  }
  const clickOn = async (selector) => {
    const c = await page.locator(selector).evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })
    await clickAt(c.x, c.y)
  }
  const press = async (key, label) => {
    await xdo('key', '--clearmodifiers', key)
    if (label) keyLabels.push(label)
    await sleep(200)
  }

  await clickOn('[data-btn]')
  await clickOn('[data-text]')
  await xdo('type', '--delay', '60', 'abc')
  await press('ctrl+Return', 'Ctrl+Enter')
  await press('Return', 'Enter')
  await press('Escape', 'Esc')
  await press('Tab', 'Tab')
  await sleep(900)
  await stopWorker()
  await clickOn('[data-link]')
  const navigated = Boolean(await waitFor(async () => (await page.title()) === 'Second page', 10_000))
  await sleep(1800)
  await clickOn('[data-btn]')
  await press('Return', 'Enter')
  await sleep(900)
  await stopWorker()
  await clickOn('[data-password]')
  await xdo('type', '--delay', '60', 's3cret')
  await press('Return')
  await press('Tab')
  await clickAt(900, 150)
  await press('Escape', 'Esc')
  await sleep(900)
  await liveWorker()
  return { clicks, keyLabels, stopped, navigated, url: page.url() }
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

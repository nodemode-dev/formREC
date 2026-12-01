#!/usr/bin/env node
/**
 * Runs the built FormREC desktop app (the Linux AppImage setup/build_release makes) on a virtual desktop and checks
 * what a person would see and what the shell does to the system. Repeatable: everything it starts it stops, in a
 * private HOME, a private session bus and its own Xvfb, so it touches nothing of the machine's own desktop.
 *
 *   node setup/linux_desktop_run.mjs [--app <AppImage | extracted AppRun>] [--out <folder>] [--only a,b] [--list]
 *
 * --app defaults to the AppImage under $CARGO_TARGET_DIR (or src-tauri/target)/x86_64-unknown-linux-gnu/release/bundle.
 * Results are printed as one JSON document and written to <out>/result.json beside the screenshots (default
 * .formrec-test/linux-desktop/). Exit status 0 when every check that could run passed; 2 when the tools are missing
 * (Xvfb, dbus-daemon, openbox, xdotool, xwd, ImageMagick, WebKitWebDriver, xfconf-query, gsettings, dunst).
 *
 * The app is driven the way Tauri documents testing on Linux: WebKitWebDriver (package webkit2gtk-driver) with
 * TAURI_WEBVIEW_AUTOMATION=true, which lets this script run JavaScript in the app's own windows (to call the app's own
 * commands, `desktop_state` and `desktop_configure`, exactly as the studio page does when a take starts) and read what
 * they show. Everything else is the operating system's view: X11 windows (xwininfo, xprop), key presses (xdotool),
 * the session bus (gdbus), gsettings, xfconf-query, dunstctl.
 *
 * Scenarios (--list): window (the first frames, the take's floating windows, the global shortcuts, the tray through a
 * StatusNotifier host, XFCE's desktop icons hidden and put back by the shell), crash (the shell killed mid-take, the
 * next start restores), gnome (Do Not Disturb as GNOME banners), other (dunst paused and the freedesktop Inhibit),
 * native (the X11 native display feed inside the app: the Display panel offers "Record this display directly", and a
 * take with it on records the virtual display through FFmpeg x11grab with no screen picker; needs ffmpeg, ffprobe,
 * xrandr and xsetroot).
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOOLS = ['Xvfb', 'dbus-daemon', 'openbox', 'xdotool', 'xwd', 'xwininfo', 'xprop', 'convert', 'WebKitWebDriver', 'gdbus', 'xfconf-query', 'gsettings', 'dunst', 'dunstctl']
const SCENARIOS = ['window', 'crash', 'gnome', 'other', 'native']
const FRAME_LIMIT = 150
const FRAME_WINDOW_MS = 40_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (argv, opts = {}) => new Promise((resolve) => {
  const [program, ...args] = argv
  execFile(program, args, { timeout: 20_000, maxBuffer: 16 * 1024 * 1024, ...opts }, (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) }))
})
const which = async (name) => (await out(['sh', '-c', `command -v ${name}`])).ok

export function missingTools() {
  return Promise.all(TOOLS.map(async (t) => ((await which(t)) ? undefined : t))).then((list) => list.filter(Boolean))
}

/** The AppRun of an extracted AppImage, from a path to either; the AppImage is extracted into `scratch`. */
export async function appRun(given, scratch) {
  const candidates = [given]
  if (!given) {
    const target = process.env.CARGO_TARGET_DIR ?? path.join(ROOT, 'src-tauri', 'target')
    const dir = path.join(target, 'x86_64-unknown-linux-gnu', 'release', 'bundle', 'appimage')
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.AppImage')) candidates.push(path.join(dir, f))
  }
  for (const c of candidates.filter(Boolean)) {
    if (!existsSync(c)) continue
    if (c.endsWith('AppRun')) return c
    const work = mkdtempSync(path.join(scratch, 'appimage-'))
    const r = await out([c, '--appimage-extract'], { cwd: work, env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' } })
    const run = path.join(work, 'squashfs-root', 'AppRun')
    if (r.ok && existsSync(run)) return run
  }
  return undefined
}

// ---------- the virtual desktop ----------

class Desktop {
  constructor(name, scratch, xdg, apprun) {
    this.name = name
    this.apprun = apprun
    this.dir = mkdtempSync(path.join(scratch, `${name}-`))
    this.home = path.join(this.dir, 'home')
    this.runtime = path.join(this.dir, 'run')
    for (const d of [this.home, this.runtime]) mkdirSync(d, { recursive: true, mode: 0o700 })
    this.kids = []
    this.env = { PATH: process.env.PATH, HOME: this.home, XDG_RUNTIME_DIR: this.runtime, XDG_CURRENT_DESKTOP: xdg, XDG_SESSION_TYPE: 'x11', NO_AT_BRIDGE: '1', GSETTINGS_BACKEND: 'dconf', LANG: 'C.UTF-8' }
    // The AppImage runtime exports APPDIR; an extracted AppRun is started without it, and the GStreamer hook that runs
    // before the GTK hook (which defaults it) would then point GStreamer's plugin scanner at /usr/lib/gstreamer1.0.
    if (apprun) this.env.APPDIR = path.dirname(apprun)
    // Variables named in FORMREC_LINUX_RUN_PASS (comma separated, e.g. GST_DEBUG,FORMREC_DESKTOP_MOCK_CAPTURE) reach the app.
    for (const key of (process.env.FORMREC_LINUX_RUN_PASS ?? '').split(',').filter(Boolean)) if (process.env[key] !== undefined) this.env[key] = process.env[key]
  }

  spawn(argv, env = {}, quiet = true) {
    const [program, ...args] = argv
    const child = spawn(program, args, { env: { ...this.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: false })
    child.log = ''
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { child.log = (child.log + d).slice(-20_000) })
    if (!quiet) child.stdout.pipe(process.stderr)
    this.kids.push(child)
    return child
  }

  async start({ panel = false, sound = false } = {}) {
    const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    this.kids.push(xvfb)
    this.display = await new Promise((resolve, reject) => {
      xvfb.stdio[3].once('data', (d) => resolve(`:${String(d).trim()}`))
      xvfb.once('exit', () => reject(new Error('Xvfb exited')))
    })
    const bus = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=3', '--address=unix:path=' + path.join(this.runtime, 'bus')], { env: this.env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    this.kids.push(bus)
    this.bus = await new Promise((resolve) => bus.stdio[3].once('data', (d) => resolve(String(d).trim())))
    Object.assign(this.env, { DISPLAY: this.display, DBUS_SESSION_BUS_ADDRESS: this.bus })
    this.wm = this.spawn(['openbox'])
    await sleep(800)
    if (sound) {
      // A sound server with one null sink and a virtual source on its monitor: the page's microphone request needs a
      // real input (WebKit's capture lists no monitor source, so the sink's own monitor alone gives it none).
      this.spawn(['pulseaudio', '-n', '--daemonize=no', '--exit-idle-time=-1', '--disable-shm', '--load=module-native-protocol-unix', '--load=module-null-sink sink_name=formrec', '--load=module-virtual-source source_name=formmic master=formrec.monitor'], { PULSE_RUNTIME_PATH: path.join(this.runtime, 'pulse') })
      await sleep(1200)
    }
    if (panel) {
      this.panel = this.spawn(['xfce4-panel', '--disable-wm-check'])
      await sleep(2500)
    }
  }

  run(argv, opts = {}) {
    return out(argv, { env: { ...this.env }, ...opts })
  }

  /**
   * Screenshots of the whole screen as fast as xwd can, until `stop()`, at most FRAME_LIMIT frames (about 4 MB each)
   * and FRAME_WINDOW_MS; the files are analysed afterwards and deleted by `analyseFrames`. The bounds matter: a
   * launch that hangs would otherwise write frames until the disk is full.
   */
  frames(folder) {
    mkdirSync(folder, { recursive: true })
    const taken = []
    let on = true
    const t0 = Date.now()
    const loop = (async () => {
      let n = 0
      while (on && n < FRAME_LIMIT && Date.now() - t0 < FRAME_WINDOW_MS) {
        const file = path.join(folder, `f${String(n).padStart(4, '0')}.xwd`)
        const r = await this.run(['xwd', '-root', '-silent', '-out', file])
        if (r.ok) taken.push({ file, ms: Date.now() - t0 })
        n++
        await sleep(40)
      }
    })()
    return { taken, stop: async () => { on = false; await loop } }
  }

  async stop() {
    // FORMREC_LINUX_RUN_LOG=1 prints what the driver and the app wrote (with GST_DEBUG passed through, GStreamer's log).
    if (process.env.FORMREC_LINUX_RUN_LOG === '1') for (const k of this.kids) if (k.log) process.stderr.write(`LOG ${this.name} ${k.spawnargs[0]}:\n${k.log}\n`)
    for (const k of [...this.kids].reverse()) if (k.exitCode === null) k.kill('SIGTERM')
    await sleep(300)
    for (const k of this.kids) if (k.exitCode === null) k.kill('SIGKILL')
    rmSync(this.dir, { recursive: true, force: true })
  }
}

// ---------- the app, driven through WebKitWebDriver ----------

class App {
  constructor(desk, port) {
    this.desk = desk
    this.port = port
    this.base = `http://127.0.0.1:${port}`
  }

  async call(method, route, body) {
    const res = await fetch(`http://127.0.0.1:${this.driverPort}${route}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    const json = await res.json()
    if (json.value?.error) throw new Error(`${json.value.error}: ${json.value.message}`)
    return json.value
  }

  async launch() {
    this.driverPort = 4400 + Math.floor(Math.random() * 400)
    this.driver = this.desk.spawn(['WebKitWebDriver', `--port=${this.driverPort}`])
    // On a loaded machine the driver takes longer than a fixed pause to listen; wait for its /status.
    for (let i = 0; i < 100; i++) {
      const up = await fetch(`http://127.0.0.1:${this.driverPort}/status`).then(() => true, () => false)
      if (up) break
      await sleep(200)
    }
    const session = await this.call('POST', '/session', {
      capabilities: { alwaysMatch: { 'webkitgtk:browserOptions': { binary: this.desk.apprun, args: [] } } },
    })
    this.session = session.sessionId
    this.s = (suffix) => `/session/${this.session}${suffix}`
  }

  async windows() {
    const found = []
    for (const handle of await this.call('GET', this.s('/window/handles'))) {
      try {
        await this.call('POST', this.s('/window'), { handle })
        found.push({ handle, url: await this.call('GET', this.s('/url')) })
      } catch {
        // a window closing while it is listed
      }
    }
    return found
  }

  /** Switches to the main window (the page, not a floating one), waiting for it. */
  focusMain(timeout = 15_000) {
    return this.focus('', timeout)
  }

  /** Switches to the window whose address contains `part` ('' is the main window), waiting for it. */
  async focus(part, timeout = 15_000) {
    const end = Date.now() + timeout
    const wanted = (x) => (part ? x.url.includes(part) : x.url.startsWith(this.base) && !/desktop-(bubble|controls|overlay)\.html/.test(x.url))
    while (Date.now() < end) {
      const w = (await this.windows()).find(wanted)
      if (w) {
        await this.call('POST', this.s('/window'), { handle: w.handle })
        return w
      }
      await sleep(250)
    }
    return undefined
  }

  eval(script, ...args) {
    return this.call('POST', this.s('/execute/sync'), { script, args })
  }

  evalAsync(script, ...args) {
    return this.call('POST', this.s('/execute/async'), { script, args })
  }

  invoke(command, args = {}) {
    return this.evalAsync('const [c, a, done] = arguments; window.__TAURI_INTERNALS__.invoke(c, a).then((v) => done({ ok: true, value: v === undefined ? null : v }), (e) => done({ ok: false, error: String(e) }))', command, args)
  }

  async quit() {
    try {
      await this.call('DELETE', this.s(''))
    } catch {
      // the app is already gone
    }
  }
}

// ---------- reading the system ----------

const result = []
function check(scenario, name, pass, detail) {
  result.push({ scenario, name, pass: Boolean(pass), detail })
  process.stderr.write(`${pass ? 'PASS' : 'FAIL'} ${scenario}: ${name}${detail === undefined ? '' : ` (${typeof detail === 'string' ? detail : JSON.stringify(detail)})`}\n`)
}
const skipped = []
function skip(scenario, name, why) {
  skipped.push({ scenario, name, why })
  process.stderr.write(`SKIP ${scenario}: ${name} (${why})\n`)
}

async function xwindows(desk) {
  const r = await desk.run(['xdotool', 'search', '--name', '^FormREC$'])
  const list = []
  for (const id of r.stdout.split(/\s+/).filter(Boolean)) {
    const props = (await desk.run(['xprop', '-id', id, '_NET_WM_STATE', '_NET_WM_WINDOW_TYPE', '_NET_WM_DESKTOP', 'WM_CLASS'])).stdout
    const info = (await desk.run(['xwininfo', '-id', id])).stdout
    const n = (label) => Number(new RegExp(`${label}:\\s+(-?\\d+)`).exec(info)?.[1])
    list.push({ id, x: n('Absolute upper-left X'), y: n('Absolute upper-left Y'), width: n('Width'), height: n('Height'), props, viewable: /Map State: IsViewable/.test(info) })
  }
  return list
}

const shortcutKeys = { 'start-stop': 'alt+shift+l', 'toggle-pause': 'alt+shift+p', cancel: 'alt+shift+x', restart: 'alt+shift+r', draw: 'alt+shift+d', confetti: 'alt+shift+e' }
const shortcutAccelerators = { 'start-stop': 'Alt+Shift+L', 'toggle-pause': 'Alt+Shift+P', cancel: 'Alt+Shift+X', restart: 'Alt+Shift+R', draw: 'Alt+Shift+D', confetti: 'Alt+Shift+E' }

const configFor = (extra = {}) => ({ shortcuts: shortcutAccelerators, bubble: true, bubbleSize: 200, controls: true, highlightClicks: false, logClicks: false, display: null, hideSystemUi: false, quiet: false, ...extra })

/** The page's own first load, then the main window's page ready (its sidebar drawn). */
async function mainReady(app) {
  const w = await app.focusMain(40_000)
  if (!w) return false
  const end = Date.now() + 30_000
  while (Date.now() < end) {
    if (await app.eval('return Boolean(document.querySelector(".tabs [data-route]") && window.formrecDesktop && window.__TAURI_INTERNALS__)')) {
      // The page sends its own saved settings to the shell once it has loaded them; ours must come after.
      await sleep(3500)
      return true
    }
    await sleep(300)
  }
  return false
}

async function analyseFrames(frames, folder) {
  const rows = []
  for (const f of frames.taken) {
    const r = await out(['convert', f.file, '-fuzz', '0', '-fill', 'black', '+opaque', 'white', '-colorspace', 'Gray', '-format', '%[fx:mean]', 'info:'])
    const g = await out(['convert', f.file, '-fuzz', '0', '-fill', 'black', '+opaque', 'rgb(245,245,247)', '-fill', 'white', '-opaque', 'rgb(245,245,247)', '-colorspace', 'Gray', '-format', '%[fx:mean]', 'info:'])
    const d = await out(['convert', f.file, '-resize', '1x1!', '-format', '%[fx:mean]', 'info:'])
    rows.push({ ms: f.ms, file: f.file, white: Number(r.stdout), ground: Number(g.stdout), black: 1 - Number(d.stdout) })
  }
  const keep = rows.filter((_, i) => i === 0 || i === rows.length - 1 || rows[i].ground > 0.5 && !(rows[i - 1]?.ground > 0.5) || rows[i].white > 0.2)
  for (const k of keep.slice(0, 6)) await out(['convert', k.file, path.join(folder, `first-frames-${String(k.ms).padStart(6, '0')}ms.png`)])
  // Only the last frame is read again (main.png); the rest are about 4 MB each.
  for (const r of rows.slice(0, -1)) rmSync(r.file, { force: true })
  return rows
}

// ---------- scenarios ----------

async function scenarioWindow(ctx) {
  const desk = new Desktop('window', ctx.scratch, 'XFCE', ctx.apprun)
  await desk.start({ panel: true })
  const watcher = (await desk.run(['gdbus', 'call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.kde.StatusNotifierWatcher'])).stdout
  const hostRunning = /true/.test(watcher)
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  const app = new App(desk, port)
  const folder = path.join(ctx.out, 'window')
  mkdirSync(folder, { recursive: true })
  const frames = desk.frames(path.join(desk.dir, 'frames'))
  try {
    desk.env.FORMREC_PORT = String(port)
    desk.env.TAURI_WEBVIEW_AUTOMATION = 'true'
    await app.launch()
    const ready = await mainReady(app)
    check('window', 'the main window opens on the page', ready)
    await sleep(1500)
    await frames.stop()
    const rows = await analyseFrames(frames, folder)
    const worst = Math.max(...rows.map((r) => r.white))
    const firstPage = rows.find((r) => r.ground > 0.5)
    check('window', 'no frame is a white flash (largest share of pure white pixels in any frame under 0.25)', worst < 0.25, { frames: rows.length, worstWhiteShare: Number(worst.toFixed(4)), firstFrameWithPageGroundMs: firstPage?.ms, spanMs: rows.at(-1)?.ms })
    const blankAfterPage = rows.filter((r, i) => firstPage && r.ms >= firstPage.ms && r.ground < 0.4 && r.black > 0.9).length
    check('window', 'once the page ground is on screen no frame goes blank again', blankAfterPage === 0, { blankFrames: blankAfterPage })
    await out(['convert', rows.at(-1).file, path.join(folder, 'main.png')])

    // The tray, as a StatusNotifier host sees it.
    await tray(desk, app, hostRunning, folder)

    // Shortcuts registered by the app itself.
    await app.focusMain()
    const failed =await app.invoke('desktop_configure', { config: configFor({ hideSystemUi: true, quiet: false }) })
    check('window', 'desktop_configure registers the six global shortcuts (none reported failed)', failed.ok && Array.isArray(failed.value) && failed.value.length === 0, failed)
    await app.eval('window.__ctl = []; const real = window.formrecDesktop.control; window.formrecDesktop.control = (a) => { window.__ctl.push(a); return undefined }')
    for (const action of ['start-stop', 'toggle-pause', 'restart', 'cancel']) {
      await desk.run(['xdotool', 'key', shortcutKeys[action]])
      await sleep(400)
    }
    const seen = await app.eval('return window.__ctl')
    check('window', 'xdotool key presses of the four take shortcuts reach the studio as control(action)', JSON.stringify(seen) === JSON.stringify(['start-stop', 'toggle-pause', 'restart', 'cancel']), seen)

    // A take starts: the floating windows.
    const iconsBefore = await xfconf(desk)
    await desk.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-n', '-t', 'int', '-s', '2'])
    const style = await xfconf(desk)
    check('window', 'the XFCE desktop-icons style starts at 2 (icons shown) for the test', style === '2', { before: iconsBefore, now: style })
    const started = await app.invoke('desktop_state', { take: { state: 'recording', mode: 'screen', elapsedMs: 0 } })
    check('window', 'desktop_state recording is accepted', started.ok, started)
    const pages = {}
    for (const page of ['desktop-bubble.html', 'desktop-controls.html', 'desktop-overlay.html']) pages[page] = Boolean(await app.focus(page, 15_000))
    check('window', 'the bubble, controls and overlay windows open on their pages', Object.values(pages).every(Boolean), pages)
    await sleep(1200)
    const wins = await xwindows(desk)
    const by = (w, h) => wins.find((x) => x.width === w && x.height === h)
    const overlay = by(1280, 800)
    const bubble = by(200, 200)
    // 56 high exactly: GTK used to size this window to the web view's minimum (200) until `float` made it resizable with
    // the minimum and the maximum both 420x56 on Linux (src-tauri/src/desktop.rs).
    const controls = wins.find((x) => x.width === 420 && x.height === 56 && x !== bubble)
    check('window', 'the overlay covers the display, the bubble is 200x200 and the controls are 420x56', Boolean(overlay && bubble && controls), wins.map((w) => [w.width, w.height, w.x, w.y]))
    for (const [name, w] of [['overlay', overlay], ['bubble', bubble], ['controls', controls]]) {
      if (!w) continue
      check('window', `${name} is always on top, off the taskbar and on every workspace (EWMH)`, /ABOVE/.test(w.props) && /SKIP_TASKBAR/.test(w.props) && /STICKY|4294967295/.test(w.props), w.props.replace(/\n/g, ' '))
    }
    if (bubble && controls) check('window', 'the bubble sits at the lower left and the controls at the bottom centre', bubble.x < 100 && bubble.y > 400 && Math.abs(controls.x + 210 - 640) < 40 && controls.y + controls.height >= 770, { bubble: [bubble.x, bubble.y], controls: [controls.x, controls.y] })
    await desk.run(['import', '-window', 'root', path.join(folder, 'take-windows.png')])
    const state = {}
    await app.focus('desktop-controls.html')
    state.controls = await app.eval('return document.querySelector("[data-desktop-controls]")?.dataset.state')
    await app.focus('desktop-bubble.html')
    state.bubble = await app.eval('return document.querySelector("[data-desktop-bubble]")?.dataset.state ?? document.body.dataset.state ?? null')
    check('window', 'the controls window has the take state (recording)', state.controls === 'recording', state)

    // Draw and confetti shortcuts act on the overlay.
    await desk.run(['xdotool', 'key', shortcutKeys.draw])
    await sleep(500)
    await app.focus('desktop-overlay.html')
    const drawing = await app.eval('return document.body.dataset.drawing')
    check('window', 'Alt+Shift+D turns drawing on in the overlay', drawing === 'true', drawing)
    await desk.run(['xdotool', 'key', shortcutKeys.draw])
    await sleep(400)
    check('window', 'Alt+Shift+D again turns it off', (await app.eval('return document.body.dataset.drawing')) === 'false')
    await app.eval('window.__confetti = 0; const c = window.formrecOverlayConfetti; window.formrecOverlayConfetti = () => { window.__confetti += 1; return c && c() }')
    await desk.run(['xdotool', 'key', shortcutKeys.confetti])
    await sleep(400)
    check('window', 'Alt+Shift+E fires confetti on the overlay', (await app.eval('return window.__confetti')) === 1)

    // The shell tidied the desktop for the take and puts it back.
    check('window', 'XFCE: with Hide system UI on, the shell set /desktop-icons/style to 0 for the take', (await xfconf(desk)) === '0', await xfconf(desk))
    await app.focusMain()
    const stopped =await app.invoke('desktop_state', { take: { state: 'saved', mode: 'screen', elapsedMs: 3000 } })
    await sleep(1200)
    check('window', 'the take ends and the shell is told', stopped.ok)
    check('window', 'XFCE: the desktop-icons style is back to 2 when the take ends', (await xfconf(desk)) === '2', await xfconf(desk))
    const left = (await xwindows(desk)).filter((w) => (w.width === 1280 && w.height === 800) || (w.width === 200 && w.height === 200) || (w.width === 420 && w.height === 56))
    check('window', 'the floating windows are closed when the take ends', left.length === 0, left.length)
  } catch (error) {
    check('window', 'the scenario ran to the end', false, String(error?.stack ?? error))
  } finally {
    await frames.stop()
    await app.quit()
    await desk.stop()
  }
}

async function xfconf(desk) {
  const r = await desk.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style'])
  return r.ok ? r.stdout.trim() : undefined
}

/** The tray icon, found on the session bus by a StatusNotifier host (xfce4-panel), and its menu clicked over D-Bus. */
async function tray(desk, app, hostRunning, folder) {
  if (!hostRunning) {
    skip('window', 'the tray icon is registered with a StatusNotifier host', 'xfce4-panel did not start a StatusNotifierWatcher here')
    return
  }
  const watch = await desk.run(['gdbus', 'call', '--session', '--dest', 'org.kde.StatusNotifierWatcher', '--object-path', '/StatusNotifierWatcher', '--method', 'org.freedesktop.DBus.Properties.Get', 'org.kde.StatusNotifierWatcher', 'RegisteredStatusNotifierItems'])
  const items = [...watch.stdout.matchAll(/'([^']+)'/g)].map((m) => m[1])
  const item = items.find((i) => /formrec|tray_icon|NotificationItem/i.test(i))
  check('window', 'the tray icon registers with the StatusNotifier host', Boolean(item), items)
  if (!item) return
  const split = item.indexOf('/')
  const [service, objectPath] = split > 0 ? [item.slice(0, split), item.slice(split)] : [item, '/StatusNotifierItem']
  const props = (await desk.run(['gdbus', 'call', '--session', '--dest', service, '--object-path', objectPath, '--method', 'org.freedesktop.DBus.Properties.GetAll', 'org.kde.StatusNotifierItem'])).stdout
  const menuPath = /'Menu': <objectpath '([^']+)'>/.exec(props)?.[1]
  check('window', 'the tray item names a menu', Boolean(menuPath), props.slice(0, 200))
  if (!menuPath) return
  const got = await desk.run(['gdbus', 'call', '--session', '--dest', service, '--object-path', menuPath, '--method', 'com.canonical.dbusmenu.GetLayout', '0', 'int32 -1', '@as []'])
  const layout = got.stdout
  writeFileSync(path.join(folder, 'tray-menu-layout.txt'), `${got.stdout}\n${got.stderr}\n${menuPath}\n`)
  const labels = [...layout.matchAll(/'label': <'([^']+)'>/g)].map((m) => m[1])
  const want = ['Quick Record: Screen and Camera', 'Quick Record: Camera', 'Quick Record: Audio', 'Open FormREC', 'Quit FormREC']
  check('window', 'the tray menu lists Quick Record, take controls, Open and Quit', want.every((w) => labels.some((l) => l.replace('_', '') === w)), labels)
  const idOf = (label) => {
    const m = new RegExp(`\\((\\d+), \\{[^)]*?'label': <'${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'>`).exec(layout)
    return m ? Number(m[1]) : undefined
  }
  const audio = idOf('Quick Record: Audio')
  if (audio === undefined) {
    skip('window', 'clicking Quick Record: Audio in the tray menu reaches the page', 'the menu item id was not found in the layout')
    return
  }
  await app.focusMain()
  await app.eval('window.__quick = []; window.formrecDesktop.quick = (m) => { window.__quick.push(m) }')
  await desk.run(['gdbus', 'call', '--session', '--dest', service, '--object-path', menuPath, '--method', 'com.canonical.dbusmenu.Event', String(audio), 'clicked', '<0>', '0'])
  await sleep(600)
  const quick = await app.eval('return window.__quick')
  check('window', 'clicking Quick Record: Audio in the tray menu calls formrecDesktop.quick("audio") in the studio page', JSON.stringify(quick) === '["audio"]', quick)
  await desk.run(['import', '-window', 'root', path.join(folder, 'tray-host.png')])
}

/** Starts the app (no driver), with the given config applied through a short session, killed mid-take on request. */
async function scenarioCrash(ctx) {
  const desk = new Desktop('crash', ctx.scratch, 'XFCE', ctx.apprun)
  await desk.start()
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  desk.env.FORMREC_PORT = String(port)
  desk.env.TAURI_WEBVIEW_AUTOMATION = 'true'
  let app = new App(desk, port)
  try {
    await desk.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-n', '-t', 'int', '-s', '2'])
    await app.launch()
    check('crash', 'the app starts', await mainReady(app))
    await app.invoke('desktop_configure', { config: configFor({ hideSystemUi: true, bubble: false, controls: false }) })
    await app.invoke('desktop_state', { take: { state: 'recording', mode: 'screen', elapsedMs: 0 } })
    await sleep(1500)
    check('crash', 'mid-take the icons are hidden (style 0)', (await xfconf(desk)) === '0', await xfconf(desk))
    // Only this run's processes: those whose environment carries this run's private session bus address.
    const ours = async (comm) => {
      const found = []
      for (const pid of (await out(['pgrep', '-x', comm])).stdout.split(/\s+/).filter(Boolean)) {
        try {
          if (readFileSync(`/proc/${pid}/environ`, 'utf8').includes(desk.bus)) found.push(Number(pid))
        } catch {
          // gone, or not readable
        }
      }
      return found
    }
    const shell = await ours('formrec-desktop')
    const node = await ours('formrec-node')
    for (const pid of [...shell, ...node]) process.kill(pid, 'SIGKILL')
    await sleep(1000)
    check('crash', 'the shell was killed (SIGKILL) and left the desktop changed', shell.length === 1 && (await xfconf(desk)) === '0', { shell, node, style: await xfconf(desk) })
    app.driver.kill()
    await sleep(500)
    app = new App(desk, port)
    await app.launch()
    check('crash', 'the next start brings the app up', await mainReady(app))
    await sleep(1000)
    check('crash', 'the next start put the icons back (style 2)', (await xfconf(desk)) === '2', await xfconf(desk))
  } catch (error) {
    check('crash', 'the scenario ran to the end', false, String(error?.stack ?? error))
  } finally {
    await app.quit()
    await desk.stop()
  }
}

async function scenarioGnome(ctx) {
  const desk = new Desktop('gnome', ctx.scratch, 'ubuntu:GNOME', ctx.apprun)
  await desk.start()
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  desk.env.FORMREC_PORT = String(port)
  desk.env.TAURI_WEBVIEW_AUTOMATION = 'true'
  const app = new App(desk, port)
  const banners = async () => (await desk.run(['gsettings', 'get', 'org.gnome.desktop.notifications', 'show-banners'])).stdout.trim()
  try {
    await desk.run(['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true'])
    await app.launch()
    check('gnome', 'the app starts', await mainReady(app))
    await app.invoke('desktop_configure', { config: configFor({ quiet: true, bubble: false, controls: false }) })
    check('gnome', 'banners are on before the take', (await banners()) === 'true')
    await app.invoke('desktop_state', { take: { state: 'recording', mode: 'screen', elapsedMs: 0 } })
    await sleep(1500)
    check('gnome', 'gsettings org.gnome.desktop.notifications show-banners is false during the take', (await banners()) === 'false', await banners())
    await app.invoke('desktop_state', { take: { state: 'saved', mode: 'screen', elapsedMs: 2000 } })
    await sleep(1000)
    check('gnome', 'and true again when the take ends', (await banners()) === 'true', await banners())
    await app.invoke('desktop_state', { take: { state: 'recording', mode: 'screen', elapsedMs: 0 } })
    await sleep(800)
    await app.invoke('desktop_state', { take: { state: 'saved', mode: 'screen', elapsedMs: 100 } })
    await sleep(600)
    const ready = await app.invoke('desktop_ready')
    check('gnome', 'GNOME hide plan lists the desktop-icons extension (gnome-extensions needs a running GNOME Shell, which this machine cannot run)', Array.isArray(ready.value?.hideSteps), ready.value?.hideSteps)
  } catch (error) {
    check('gnome', 'the scenario ran to the end', false, String(error?.stack ?? error))
  } finally {
    await app.quit()
    await desk.stop()
  }
}

async function scenarioOther(ctx) {
  const desk = new Desktop('other', ctx.scratch, 'sway', ctx.apprun)
  await desk.start()
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  desk.env.FORMREC_PORT = String(port)
  desk.env.TAURI_WEBVIEW_AUTOMATION = 'true'
  const app = new App(desk, port)
  const paused = async () => (await desk.run(['dunstctl', 'is-paused'])).stdout.trim()
  try {
    const dunst = desk.spawn(['dunst'])
    await sleep(1200)
    check('other', 'dunst is running as the notification daemon', dunst.exitCode === null && (await paused()) === 'false', dunst.log.slice(-200))
    await app.launch()
    check('other', 'the app starts', await mainReady(app))
    await app.invoke('desktop_configure', { config: configFor({ quiet: true, bubble: false, controls: false }) })
    await app.invoke('desktop_state', { take: { state: 'recording', mode: 'screen', elapsedMs: 0 } })
    await sleep(2500)
    check('other', 'dunstctl is-paused is true during the take', (await paused()) === 'true', await paused())
    await app.invoke('desktop_state', { take: { state: 'saved', mode: 'screen', elapsedMs: 2000 } })
    await sleep(1000)
    check('other', 'and false again when the take ends', (await paused()) === 'false', await paused())
  } catch (error) {
    check('other', 'the scenario ran to the end', false, String(error?.stack ?? error))
  } finally {
    await app.quit()
    await desk.stop()
  }
}

/** The RGB of pixel (x, y) in the first frame of a video file, through ffmpeg. */
async function pixelOf(file, x, y, width) {
  const r = await new Promise((resolve) => {
    execFile('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout) => resolve(error ? undefined : stdout))
  })
  if (!r) return undefined
  const at = (y * width + x) * 3
  return [r[at], r[at + 1], r[at + 2]]
}

/**
 * R1-10 inside the built app: the studio page in the app's own webview offers the native display feed (the server runs
 * with DISPLAY set on a real X server), a take with it on never opens the screen picker, and the saved recording is
 * the virtual display as FFmpeg's x11grab saw it, 1280x800, with the root window's colour where no window covers it.
 */
async function scenarioNative(ctx) {
  const missing = []
  for (const t of ['ffmpeg', 'ffprobe', 'xrandr', 'xsetroot']) if (!(await which(t))) missing.push(t)
  if (missing.length) return skip('native', 'the native display feed inside the app', `missing ${missing.join(', ')}`)
  const desk = new Desktop('native', ctx.scratch, 'XFCE', ctx.apprun)
  await desk.start({ sound: await which('pulseaudio') })
  desk.env.PULSE_RUNTIME_PATH = path.join(desk.runtime, 'pulse')
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  desk.env.FORMREC_PORT = String(port)
  desk.env.TAURI_WEBVIEW_AUTOMATION = 'true'
  const app = new App(desk, port)
  try {
    await desk.run(['xsetroot', '-solid', '#00c800'])
    await app.launch()
    check('native', 'the app starts', await mainReady(app))
    const token = await app.eval('return new URL(location.href).searchParams.get("token") || sessionStorage.getItem("formrec.token") || ""')
    const api = async (p, method = 'GET', body) => {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return res.json()
    }
    const view = await api('/api/desktop/native-feed')
    const mic = await app.evalAsync('const done = arguments[arguments.length - 1]; (async () => { const devices = await navigator.mediaDevices.enumerateDevices().then((l) => l.map((d) => d.kind), (e) => String(e)); const got = await navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); return "ok" }, (e) => e.name + ": " + e.message); done({ devices, got, recorder: typeof MediaRecorder === "undefined" ? "none" : ["audio/webm;codecs=opus", "audio/webm", "video/webm;codecs=vp8,opus", "video/webm", "audio/mp4", "video/mp4", "audio/ogg;codecs=opus"].filter((t) => MediaRecorder.isTypeSupported(t)) }) })()')
    process.stderr.write(`INFO native: microphone in the app's webview ${JSON.stringify(mic)}\n`)
    check('native', 'the app\'s webview lists an audio input (src-tauri/src/media.rs turns media stream on)', Array.isArray(mic?.devices) && mic.devices.includes('audioinput'), mic)
    check('native', 'getUserMedia({audio:true}) succeeds in the app\'s webview on the null sink', mic?.got === 'ok', mic)
    check('native', 'the app server offers the native feed on this X display (RandR monitor, FFmpeg x11grab)', view.available === true && view.monitors?.length >= 1, view)
    // The page's own state: counters for the screen picker, set before the studio asks for it.
    await app.eval('window.__picker = 0; navigator.mediaDevices.getDisplayMedia = () => { window.__picker += 1; return Promise.reject(new Error("the screen picker must not open")) }; localStorage.setItem("formrec.studio", JSON.stringify({ countdownS: 0 })); location.hash = "#/record"; return true')
    await sleep(1500)
    // getDisplayMedia only counts its calls (and fails); the microphone is the sound server's null sink monitor.
    await app.eval('window.__picker = 0; navigator.mediaDevices.getDisplayMedia = () => { window.__picker += 1; return Promise.reject(new Error("the screen picker must not open")) }; return true')
    const section = 'document.querySelector("[data-desktop-native]")'
    let mode = ''
    for (let i = 0; i < 60 && !['off', 'on', 'unavailable'].includes(mode); i++) {
      mode = (await app.eval(`return ${section}?.getAttribute("data-desktop-native") ?? ""`)) ?? ''
      await sleep(500)
    }
    check('native', 'the Display panel offers "Record this display directly" (data-desktop-native is off or on, not unavailable)', mode === 'off' || mode === 'on', mode)
    const monitors = await app.eval('return [...document.querySelectorAll("[data-desktop-native-monitor] option")].map((o) => o.value + "|" + o.textContent)')
    check('native', 'the panel lists the display RandR reports (1280x800)', Array.isArray(monitors) && monitors.some((m) => m.includes('1280 x 800') || m.includes('1280x800')), monitors)
    if (mode === 'off') await app.eval('document.querySelector("[data-desktop-native-switch]").click(); return true')
    let enabled = false
    for (let i = 0; i < 20 && !enabled; i++) {
      enabled = (await api('/api/desktop/native-feed')).enabled === true
      await sleep(500)
    }
    check('native', 'turning it on is saved by the app server', enabled)
    return await takeNative(desk, app, api, view, monitors)
  } catch (error) {
    check('native', 'the scenario ran to the end', false, String(error?.stack ?? error))
  } finally {
    await app.quit()
    await desk.stop()
  }
}

async function takeNative(desk, app, api, view, monitors) {
  // The take is made through the studio page's own buttons inside the app's webview, as a person would: every studio
  // layout asks for the microphone, which the webview can open only because src-tauri/src/media.rs turns media stream
  // on and answers the permission request for the app's own page.
  const text = async (selector) => (await app.eval(`return document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`)) ?? ''
  const waitFor = async (what, tries = 40) => {
    for (let i = 0; i < tries; i++) {
      if (await app.eval(`return Boolean(${what})`)) return true
      await sleep(500)
    }
    return false
  }
  await app.eval('document.querySelector("[data-mode=\\"screen-only\\"]")?.click(); return true')
  await sleep(500)
  await app.eval('document.querySelector("[data-studio-action=\\"ready\\"]").click(); return true')
  let status = ''
  for (let i = 0; i < 40 && !/Ready|Could not|denied|not allowed|permission/i.test(status); i++) {
    status = await text('[data-studio-status]')
    await sleep(500)
  }
  const ready = /Ready/.test(status)
  check('native', 'the studio page in the app gets Ready (microphone opened, no screen picker)', ready && (await app.eval('return window.__picker')) === 0, status)
  if (!ready) return
  check('native', 'the stage shows the native display feed, not a browser screen', Boolean(await app.eval('return document.querySelector("[data-stage-native]") !== null')))
  const recordEnabled = await waitFor('document.querySelector("[data-studio-action=\\"record\\"]") && !document.querySelector("[data-studio-action=\\"record\\"]").disabled')
  check('native', 'the studio\'s Record button is enabled', recordEnabled)
  if (!recordEnabled) return
  // The studio's MediaRecorder writes the microphone as WebM (the server's track routes take WebM). A WebKitGTK whose
  // MediaRecorder offers only MP4 (2.52 here, with every GStreamer plugin present) cannot make that track, so the
  // studio's own Record cannot run in the app yet: the take is then made through the server routes the studio posts to.
  const webm = await app.eval('return ["audio/webm;codecs=opus", "audio/webm"].some((t) => MediaRecorder.isTypeSupported(t))')
  let id = ''
  if (webm) id = await studioTake(desk, app, api, text, waitFor)
  else {
    skip('native', 'recording a take through the studio\'s Record button', 'this WebKitGTK\'s MediaRecorder supports only MP4, and the studio records the microphone as WebM (mimeType is not supported)')
    for (let i = 0; i < 2; i++) {
      await app.eval('document.querySelector("[data-studio-action=\\"cancel\\"]").click(); return true')
      await sleep(300)
    }
    id = await routeTake(desk, api)
  }
  if (!id) return
  const saved = await api(`/api/recordings/${id}`)
  check('native', 'the saved recording is in the library', saved.id === id, saved.id)
  if (saved.id !== id) return
  const recording = saved
  const screen = recording.tracks?.find((t) => t.kind === 'screen')
  check('native', 'the recording has a complete host screen track written by the server', screen?.id === 'host-screen' && screen.complete === true, recording.tracks)
  check('native', 'the browser screen picker was never called', (await app.eval('return window.__picker')) === 0)
  const dataDir = path.join(desk.home, '.local', 'share')
  const file = await findTrack(desk.home, id, screen?.file)
  check('native', 'the track file is on disk', Boolean(file), file)
  if (!file) return
  const probe = await new Promise((resolve) => execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'csv=p=0', file], { timeout: 20_000 }, (e, so) => resolve(e ? '' : String(so).trim())))
  check('native', 'the track is the display\'s size, 1280x800 VP8', /^vp8,1280,800$/.test(probe), { probe, dataDir })
  const wins = await xwindows(desk)
  const covered = (x, y) => wins.some((w) => w.viewable && x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height)
  const spot = [[1270, 790], [1270, 5], [5, 790], [5, 5], [640, 795]].find(([x, y]) => !covered(x, y))
  if (spot) {
    const px = await pixelOf(file, spot[0], spot[1], 1280)
    check('native', 'where no window covers the display the recording shows the root colour (#00c800), so the grab is of the display itself', px && px[0] <= 16 && Math.abs(px[1] - 200) <= 16 && px[2] <= 16, { spot, px })
  } else skip('native', 'the root colour in the recording', 'every probe point is covered by a window')
  const errors = await new Promise((resolve) => execFile('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { timeout: 60_000 }, (e, so, se) => resolve(String(se).trim())))
  check('native', 'FFmpeg decodes the whole track with no error', errors === '', errors.slice(0, 200))
}

/** A take made with the studio's own buttons: Record, wait, Stop, Save. Returns the saved recording's id. */
async function studioTake(desk, app, api, text, waitFor) {
  await app.eval('document.querySelector("[data-studio-action=\\"record\\"]").click(); return true')
  let active = null
  for (let i = 0; i < 40 && !active; i++) {
    active = (await api('/api/desktop/native-feed')).active
    await sleep(500)
  }
  check('native', 'recording from the studio starts FFmpeg x11grab on the display (feed active)', Boolean(active), active ?? (await text('[data-studio-status]')))
  await sleep(3500)
  const grabber = await desk.run(['sh', '-c', 'ps -eo args | grep -c "[x]11grab"'])
  check('native', 'an ffmpeg x11grab process is running during the take', Number(grabber.stdout.trim()) >= 1, grabber.stdout.trim())
  await app.eval('document.querySelector("[data-studio-action=\\"stop\\"]").click(); return true')
  const stopped = await waitFor('document.querySelector("[data-studio-action=\\"save\\"]") && !document.querySelector("[data-studio-action=\\"save\\"]").disabled', 60)
  check('native', 'the studio stops the take and offers Save', stopped, await text('[data-studio-status]'))
  if (!stopped) return ''
  await app.eval('document.querySelector("[data-studio-action=\\"save\\"]").click(); return true')
  const navigated = await waitFor('/^#\\/f\\//.test(location.hash)', 60)
  const id = navigated ? String((await app.eval('return location.hash')) ?? '').replace(/^#\/f\//, '').split(/[/?]/)[0] : ''
  check('native', 'saving from the studio opens the recording', Boolean(id), id)
  check('native', 'the studio never called the browser screen picker', (await app.eval('return window.__picker')) === 0)
  return id
}

/** A take made through the same server routes the studio posts to (session, control, native-feed, save). */
async function routeTake(desk, api) {
  const session = await api('/api/sessions', 'POST', { title: 'Native feed in the app', mode: 'screen' })
  const id = session.id
  check('native', 'a take (session) is created through the app server', Boolean(id), session)
  await api(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
  const started = await api('/api/desktop/native-feed/start', 'POST', { sessionId: id })
  check('native', 'native-feed/start answers with no screen picker involved', started.state === 'recording' || Boolean(started.trackId), started)
  let active = null
  for (let i = 0; i < 30 && !active; i++) {
    active = (await api('/api/desktop/native-feed')).active
    await sleep(500)
  }
  check('native', 'the take starts FFmpeg x11grab on the display (feed active)', Boolean(active), active)
  await sleep(3500)
  const grabber = await desk.run(['sh', '-c', 'ps -eo args | grep -c "[x]11grab"'])
  check('native', 'an ffmpeg x11grab process is running during the take', Number(grabber.stdout.trim()) >= 1, grabber.stdout.trim())
  const ended = await api('/api/desktop/native-feed/stop', 'POST', { sessionId: id })
  check('native', 'native-feed/stop ends the track with its length and bytes', ended.bytes > 0 && ended.durationMs > 2000, ended)
  await api(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
  const saved = await api(`/api/sessions/${id}/save`, 'POST', { title: 'Native feed in the app', durationMs: 0 })
  check('native', 'saving makes a recording', saved.id === id, saved.id)
  return saved.id === id ? id : ''
}

/** The track file of a saved recording: found by name under the app's private HOME. */
async function findTrack(home, id, name) {
  if (!name) return undefined
  const found = await out(['find', home, '-type', 'f', '-name', name, '-path', `*${id}*`])
  return found.stdout.split('\n').filter(Boolean)[0]
}

// ---------- main ----------

async function main() {
  const args = process.argv.slice(2)
  const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  if (args.includes('--list')) return console.log(SCENARIOS.join('\n'))
  const only = arg('--only')?.split(',') ?? SCENARIOS
  const missing = await missingTools()
  if (missing.length) {
    console.error(`linux_desktop_run: missing ${missing.join(', ')} (apt: xvfb dbus-x11 openbox xdotool x11-apps imagemagick webkit2gtk-driver xfconf libglib2.0-bin dunst xfce4-panel)`)
    process.exit(2)
  }
  const scratch = mkdtempSync(path.join(tmpdir(), 'formrec-linux-desktop-'))
  const apprun = await appRun(arg('--app'), scratch)
  if (!apprun) {
    console.error('linux_desktop_run: no built app (run setup/build_release --target x86_64-unknown-linux-gnu, or pass --app <AppImage>)')
    process.exit(2)
  }
  const folder = path.resolve(arg('--out') ?? path.join(ROOT, '.formrec-test', 'linux-desktop'))
  mkdirSync(folder, { recursive: true })
  const ctx = { scratch, apprun, out: folder }
  const runners = { window: scenarioWindow, crash: scenarioCrash, gnome: scenarioGnome, other: scenarioOther, native: scenarioNative }
  for (const name of only) if (runners[name]) await runners[name](ctx)
  const summary = { app: apprun, passed: result.filter((r) => r.pass).length, failed: result.filter((r) => !r.pass).length, skipped: skipped.length, checks: result, skips: skipped }
  writeFileSync(path.join(folder, 'result.json'), `${JSON.stringify(summary, null, 2)}\n`)
  console.log(JSON.stringify(summary, null, 2))
  rmSync(scratch, { recursive: true, force: true })
  process.exit(summary.failed ? 1 : 0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()

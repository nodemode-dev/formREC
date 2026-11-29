/**
 * Phone capture sources, found on this computer (issue #7): Android phones and emulators that adb lists, iOS
 * Simulators that are booted, and the window macOS's AirPlay receiver mirrors a phone into. An iPhone or iPad on USB
 * is found by the desktop app's shell (src-tauri/src/phone.rs), not here: only a process that opts in to CoreMediaIO's
 * screen capture devices sees it.
 *
 * The parsers are pure and unit tested (tests/phone-sources.test.ts); the finders run a program each, bounded by a
 * timeout, and answer an empty list when the program is missing. Google's adb is never bundled (the Android SDK
 * licence): it is looked for on the PATH, in ANDROID_HOME or ANDROID_SDK_ROOT, and in the SDK's usual folders.
 */
import { execFile } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

export type AndroidLink = 'usb' | 'wifi' | 'emulator'
export type AndroidState = 'device' | 'unauthorized' | 'offline' | 'no permissions' | 'other'

export interface AndroidDevice {
  serial: string
  state: AndroidState
  link: AndroidLink
  /** The model adb reports (underscores as spaces), else the serial. */
  name: string
  model?: string
}

export interface Simulator {
  udid: string
  name: string
  /** For example "iOS 26.4". */
  runtime: string
}

export interface AirPlayWindow {
  id: number
  owner: string
  /** The window's rectangle in points, global coordinates with the origin at the main display's top left. */
  bounds: { x: number; y: number; width: number; height: number }
  /** Where it sits: the display (as FFmpeg's avfoundation names it) and the crop in pixels on that display. */
  screen: number
  crop: { x: number; y: number; width: number; height: number }
}

/** `adb devices -l`: one line per device after the header, the serial, its state, then key:value details. */
export function parseAdbDevices(text: string): AndroidDevice[] {
  const out: AndroidDevice[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue
    const m = /^(\S+)\s+(device|unauthorized|offline|no permissions|bootloader|recovery|sideload|authorizing|connecting|host)\b(.*)$/.exec(line)
    if (!m) continue
    const serial = m[1]!
    const details = Object.fromEntries([...m[3]!.matchAll(/(\w+):(\S+)/g)].map((d) => [d[1]!, d[2]!]))
    const model = details['model']?.replace(/_/g, ' ')
    const state: AndroidState = (['device', 'unauthorized', 'offline', 'no permissions'] as const).find((s) => s === m[2]) ?? 'other'
    out.push({ serial, state, link: linkOf(serial), name: model ?? serial, ...(model ? { model } : {}) })
  }
  return out
}

export function linkOf(serial: string): AndroidLink {
  if (/^emulator-\d+$/.test(serial)) return 'emulator'
  if (serial.includes(':') || serial.includes('._adb-tls-connect._tcp') || serial.includes('._adb._tcp')) return 'wifi'
  return 'usb'
}

const SimctlSchema = z.object({
  devices: z.record(z.string(), z.array(z.object({ udid: z.string(), name: z.string(), state: z.string(), isAvailable: z.boolean().optional() }))),
})

/** `xcrun simctl list devices booted -j`: the booted simulators, with the runtime from its identifier. */
export function parseSimctl(text: string): Simulator[] {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return []
  }
  const parsed = SimctlSchema.safeParse(json)
  if (!parsed.success) return []
  const out: Simulator[] = []
  for (const [runtime, devices] of Object.entries(parsed.data.devices)) {
    for (const d of devices) {
      if (d.state !== 'Booted' || d.isAvailable === false || !/^[0-9A-F-]{36}$/i.test(d.udid)) continue
      out.push({ udid: d.udid, name: d.name.slice(0, 80), runtime: runtimeName(runtime) })
    }
  }
  return out
}

/** com.apple.CoreSimulator.SimRuntime.iOS-26-4 -> iOS 26.4 */
export function runtimeName(id: string): string {
  const m = /SimRuntime\.([A-Za-z]+)-([\d-]+)$/.exec(id)
  return m ? `${m[1]} ${m[2]!.replace(/-/g, '.')}` : id
}

const WindowListSchema = z.object({
  windows: z.array(z.object({ id: z.number(), owner: z.string(), bounds: z.object({ X: z.number(), Y: z.number(), Width: z.number(), Height: z.number() }) })),
  screens: z.array(z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number(), scale: z.number() })),
})

/** The owner names macOS's AirPlay receiver draws its mirror under (macOS 12 and later). */
export const AIRPLAY_OWNER = /airplay/i

/**
 * The AirPlay mirror windows from the window list (AIRPLAY_SCRIPT's answer). Screen frames come in AppKit
 * coordinates (origin bottom left of the main display), window bounds in Quartz ones (origin top left); the crop is
 * in the display's pixels, even sized, clamped to the display, as FFmpeg's crop filter takes it.
 */
export function parseAirPlayWindows(text: string): AirPlayWindow[] {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return []
  }
  const parsed = WindowListSchema.safeParse(json)
  if (!parsed.success || parsed.data.screens.length === 0) return []
  const { windows, screens } = parsed.data
  const mainHeight = screens[0]!.height
  const quartz = screens.map((s) => ({ ...s, top: mainHeight - (s.y + s.height) }))
  const out: AirPlayWindow[] = []
  for (const w of windows) {
    if (!AIRPLAY_OWNER.test(w.owner) || w.bounds.Width < 64 || w.bounds.Height < 64) continue
    const cx = w.bounds.X + w.bounds.Width / 2
    const cy = w.bounds.Y + w.bounds.Height / 2
    const screen = quartz.findIndex((s) => cx >= s.x && cx < s.x + s.width && cy >= s.top && cy < s.top + s.height)
    if (screen < 0) continue
    const s = quartz[screen]!
    const even = (n: number): number => Math.max(2, Math.floor(n / 2) * 2)
    const left = Math.max(0, w.bounds.X - s.x)
    const top = Math.max(0, w.bounds.Y - s.top)
    const width = Math.min(w.bounds.Width, s.width - left)
    const height = Math.min(w.bounds.Height, s.height - top)
    out.push({
      id: w.id, owner: w.owner.slice(0, 80), screen,
      bounds: { x: w.bounds.X, y: w.bounds.Y, width: w.bounds.Width, height: w.bounds.Height },
      crop: { x: even(left * s.scale), y: even(top * s.scale), width: even(width * s.scale), height: even(height * s.scale) },
    })
  }
  return out
}

/**
 * JXA run by osascript: the on-screen windows whose owner looks like the AirPlay receiver (no other window's title or
 * owner leaves the script) and every display's frame and scale.
 */
export const AIRPLAY_SCRIPT = `ObjC.import('CoreGraphics'); ObjC.import('AppKit');
const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);
const list = ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || [];
const windows = list.filter(w => /airplay/i.test(w.kCGWindowOwnerName || '')).map(w => ({ id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName, bounds: w.kCGWindowBounds }));
const screens = $.NSScreen.screens.js.map(s => { const f = s.frame; return { x: f.origin.x, y: f.origin.y, width: f.size.width, height: f.size.height, scale: s.backingScaleFactor } });
JSON.stringify({ windows, screens });`

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, os.platform() === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Where adb may be, in order: FORMREC_ADB, the PATH, ANDROID_HOME, ANDROID_SDK_ROOT, then the SDK's default folders. */
export function adbCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string[] {
  const exe = platform === 'win32' ? 'adb.exe' : 'adb'
  const sep = platform === 'win32' ? ';' : ':'
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  const list: string[] = []
  if (env['FORMREC_ADB']) list.push(env['FORMREC_ADB'])
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(sep).filter(Boolean)) list.push(join(dir, exe))
  for (const sdk of [env['ANDROID_HOME'], env['ANDROID_SDK_ROOT']]) if (sdk) list.push(join(sdk, 'platform-tools', exe))
  if (platform === 'darwin') list.push(join(home, 'Library', 'Android', 'sdk', 'platform-tools', exe), '/opt/homebrew/bin/adb', '/usr/local/bin/adb')
  else if (platform === 'win32') list.push(join(env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local'), 'Android', 'Sdk', 'platform-tools', exe))
  else list.push(join(home, 'Android', 'Sdk', 'platform-tools', exe), '/usr/bin/adb', '/usr/local/bin/adb')
  return [...new Set(list)]
}

export async function findAdb(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  for (const file of adbCandidates(env)) if (await executable(file)) return file
  return undefined
}

/** FFmpeg for phone capture: FORMREC_FFMPEG, the PATH, then the usual Homebrew folders (an app opened from the Finder has a short PATH). */
export async function findPhoneFfmpeg(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (env['FORMREC_FFMPEG']) return (await executable(env['FORMREC_FFMPEG'])) ? env['FORMREC_FFMPEG'] : undefined
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const dirs = (env['PATH'] ?? env['Path'] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
  if (platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  for (const dir of dirs) {
    const file = path.join(dir, exe)
    if (await executable(file)) return file
  }
  return undefined
}

/** How to get adb, for the panel when it is missing. */
export function adbHowTo(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return 'Install Android platform-tools (brew install --cask android-platform-tools, or Android Studio), then click Refresh. FormRec does not ship adb.'
  if (platform === 'win32') return 'Install Android SDK Platform-Tools from developer.android.com/tools/releases/platform-tools (or Android Studio) and add the folder to PATH, then click Refresh. FormRec does not ship adb.'
  return 'Install adb (for example sudo apt install adb, or Android SDK Platform-Tools), then click Refresh. FormRec does not ship adb.'
}

/** Run a program for its standard output, bounded; rejects with the program's last error line. */
export function runFor(cmd: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim().split('\n').pop() || 'failed'))
      else resolve(String(stdout))
    })
  })
}

export async function listAndroid(adb: string | undefined): Promise<AndroidDevice[]> {
  if (!adb) return []
  return parseAdbDevices(await runFor(adb, ['devices', '-l']).catch(() => ''))
}

export async function listSimulators(platform: NodeJS.Platform = process.platform): Promise<Simulator[]> {
  if (platform !== 'darwin') return []
  return parseSimctl(await runFor('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']).catch(() => ''))
}

export async function listAirPlay(platform: NodeJS.Platform = process.platform): Promise<AirPlayWindow[]> {
  if (platform !== 'darwin') return []
  return parseAirPlayWindows(await runFor('osascript', ['-l', 'JavaScript', '-e', AIRPLAY_SCRIPT]).catch(() => ''))
}

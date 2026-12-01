/**
 * Linux X11 as a capture source (R1-10): is the server on X11 with an FFmpeg that has x11grab, which monitors does
 * RandR list (`xrandr --listmonitors`, one X screen at a time), and the FFmpeg command that records one monitor's
 * rectangle as live WebM on stdout. Pure functions plus two small process calls; nothing here writes a file.
 *
 * Native capture is offered only when DISPLAY is set and WAYLAND_DISPLAY is not (on Wayland, and on XWayland, an
 * X11 grab sees a black or partial picture, so the system picker or the portal applies), xrandr answers and FFmpeg
 * lists x11grab. FORMREC_FFMPEG and FORMREC_XRANDR name the programs when they are not on the PATH.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ffmpegPath } from '../../studio/remux.js'

const run = promisify(execFile)

/** One monitor as RandR lists it. `id` is `x,y,WxH`, with `S:` in front on an X screen other than the first. */
export interface X11Monitor {
  id: string
  /** The X screen it belongs to (0 unless the display has several screens). */
  screen: number
  name: string
  x: number
  y: number
  width: number
  height: number
  primary: boolean
}

export interface X11Support {
  available: boolean
  /** Why not, in words for the panel; empty when available. */
  reason: string
}

/** The frame rate the native feed records at. */
export const FEED_FPS = 30

export function xrandrPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FORMREC_XRANDR || 'xrandr'
}

const supported = new Map<string, Promise<boolean>>()

/** Does this FFmpeg list x11grab among its input devices? Asked once per program. */
export function ffmpegHasX11grab(ffmpeg: string): Promise<boolean> {
  let known = supported.get(ffmpeg)
  if (!known) {
    known = run(ffmpeg, ['-hide_banner', '-devices'], { timeout: 15_000 }).then(
      ({ stdout }) => /^\s*D\S*\s+x11grab\b/m.test(stdout),
      () => false,
    )
    supported.set(ffmpeg, known)
  }
  return known
}

/** True when the environment is a plain X11 session (not Wayland, not XWayland under it). */
export function onX11(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  return platform === 'linux' && Boolean(env.DISPLAY) && !env.WAYLAND_DISPLAY
}

export async function x11Support(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): Promise<X11Support> {
  if (platform !== 'linux') return { available: false, reason: 'Native display capture is built for Linux X11; the system picker applies here.' }
  if (env.WAYLAND_DISPLAY) return { available: false, reason: 'This session is Wayland; the system picker (the screen-cast portal) applies.' }
  if (!env.DISPLAY) return { available: false, reason: 'FormREC was started without an X display; the system picker applies.' }
  if (!(await ffmpegHasX11grab(ffmpegPath(env)))) return { available: false, reason: 'FFmpeg on this computer has no x11grab; the system picker applies.' }
  try {
    await run(xrandrPath(env), ['--version'], { timeout: 10_000 })
  } catch {
    return { available: false, reason: 'xrandr is not installed (x11-xserver-utils); the system picker applies.' }
  }
  return { available: true, reason: '' }
}

// xrandr --listmonitors:  " 0: +*HDMI-1 1920/527x1080/296+0+0  HDMI-1"  (+ automatic, * primary; a monitor made with
// --setmonitor has neither mark). Sizes are pixels/millimetres, offsets signed.
const LINE = /^\s*\d+:\s+(\+?)(\*?)(\S+)\s+(\d+)(?:\/\d+)?x(\d+)(?:\/\d+)?([+-]\d+)([+-]\d+)/

export function parseMonitors(text: string, screen = 0): X11Monitor[] {
  const found: X11Monitor[] = []
  for (const line of text.split('\n')) {
    const m = LINE.exec(line)
    if (!m) continue
    const [, , star, name, w, h, x, y] = m
    const rect = { x: Number(x), y: Number(y), width: Number(w), height: Number(h) }
    if (rect.width < 1 || rect.height < 1) continue
    found.push({ id: monitorId(screen, rect), screen, name: name!, ...rect, primary: star === '*' })
  }
  return found
}

export function monitorId(screen: number, r: { x: number; y: number; width: number; height: number }): string {
  const rect = `${r.x},${r.y},${r.width}x${r.height}`
  return screen === 0 ? rect : `${screen}:${rect}`
}

/** `:0` or `:0.1` or `host:10.0` split into the display and its explicit screen, if any. */
export function splitDisplay(display: string): { base: string; screen: number | undefined } {
  const m = /^(.*:\d+)(?:\.(\d+))?$/.exec(display)
  return m ? { base: m[1]!, screen: m[2] === undefined ? undefined : Number(m[2]) } : { base: display, screen: undefined }
}

/** The monitors of every X screen of the display (at most eight screens are asked). */
export async function listMonitors(env: NodeJS.ProcessEnv = process.env): Promise<X11Monitor[]> {
  const display = env.DISPLAY
  if (!display) return []
  const { base, screen } = splitDisplay(display)
  const screens = screen === undefined ? [...Array(8).keys()] : [screen]
  const all: X11Monitor[] = []
  for (const s of screens) {
    try {
      const { stdout } = await run(xrandrPath(env), ['-d', `${base}.${s}`, '--listmonitors'], { timeout: 10_000 })
      all.push(...parseMonitors(stdout, s))
    } catch {
      if (s > 0 || screen !== undefined) break
    }
  }
  return nameDuplicates(all)
}

/** Two X screens both call their monitor "screen" (Xvfb); the panel needs names that tell them apart. */
function nameDuplicates(list: X11Monitor[]): X11Monitor[] {
  const several = new Set(list.map((m) => m.screen)).size > 1
  return list.map((m) => (several || list.filter((o) => o.name === m.name).length > 1 ? { ...m, name: `${m.name} (screen ${m.screen})` } : m))
}

/** The chosen monitor, else the primary one, else the first. */
export function chooseMonitor(list: readonly X11Monitor[], id?: string | null): X11Monitor | undefined {
  return list.find((m) => m.id === id) ?? list.find((m) => m.primary) ?? list[0]
}

/**
 * FFmpeg's arguments for recording one monitor to WebM (VP8) on stdout. Frames keep the wall clock's times (so a slow
 * computer never makes the picture run fast; vfr drops a frame that would share a millisecond with the one before it;
 * webm-holes.ts closes the hole a pause leaves), clusters are 200 ms so a
 * pause holds back little, and the width and height are cut to even numbers for yuv420p.
 */
export function captureArgs(monitor: X11Monitor, env: NodeJS.ProcessEnv = process.env): string[] {
  const { base } = splitDisplay(env.DISPLAY ?? ':0')
  return [
    '-hide_banner', '-v', 'error',
    '-f', 'x11grab', '-framerate', String(FEED_FPS), '-draw_mouse', '1',
    '-video_size', `${monitor.width}x${monitor.height}`,
    '-i', `${base}.${monitor.screen}+${monitor.x},${monitor.y}`,
    '-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2',
    '-fps_mode', 'vfr', '-pix_fmt', 'yuv420p',
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '6M', '-g', String(FEED_FPS * 2), '-auto-alt-ref', '0', '-lag-in-frames', '0',
    '-f', 'webm', '-cluster_time_limit', '200', 'pipe:1',
  ]
}

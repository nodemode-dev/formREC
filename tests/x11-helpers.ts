/**
 * Helpers for tests that run against a real X server: Xvfb on a display it picks itself (-displayfd, so it never
 * clashes with another run), a tiny C program that paints solid-colour windows (tests/fixtures/x11-paint.c, built with
 * cc), and reading a recorded track back with ffprobe and FFmpeg.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { tempDir } from './helpers.js'

const run = promisify(execFile)
const exists = (cmd: string): Promise<boolean> => run('sh', ['-c', `command -v ${cmd}`]).then(() => true, () => false)

/** Why a test needing Xvfb, xrandr, a C compiler and FFmpeg's x11grab cannot run here; empty when it can. */
export async function x11Missing(): Promise<string> {
  if (process.platform !== 'linux') return 'Linux only'
  const missing: string[] = []
  for (const tool of ['Xvfb', 'xrandr', 'ffprobe']) if (!(await exists(tool))) missing.push(tool)
  if (!(await exists('cc'))) missing.push('cc (a C compiler)')
  const ffmpeg = process.env['FORMREC_FFMPEG'] || 'ffmpeg'
  const devices = await run(ffmpeg, ['-hide_banner', '-devices']).then((r) => r.stdout, () => '')
  if (!/x11grab/.test(devices)) missing.push('FFmpeg with x11grab')
  return missing.length ? `missing ${missing.join(', ')}` : ''
}

export interface Xvfb {
  /** `:N` */
  display: string
  stop(): void
}

/** Starts Xvfb with one `-screen` per entry of `screens` ("1600x900x24"). */
export async function startXvfb(screens: string[]): Promise<Xvfb> {
  const args = ['-displayfd', '3', '-nolisten', 'tcp', ...screens.flatMap((s, i) => ['-screen', String(i), s])]
  const proc = spawn('Xvfb', args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
  const number = await new Promise<string>((resolve, reject) => {
    let text = ''
    proc.stdio[3]!.on('data', (d: Buffer) => {
      text += d.toString()
      if (text.includes('\n')) resolve(text.trim())
    })
    proc.once('error', reject)
    proc.once('close', () => reject(new Error('Xvfb stopped before it was ready')))
  })
  return { display: `:${number}`, stop: () => void proc.kill('SIGKILL') }
}

let painter: Promise<string> | undefined

/** The painter, compiled once per test file. */
function painterPath(): Promise<string> {
  painter ??= (async () => {
    const out = path.join(await tempDir('formrec-x11-paint-'), 'x11-paint')
    await run('cc', ['-o', out, path.resolve(import.meta.dirname, 'fixtures', 'x11-paint.c'), '-lX11'])
    return out
  })()
  return painter
}

export interface Rect { x: number; y: number; width: number; height: number; color: string }

/** Paints solid windows on `display` (":N" or ":N.S"); returns a function that removes them. */
export async function paint(display: string, rects: Rect[]): Promise<() => void> {
  const proc: ChildProcess = spawn(await painterPath(), rects.flatMap((r) => [r.x, r.y, r.width, r.height, r.color].map(String)), { env: { ...process.env, DISPLAY: display }, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise<void>((resolve, reject) => {
    proc.stdout!.once('data', () => resolve())
    proc.once('close', () => reject(new Error('the painter stopped')))
  })
  return () => void proc.kill('SIGKILL')
}

/** Width and height of a recorded file's picture. */
export async function pictureSize(file: string): Promise<{ width: number; height: number }> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file])
  const [width, height] = stdout.trim().split(',').map(Number)
  return { width: width!, height: height! }
}

/** The RGB of pixel (x, y) in the frame at `atS` seconds. */
export async function pixelAt(file: string, atS: number, x: number, y: number): Promise<[number, number, number]> {
  const { width } = await pictureSize(file)
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-ss', String(atS), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  const at = (y * width + x) * 3
  return [stdout[at]!, stdout[at + 1]!, stdout[at + 2]!]
}

/** The file's duration in seconds (its container's, which the seek index gives). */
export async function durationS(file: string): Promise<number> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])
  return Number(stdout.trim())
}

/** The longest time in seconds between two frames of the file's picture (a pause left in the track would show here). */
export async function longestGapS(file: string): Promise<number> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
  const t = stdout.trim().split('\n').map(Number).sort((a, b) => a - b)
  return Math.max(0, ...t.slice(1).map((v, i) => v - t[i]!))
}

/** What FFmpeg says while decoding the whole file: empty when it decodes without an error. */
export async function decodeErrors(file: string): Promise<string> {
  try {
    const { stderr } = await run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { timeout: 120_000 })
    return stderr.trim()
  } catch (error) {
    return `ffmpeg failed: ${(error as Error).message}`
  }
}

/** Fails with the colour found when pixel (x, y) of the frame at `atS` seconds is not `hex` (within the codec's tolerance). */
export async function expectPixel(file: string, atS: number, x: number, y: number, hex: string): Promise<void> {
  const found = await pixelAt(file, atS, x, y)
  if (!near(found, hexRgb(hex))) throw new Error(`pixel ${x},${y} at ${atS}s is rgb(${found.join(', ')}), expected #${hex}`)
}

export function near(a: readonly number[], b: readonly number[], tolerance = 16): boolean {
  return a.every((v, i) => Math.abs(v - b[i]!) <= tolerance)
}

export const hexRgb = (hex: string): [number, number, number] => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]

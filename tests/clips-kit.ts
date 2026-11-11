/**
 * Shared pieces of the clips tests: a real studio take (a blue screen track, a green camera track and a microphone
 * track of FFmpeg's flite speech, 14 sentences with pauses between them) with a transcript whose word times follow the
 * speech, a real FormRec app on port 0 in a temp folder, and small helpers to read a frame and to hash a folder.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { finish, writeTranscript } from '../src/features/transcripts/store.js'
import { tempDir } from './helpers.js'

export const TOKEN = 'c'.repeat(40)
export const WEB = path.resolve('dist/web')
const FF = process.env['FORMREC_FFMPEG'] || 'ffmpeg'

export const SENTENCES = [
  'Welcome to the tour of the new billing screen and what it can do for your team.',
  'First you open the invoices page and pick the customer you want to look at today.',
  'Every invoice shows its status with a clear colour so late payments stand out at once.',
  'You can filter the list by month and by amount to find the one you need quickly.',
  'Next we will create a new invoice from a saved template with just two clicks.',
  'The template keeps the tax rate and the payment terms so nobody has to type them again.',
  'When the invoice is ready you press send and the customer gets a link by email.',
  'The link opens a page where the customer can pay by card or by bank transfer.',
  'As soon as the payment arrives the status turns green and the team is told in chat.',
  'Reports are the last part and they sum up the month for the whole company in one view.',
  'You can export the report as a spreadsheet to share it with the accountant every week.',
  'Everything you saw today is also available through the public interface for your own tools.',
  'That is the whole tour and we hope it saves your team many hours every single month.',
  'Thank you for watching and please send us your questions whenever you have any.',
]
export const GAP_MS = 1400
const RATE = 16000

export interface Fixture {
  dir: string
  library: Library
  id: string
  durationMs: number
  /** Where each sentence is on the timeline. */
  spans: { startMs: number; endMs: number; text: string }[]
}

/** The raw speech of one sentence from FFmpeg's flite filter, as 16-bit mono PCM. */
function speak(text: string, dir: string, n: number): Buffer {
  const file = path.join(dir, `s${n}.txt`)
  writeFileSync(file, text)
  return execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `flite=textfile=${file}:voice=kal`, '-ar', String(RATE), '-ac', '1', '-f', 's16le', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 })
}

/** A studio take with speech and a transcript, saved in a library of its own folder (or the given data folder). */
export async function speechTake(dataDir?: string, id = 'billing-tour'): Promise<Fixture> {
  const dir = dataDir ?? await tempDir('formrec-clips-')
  await mkdir(dir, { recursive: true })
  const library = new Library(dir)
  const folder = await library.prepare(id)
  const work = await tempDir('formrec-clips-speech-')
  const chunks: Buffer[] = []
  const spans: Fixture['spans'] = []
  let at = 600
  chunks.push(Buffer.alloc(Math.round((600 / 1000) * RATE) * 2))
  for (const [n, text] of SENTENCES.entries()) {
    const pcm = speak(text, work, n)
    const ms = Math.round((pcm.length / 2 / RATE) * 1000)
    spans.push({ startMs: at, endMs: at + ms, text })
    chunks.push(pcm, Buffer.alloc(Math.round((GAP_MS / 1000) * RATE) * 2))
    at += ms + GAP_MS
  }
  const durationMs = at
  const raw = path.join(work, 'speech.raw')
  await writeFile(raw, Buffer.concat(chunks))
  const secs = (durationMs / 1000).toFixed(2)
  const run = (...args: string[]): void => { execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]) }
  run('-f', 'lavfi', '-i', `color=c=0x1a3a8a:s=640x360:r=10:d=${secs}`, '-c:v', 'libvpx', '-b:v', '200k', path.join(folder, 'track-host-screen.webm'))
  run('-f', 'lavfi', '-i', `color=c=0x1f6b2e:s=320x240:r=10:d=${secs}`, '-c:v', 'libvpx', '-b:v', '100k', path.join(folder, 'track-host-camera.webm'))
  run('-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', raw, '-c:a', 'libvorbis', '-f', 'webm', path.join(folder, 'track-host-mic.webm'))
  const track = (tid: string, kind: 'screen' | 'camera' | 'mic') => ({ id: tid, kind, person: 'Host', host: true, file: `track-${tid}.webm`, offsetMs: 0, durationMs, bytes: 1, complete: true })
  await library.save({
    formrec: 1, id, title: 'Billing tour', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen',
    video: 'track-host-screen.webm', tracks: [track('host-screen', 'screen'), track('host-camera', 'camera'), track('host-mic', 'mic')], durationMs,
    chapters: [
      { stepId: 'a', title: 'Welcome', say: SENTENCES[0]!, startMs: spans[0]!.startMs, endMs: spans[3]!.endMs, code: [] },
      { stepId: 'b', title: 'Creating an invoice', say: SENTENCES[4]!, startMs: spans[4]!.startMs, endMs: spans[8]!.endMs, code: [] },
      { stepId: 'c', title: 'Reports', say: SENTENCES[9]!, startMs: spans[9]!.startMs, endMs: durationMs, code: [] },
    ],
  })
  const words = spans.flatMap((s) => {
    const parts = s.text.split(' ')
    const total = parts.reduce((n, w) => n + w.length + 1, 0)
    let t = s.startMs
    return parts.map((text) => {
      const w = { text, startMs: Math.round(t), endMs: Math.round(t + ((text.length + 1) / total) * (s.endMs - s.startMs) * 0.96) }
      t += ((text.length + 1) / total) * (s.endMs - s.startMs)
      return w
    })
  })
  await writeTranscript(library, id, finish({ language: 'en', engine: 'test (flite)', words, edited: false, durationMs }))
  return { dir, library, id, durationMs, spans }
}

export interface TestApp { app: App; base: string; dir: string; call(p: string, method?: string, body?: unknown): Promise<{ status: number; body: any }> }

export async function startApp(dir: string): Promise<TestApp> {
  const app = createApp({ dataDir: dir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const call = async (p: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, Connection: 'close', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { parsed = text }
    return { status: res.status, body: parsed }
  }
  return { app, base, dir, call }
}

/**
 * Every file of a folder (recursively) with its sha-256: the source must be byte for byte the same afterwards.
 * workspace.json is left out: it is the per-video settings file the running app's own workspace feature writes for any
 * recording it meets (opening the player, a timer), whatever clips do. Clips are checked to leave it alone separately
 * (a POST that makes clips does not create it: see clips-make.test.ts).
 */
export async function fingerprint(folder: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) await walk(full)
      else if (e.name !== 'workspace.json') out[path.relative(folder, full)] = createHash('sha256').update(await readFile(full)).digest('hex')
    }
  }
  await walk(folder)
  return out
}

/** One decoded frame as RGB24 at `atSec`. */
export function frameAt(file: string, atSec: number, width: number, height: number): Buffer {
  return execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-ss', atSec.toFixed(3), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: width * height * 3 + 1024 })
}

/** White pixels (all channels above 235) in the rows y0 to y1 of an RGB24 frame. */
export function whitePixels(frame: Buffer, width: number, y0: number, y1: number): number {
  let n = 0
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3
      if (frame[i]! > 235 && frame[i + 1]! > 235 && frame[i + 2]! > 235) n += 1
    }
  }
  return n
}

/** Width, height and duration of a media file, from FFmpeg's report. */
export function describe(file: string): { width: number; height: number; durationMs: number; audio: boolean } {
  let text = ''
  try { execFileSync(FF, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (error) { text = String((error as { stderr?: Buffer }).stderr ?? '') }
  const size = /Video:.*?, (\d{2,5})x(\d{2,5})/.exec(text)
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(text)
  return {
    width: Number(size?.[1] ?? 0), height: Number(size?.[2] ?? 0),
    durationMs: d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : 0,
    audio: /Audio:/.test(text),
  }
}

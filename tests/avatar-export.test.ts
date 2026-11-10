/**
 * The AI avatar in edit's MP4 export (crosses ai and edit): real FFmpeg renders, frames read back from the files. The
 * avatar region of the picture must not be empty (a plain grey picture would show through otherwise), must hold the
 * label, must have an open mouth where the voice is loud and a closed one in silence, and the voice-over must be in the
 * export's sound. A drawn look and the photo puppet are both checked; so is an export with the avatar off, and the rasteriser
 * on its own (its label, its anti-aliasing, the cache).
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../src/store/library.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { EXPORT_FILE, prepareAvatarExport } from '../src/features/ai/avatar-export.js'
import { Canvas, paintLabel, drawFrame } from '../src/features/ai/avatar-raster.js'
import { serviceFor } from '../src/features/edit/index.js'
import { AvatarMotion } from '../web/src/avatar-motion.js'
import { bubbleRect, DEFAULT_BUBBLE } from '../src/features/effects/schema.js'
import { writeSidecar } from '../src/features/store.js'
import { AiFileSchema } from '../src/features/ai/schema.js'
import { speech, wavOf } from './avatar-helpers.js'
import { describeMedia, ff, FFMPEG } from './edit-helpers.js'
import { Library as Lib } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const W = 640
const H = 360
const BOX = bubbleRect(DEFAULT_BUBBLE, W, H)

function frame(file: string, sec: number): (x: number, y: number) => [number, number, number] {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 })
  const dims = /(\d{2,5})x(\d{2,5})/.exec(describeMedia(file).video ?? '')!
  const w = Number(dims[1])
  return (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i]!, raw[i + 1]!, raw[i + 2]!] }
}

const notGrey = ([r, g, b]: [number, number, number]): boolean => Math.abs(r - 128) > 24 || Math.abs(g - 128) > 24 || Math.abs(b - 128) > 24
const dark = ([r, g, b]: [number, number, number]): boolean => r < 60 && g < 60 && b < 80
const light = ([r, g, b]: [number, number, number]): boolean => r > 165 && g > 165 && b > 165

/** Share of pixels in a rectangle (of the export) that satisfy a test. */
function share(px: (x: number, y: number) => [number, number, number], box: { x: number; y: number; width: number; height: number }, test: (c: [number, number, number]) => boolean): number {
  let n = 0
  let hit = 0
  for (let y = box.y; y < box.y + box.height; y += 2) for (let x = box.x; x < box.x + box.width; x += 2) { n++; if (test(px(x, y))) hit++ }
  return hit / n
}

const outOf = (id: string, name: string): string => path.join(library.folder(id), name)

/** The mean volume of a file's sound in dB (-91 is silence). */
function meanVolume(file: string): number {
  const out = spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' })
  const m = /mean_volume: (-?[\d.]+) dB/.exec(out.stderr)
  return m ? Number(m[1]) : -91
}

/** How different two frames are inside a rectangle: the mean absolute channel difference. */
function difference(a: (x: number, y: number) => [number, number, number], b: (x: number, y: number) => [number, number, number], box: { x: number; y: number; width: number; height: number }): number {
  let sum = 0
  let n = 0
  for (let y = box.y; y < box.y + box.height; y += 2) {
    for (let x = box.x; x < box.x + box.width; x += 2) {
      const p = a(x, y)
      const q = b(x, y)
      sum += Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2])
      n += 3
    }
  }
  return sum / n
}

let library: Library
let dir: string
let engine: AiEngine
const TAKE = 'avatar-take'
const WALK = 'avatar-walk'
const PLAIN = 'avatar-off'

beforeAll(async () => {
  process.env.FORMREC_EDIT_POSTERS = '0'
  dir = await tempDir('formrec-avatar-export-')
  library = new Lib(dir)
  engine = new AiEngine({ library, dataDir: dir })
  // A studio take: a plain grey screen and a quiet microphone, 6 s, no camera. The voice-over is 3 s: quiet, "ah", "oo", quiet.
  const t = await library.prepare(TAKE)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=640x360:r=15:d=6', '-c:v', 'libvpx', '-b:v', '300k', path.join(t, 'track-h-screen.webm'))
  ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '6', '-c:a', 'libvorbis', '-f', 'webm', path.join(t, 'track-h-mic.webm'))
  const track = (id: string, kind: 'screen' | 'mic') => ({ id, kind, person: 'Host', host: true, file: `track-${id}.webm`, offsetMs: 0, durationMs: 6000, bytes: 1, complete: true })
  await library.save({ formrec: 1, id: TAKE, title: 'Take', summary: '', source: 'person', createdAt: '2026-11-10T12:00:00.000Z', mode: 'screen', video: 'track-h-screen.webm', tracks: [track('h-screen', 'screen'), track('h-mic', 'mic')], durationMs: 6000, chapters: [] })
  // A walkthrough: one silent video, no tracks (the voice stays a file of its own).
  const w = await library.prepare(WALK)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=640x360:r=15:d=6', '-c:v', 'libvpx', '-b:v', '300k', path.join(w, 'video.webm'))
  await library.save({ formrec: 1, id: WALK, title: 'Walk', summary: '', source: 'agent', createdAt: '2026-11-10T11:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 6000, chapters: [] })
  const p = await library.prepare(PLAIN)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=640x360:r=15:d=3', '-c:v', 'libvpx', '-b:v', '300k', path.join(p, 'video.webm'))
  await library.save({ formrec: 1, id: PLAIN, title: 'Plain', summary: '', source: 'agent', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 3000, chapters: [] })
  for (const id of [TAKE, WALK]) {
    await writeFile(path.join(library.folder(id), 'ai-voice.wav'), wavOf(speech(24000), 24000), { mode: 0o600 })
    await writeSidecar(library, id, 'ai', AiFileSchema, { ai: 1, outputs: {}, frames: [], voice: { file: 'ai-voice.wav', engine: 'test', script: 'Ah oo.', at: '2026-11-10T12:00:00.000Z', ...(id === TAKE ? { track: true } : {}) } })
  }
  // The take's voice is a track, as the voice-over makes it.
  ff('-i', path.join(library.folder(TAKE), 'ai-voice.wav'), '-c:a', 'libopus', path.join(library.folder(TAKE), 'track-ai-voice.webm'))
  const rec = (await library.get(TAKE))!
  await library.save({ ...rec, tracks: [...rec.tracks, { id: 'ai-voice', kind: 'mic', person: 'AI voice (synthesised)', host: false, file: 'track-ai-voice.webm', offsetMs: 0, durationMs: 3000, bytes: 1, complete: true }] })
  await engine.avatar(TAKE, true)
  await engine.avatar(WALK, true)
}, 180_000)

describe('the avatar in an MP4 export', () => {
  it('draws the labelled avatar where the camera bubble would be, with its mouth following the voice', async () => {
    const job = await (await serviceFor(library).startExport(TAKE, { format: 'mp4', height: 360 })).done
    expect(job.state, job.error).toBe('done')
    const file = outOf(TAKE, job.file!)
    const closed = frame(file, 0.2)
    const open = frame(file, 1.2)
    const round = frame(file, 2.2)
    // The region is not empty: most of the bubble is not the plain grey picture.
    expect(share(closed, BOX, notGrey)).toBeGreaterThan(0.6)
    expect(share(open, BOX, notGrey)).toBeGreaterThan(0.6)
    // Outside the bubble the picture is untouched.
    expect(share(closed, { x: 40, y: 40, width: 200, height: 120 }, notGrey)).toBe(0)
    // The label: a dark pill with white letters near the bottom of the bubble.
    const label = { x: BOX.x + Math.round(BOX.width * 0.2), y: BOX.y + Math.round(BOX.height * 0.76), width: Math.round(BOX.width * 0.6), height: Math.round(BOX.height * 0.16) }
    expect(share(closed, label, dark)).toBeGreaterThan(0.2)
    expect(share(closed, label, light)).toBeGreaterThan(0.012)
    // The mouth: a different picture when the voice is loud than when it is silent, and "oo" differs from "ah".
    const mouth = { x: BOX.x + Math.round(BOX.width * 0.3), y: BOX.y + Math.round(BOX.height * 0.55), width: Math.round(BOX.width * 0.4), height: Math.round(BOX.height * 0.2) }
    expect(difference(closed, open, mouth)).toBeGreaterThan(6)
    expect(difference(open, round, mouth)).toBeGreaterThan(3)
    // The sound: the voice-over track is mixed into the export (the microphone alone was silent).
    const media = describeMedia(file)
    expect(media.audio).toBe(true)
    expect(meanVolume(file)).toBeGreaterThan(-40)
  }, 180_000)

  it('mixes in the voice-over file for a recording without tracks, and keeps the cache', async () => {
    const first = await prepareAvatarExport(library, (await library.get(WALK))!)
    expect(first?.voice).toBe(path.join(library.folder(WALK), 'ai-voice.wav'))
    const made = (await stat(first!.file)).mtimeMs
    const again = await prepareAvatarExport(library, (await library.get(WALK))!)
    expect((await stat(again!.file)).mtimeMs).toBe(made)
    expect(first!.file.endsWith(EXPORT_FILE)).toBe(true)
    const job = await (await serviceFor(library).startExport(WALK, { format: 'mp4', height: 360 })).done
    expect(job.state, job.error).toBe('done')
    const file = outOf(WALK, job.file!)
    expect(describeMedia(file).audio).toBe(true)
    expect(meanVolume(file)).toBeGreaterThan(-40)
    expect(share(frame(file, 1.2), BOX, notGrey)).toBeGreaterThan(0.6)
  }, 180_000)

  it('draws nothing when the avatar is off', async () => {
    await engine.avatar(WALK, false)
    expect(await prepareAvatarExport(library, (await library.get(WALK))!)).toBeUndefined()
    const job = await (await serviceFor(library).startExport(PLAIN, { format: 'mp4', height: 360 })).done
    expect(job.state, job.error).toBe('done')
    expect(share(frame(outOf(PLAIN, job.file!), 1), BOX, notGrey)).toBe(0)
    await engine.avatar(WALK, true)
  }, 120_000)

  it('draws the photo puppet from the person\'s photo, mouth and eyelids moving', async () => {
    // A stand-in photo: a bright picture with a dark horizontal mouth and two dark eyes, 600 x 480 (cropped to a square).
    const photo = path.join(dir, 'face.png')
    ff('-f', 'lavfi', '-i', 'color=c=0xe8b88f:s=600x480', '-vf', "drawbox=x=170:y=170:w=60:h=30:color=0x222222:t=fill,drawbox=x=370:y=170:w=60:h=30:color=0x222222:t=fill,drawbox=x=240:y=330:w=120:h=14:color=0x6b1a1a:t=fill", '-frames:v', '1', photo)
    const bytes = await (await import('node:fs/promises')).readFile(photo)
    const settings = await engine.setPhoto(bytes, { eyeL: { x: 0.36, y: 0.4 }, eyeR: { x: 0.64, y: 0.4 }, mouth: { x: 0.5, y: 0.7, w: 0.22 } })
    expect(settings.avatar.look).toBe('photo')
    expect((await stat(path.join(dir, 'ai', 'avatar-photo.jpg'))).mode & 0o777).toBe(0o600)
    const on = await engine.avatar(WALK, true)
    expect(on.avatar).toMatchObject({ look: 'photo', photo: { file: 'ai-avatar-photo.jpg' } })
    const job = await (await serviceFor(library).startExport(WALK, { format: 'mp4', height: 360 })).done
    expect(job.state, job.error).toBe('done')
    const closed = frame(outOf(WALK, job.file!), 0.2)
    const open = frame(outOf(WALK, job.file!), 1.2)
    expect(share(closed, BOX, notGrey)).toBeGreaterThan(0.6)
    // The photo's skin colour is in the bubble, and the label is over it.
    expect(share(closed, { x: BOX.x + 40, y: BOX.y + 30, width: 40, height: 20 }, ([r, g, b]) => r > 190 && g > 140 && g < 210 && b > 90 && b < 170)).toBeGreaterThan(0.5)
    const mouth = { x: BOX.x + Math.round(BOX.width * 0.3), y: BOX.y + Math.round(BOX.height * 0.6), width: Math.round(BOX.width * 0.4), height: Math.round(BOX.height * 0.3) }
    expect(difference(closed, open, mouth)).toBeGreaterThan(4)
  }, 240_000)
})

describe('the rasteriser', () => {
  it('labels every frame with AI avatar and keeps its drawing inside the tile', () => {
    const c = new Canvas(240)
    c.fill([128, 128, 128])
    paintLabel(c)
    let darkPx = 0
    let whitePx = 0
    for (let i = 0; i < c.data.length; i += 4) {
      if (c.data[i]! < 70) darkPx++
      if (c.data[i]! > 230) whitePx++
    }
    expect(darkPx).toBeGreaterThan(400)
    expect(whitePx).toBeGreaterThan(60)
    // Only the lower part of the tile is touched, and the middle column stays inside it.
    expect(c.data[(5 * 240 + 120) * 4]).toBe(128)
    expect(c.data[(235 * 240 + 120) * 4]).toBe(128)
  })

  it('anti-aliases an edge and draws all three looks without leaving the tile', () => {
    const c = new Canvas(64)
    c.fill([0, 0, 0])
    c.polygon([[8, 8], [40.5, 8], [40.5, 40.5], [8, 40.5]], [255, 255, 255])
    expect(c.data[(20 * 64 + 40) * 4]).toBeGreaterThan(100)
    expect(c.data[(20 * 64 + 40) * 4]).toBeLessThan(160)
    expect(c.data[(20 * 64 + 41) * 4]).toBe(0)
    const motion = new AvatarMotion('0123456789:;<=>?@ABCDEFGHIJK'.repeat(10), { seed: 1, durationMs: 3000 })
    for (const look of ['classic', 'minimal', 'robot'] as const) {
      const tile = new Canvas(120)
      drawFrame(tile, { look, visemes: '', seed: 1, durationMs: 3000 }, motion, 900)
      let touched = 0
      for (let i = 0; i < tile.data.length; i += 4) if (tile.data[i + 3] === 255) touched++
      expect(touched).toBe(120 * 120)
    }
  })
})

/**
 * The export wiring across features, with real FFmpeg renders and pixels read back from the files:
 * - annotate's track (written by annotate's own addItems) is drawn by edit's export, at the edited time its source
 *   time maps to, and an item in a span that was cut is not drawn (item 4);
 * - effects' bubble (effects.json in effects' own schema) is placed with effects' bubbleRect, and the studio's
 *   camera-off ranges hide it (item 13);
 * - Live Rewind trims (studio.json, written by the studio feature's recordTrim shape) are the base of the edit list,
 *   are left out of the transcript (the transcripts queue with an engine) and out of the AI material (item 5);
 * - documents' export and share's MP4 are rendered by edit's exporter, and the poster is edit's thumbnail (items 24, 28).
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../src/store/library.js'
import { addItems } from '../src/features/annotate/track.js'
import { bubbleRect, defaultEffects, type Bubble as EffectsBubble } from '../src/features/effects/schema.js'
import { StudioMetaSchema, keptRanges, rewoundRanges, isKept } from '../src/studio/meta.js'
import { writeSidecar } from '../src/features/store.js'
import { serviceFor } from '../src/features/edit/index.js'
import { readBubble } from '../src/features/edit/adapters.js'
import { chainAnnotate } from '../src/features/edit/media.js'
import { Queue } from '../src/features/transcripts/queue.js'
import { keptWords, type Engine } from '../src/features/transcripts/engine.js'
import { readTranscript } from '../src/features/transcripts/store.js'
import { gather } from '../src/features/ai/material.js'
import { exportsOf, startExport } from '../src/features/documents/service.js'
import { makePoster } from '../src/features/documents/media.js'
import { makeMp4 } from '../src/features/share/media.js'
import { describeMedia, editLibrary, ff, FFMPEG } from './edit-helpers.js'

/** One frame of a file at `sec` as RGB bytes. */
function frame(file: string, sec: number): { w: number; h: number; px: (x: number, y: number) => [number, number, number] } {
  const m = describeMedia(file)
  const dims = /(\d{2,5})x(\d{2,5})/.exec(m.video ?? '')!
  const w = Number(dims[1])
  const h = Number(dims[2])
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 })
  return { w, h, px: (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i]!, raw[i + 1]!, raw[i + 2]!] } }
}
const isRed = ([r, g, b]: [number, number, number]): boolean => r > 150 && g < 100 && b < 100
const isGray = ([r, g, b]: [number, number, number]): boolean => Math.abs(r - 128) < 30 && Math.abs(g - 128) < 30 && Math.abs(b - 128) < 30

let library: Library
const ANN = 'annotated-take'
const TAKE = 'rewound-take'
const LAYOUT: EffectsBubble = { shape: 'square', size: 5, position: { corner: 'top-left' }, frame: { style: 'none', color: '#ffffff' } }

beforeAll(async () => {
  process.env.FORMREC_EDIT_POSTERS = '0'
  library = (await editLibrary()).library
  // A plain grey picture, so drawn pixels are easy to tell from the recording's own.
  const a = await library.prepare(ANN)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=15:d=6', '-c:v', 'libvpx', '-b:v', '400k', path.join(a, 'video.webm'))
  await library.save({ formrec: 1, id: ANN, title: 'Annotated', summary: '', source: 'person', createdAt: '2026-11-10T11:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 6000, chapters: [] })
  // A studio take: grey screen, red camera, a microphone; trimmed 2-3 s with Live Rewind, camera off 4-6 s.
  const t = await library.prepare(TAKE)
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=15:d=6', '-c:v', 'libvpx', '-b:v', '400k', path.join(t, 'track-h-screen.webm'))
  ff('-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=15:d=6', '-c:v', 'libvpx', '-b:v', '200k', path.join(t, 'track-h-camera.webm'))
  ff('-f', 'lavfi', '-i', 'sine=f=440:d=6', '-c:a', 'libvorbis', '-f', 'webm', path.join(t, 'track-h-mic.webm'))
  const track = (id: string, kind: 'screen' | 'camera' | 'mic') => ({ id, kind, person: 'Host', host: true, file: `track-${id}.webm`, offsetMs: 0, durationMs: 6000, bytes: 1, complete: true })
  await library.save({
    formrec: 1, id: TAKE, title: 'Rewound', summary: '', source: 'person', createdAt: '2026-11-10T12:00:00.000Z', mode: 'screen', video: 'track-h-screen.webm',
    tracks: [track('h-screen', 'screen'), track('h-camera', 'camera'), track('h-mic', 'mic')], durationMs: 6000, chapters: [],
  })
  await writeSidecar(library, TAKE, 'studio', StudioMetaSchema, StudioMetaSchema.parse({
    formrec: 1, layout: 'screen-camera', target: 'monitor', quality: '1080p', trims: [{ atMs: 2000, lengthMs: 1000 }], cameraOff: [{ atMs: 4000, lengthMs: 2000 }],
  }))
  await writeFile(path.join(t, 'effects.json'), JSON.stringify({ ...defaultEffects(), bubble: LAYOUT }))
}, 120_000)

describe('keptRanges', () => {
  it('is the timeline minus the Live Rewind trims, and the complement is what was rewound', () => {
    expect(keptRanges({ durationMs: 6000 }, { trims: [{ atMs: 2000, lengthMs: 1000 }, { atMs: 2500, lengthMs: 1000 }] })).toEqual([{ startMs: 0, endMs: 2000 }, { startMs: 3500, endMs: 6000 }])
    expect(rewoundRanges({ durationMs: 6000 }, { trims: [{ atMs: 0, lengthMs: 500 }] })).toEqual([{ startMs: 0, endMs: 500 }])
    expect(keptRanges({ durationMs: 6000 }, undefined)).toEqual([{ startMs: 0, endMs: 6000 }])
    expect(isKept([{ startMs: 0, endMs: 2000 }], 1900, 2300)).toBe(false)
    expect(keptWords([{ text: 'a', startMs: 100, endMs: 200 }, { text: 'b', startMs: 2100, endMs: 2200 }], [{ startMs: 0, endMs: 2000 }]).map((w) => w.text)).toEqual(['a'])
  })
})

describe('annotations in edit exports (item 4)', () => {
  it('relabels annotate\'s graph so it chains inside edit\'s', () => {
    const steps = chainAnnotate({ script: '[0:v]scale=64:36[s0];\n[1:v]format=rgba[ov];\n[s0][ov]overlay[s1];\n[s1]drawtext=textfile=text-0.txt[s2];\n[s2]null[annotated]\n', dir: '.edit-annotate-abcdef' }, 'p', 4, 'x_', 'q')
    expect(steps).toEqual(['[p]scale=64:36[x_s0]', '[4:v]format=rgba[x_ov]', '[x_s0][x_ov]overlay[x_s1]', '[x_s1]drawtext=textfile=.edit-annotate-abcdef/text-0.txt[x_s2]', '[x_s2]null[q]'])
    expect(() => chainAnnotate({ script: '', dir: '../x' }, 'p', 1, 'x_', 'q')).toThrow()
  })

  it('draws a box and a text callout written by annotate at the edited time of their source time, and not an item that was cut', async () => {
    await addItems(library, ANN, [
      { id: 'cut-box', kind: 'box', x: 0.1, y: 0.1, w: 0.3, h: 0.3, color: '#00ff00', width: 0.01, startMs: 500, endMs: 1500 },
      { id: 'box', kind: 'box', x: 0.1, y: 0.1, w: 0.3, h: 0.3, color: '#ff0000', width: 0.012, fill: true, startMs: 2500, endMs: 3500 },
      { id: 'txt', kind: 'text', x: 0.55, y: 0.6, text: 'HELLO', color: '#ffffff', size: 0.12, startMs: 2500, endMs: 3500 },
      { id: 'blur', kind: 'blur', x: 0.5, y: 0.1, w: 0.3, h: 0.3, startMs: 4000, endMs: 5500 },
      { id: 'zoom', kind: 'zoom', x: 0.3, y: 0.3, scale: 1.5, startMs: 4000, endMs: 5800 },
      { id: 'party', kind: 'confetti', startMs: 4500, endMs: 5800 },
    ])
    const svc = serviceFor(library)
    await svc.apply(ANN, { op: 'trim', startMs: 2000, endMs: 6000 })
    const job = await (await svc.startExport(ANN, { format: 'mp4', height: 360 })).done
    expect(job.error).toBeUndefined()
    const file = path.join(library.folder(ANN), job.file!)
    expect(describeMedia(file).durationMs).toBeGreaterThan(3700)
    // Edited 1.0 s is source 3.0 s: the red box and the text are there.
    const on = frame(file, 1.0)
    expect([on.w, on.h]).toEqual([640, 360])
    expect(isRed(on.px(150, 36 + 1))).toBe(true)
    expect(on.px(150, 80)[0]).toBeGreaterThan(on.px(150, 80)[1] + 10)
    let bright = 0
    let dark = 0
    for (let y = 216; y < 300; y += 2) for (let x = 352; x < 630; x += 2) {
      const [r, g, b] = on.px(x, y)
      if (r > 200 && g > 200 && b > 200) bright++
      if (r < 90 && g < 90 && b < 90) dark++
    }
    expect(bright).toBeGreaterThan(20)
    expect(dark).toBeGreaterThan(20)
    // Edited 0.2 s is source 2.2 s: nothing drawn yet, and the cut green box never.
    const off = frame(file, 0.2)
    expect(isGray(off.px(150, 37))).toBe(true)
    expect(isGray(off.px(400, 250))).toBe(true)
    // Edited 3.0 s is source 5.0 s: confetti (drawn by the overlay, through the blur and zoom steps) is on the picture.
    const party = frame(file, 3.0)
    let colourful = 0
    for (let y = 0; y < 360; y += 3) for (let x = 0; x < 640; x += 3) if (!isGray(party.px(x, y))) colourful++
    expect(colourful).toBeGreaterThan(10)
    // The render's own folder is cleaned up.
    expect((await readdir(library.folder(ANN))).filter((n) => n.startsWith('.edit-annotate-'))).toEqual([])
  }, 180_000)
})

describe('effects\' bubble, camera off and Live Rewind in exports (items 13, 5)', () => {
  it('reads effects.json with effects\' schema and studio.json\'s camera-off ranges', async () => {
    const b = await readBubble(library, TAKE)
    expect(b.layout).toEqual(LAYOUT)
    expect(b.off).toEqual([{ startMs: 4000, endMs: 6000 }])
    expect(b.hidden).toBe(false)
  })

  it('starts the edit from the kept ranges, places the bubble with bubbleRect, and hides it while the camera was off', async () => {
    const svc = serviceFor(library)
    expect((await svc.info(TAKE)).state.segments).toEqual([{ source: 'self', startMs: 0, endMs: 2000 }, { source: 'self', startMs: 3000, endMs: 6000 }])
    const job = await (await svc.startExport(TAKE, { format: 'mp4', height: 360 })).done
    expect(job.error).toBeUndefined()
    const file = path.join(library.folder(TAKE), job.file!)
    const ms = describeMedia(file).durationMs
    expect(ms).toBeGreaterThan(4700)
    expect(ms).toBeLessThan(5400)
    const r = bubbleRect(LAYOUT, 640, 360)
    const on = frame(file, 1.0)
    expect(isRed(on.px(r.x + r.width / 2, r.y + r.height / 2))).toBe(true)
    expect(isGray(on.px(600, 320))).toBe(true)
    // Edited 3.5 s is source 4.5 s: the camera was off.
    const off = frame(file, 3.5)
    expect(isGray(off.px(r.x + r.width / 2, r.y + r.height / 2))).toBe(true)
  }, 180_000)

  it('leaves rewound words out of the transcript and the AI material', async () => {
    const engine: Engine = {
      name: 'fake',
      async transcribe(_media, _opts, onProgress) {
        onProgress(1)
        return { language: 'en', words: [{ text: 'alpha', startMs: 500, endMs: 900 }, { text: 'rewound', startMs: 2300, endMs: 2700 }, { text: 'omega.', startMs: 4500, endMs: 4900 }] }
      },
    }
    const q = new Queue(library, library.dataDir, engine)
    q.transcribe(TAKE)
    await q.idle()
    const t = await readTranscript(library, TAKE)
    expect(t?.words.map((w) => w.text)).toEqual(['alpha', 'omega.'])
    const m = await gather(library, (await library.get(TAKE))!, [])
    expect(m.transcript).toBe('transcripts')
    expect(m.segments.map((s) => s.text).join(' ')).not.toContain('rewound')
  })
})

describe('one exporter and one poster (items 24, 28)', () => {
  it('documents\' export is rendered by edit with its layout and sidecar captions', async () => {
    const started = await startExport(library, TAKE, { format: 'mp4', layout: 'side', captions: 'sidecar' })
    const done = await started.done
    expect(done.error).toBeUndefined()
    expect(done.file).toMatch(/^edit-v\d+-720p-side\.mp4$/)
    expect(done.captionsFile).toMatch(/^documents-export-[a-z0-9]{8}\.srt$/)
    const srt = await readFile(path.join(library.folder(TAKE), done.captionsFile!), 'utf8')
    expect(srt).toContain('alpha')
    expect(srt).not.toContain('rewound')
    const file = path.join(library.folder(TAKE), done.file!)
    const f = frame(file, 1.0)
    expect([f.w, f.h]).toEqual([1280, 720])
    expect(isGray(f.px(320, 360))).toBe(true)
    expect(isRed(f.px(960, 360))).toBe(true)
    expect(describeMedia(file).durationMs).toBeLessThan(5400)
    expect(await exportsOf(library, TAKE)).toContain(done.file)
  }, 180_000)

  it('share\'s MP4 is edit\'s render under share\'s name', async () => {
    const out = await makeMp4(library, (await library.get(TAKE))!)
    expect(out).toBe('share-download.mp4')
    const ms = describeMedia(path.join(library.folder(TAKE), out)).durationMs
    expect(ms).toBeGreaterThan(4700)
    expect(ms).toBeLessThan(5400)
  }, 180_000)

  it('the poster is edit\'s auto thumbnail; documents makes no picture of its own', async () => {
    const rec = (await library.get(ANN))!
    expect(await makePoster(library, rec)).toBe(true)
    expect((await stat(path.join(library.folder(ANN), 'edit-thumb.png'))).size).toBeGreaterThan(0)
    expect((await readdir(library.folder(ANN))).includes('documents-poster.png')).toBe(false)
  }, 120_000)
})

import { describe, expect, it } from 'vitest'
import {
  cutSource, deleteRange, editedDuration, editedToSource, fillerSuggestions, insert, isOriginal, mapCues, move, parseSilences,
  parseVtt, silenceSuggestions, sourceToEdited, splitAt, srt, transcriptCues, trim,
} from '../src/features/edit/ops.js'
import { candidateTimes, pickFrame, sharpness } from '../src/features/edit/frames.js'
import { buildGraph } from '../src/features/edit/media.js'
import { EditStateSchema, originalState, type Segment } from '../src/features/edit/schema.js'
import { DEFAULT_BUBBLE, readBubble } from '../src/features/edit/adapters.js'

const self = (startMs: number, endMs: number): Segment => ({ source: 'self', startMs, endMs })

describe('edit decision list', () => {
  it('trims, splits, deletes and reports durations on the edited timeline', () => {
    const base = [self(0, 10_000)]
    expect(trim(base, 1000, 9000)).toEqual([self(1000, 9000)])
    expect(splitAt(base, 4000)).toEqual([self(0, 4000), self(4000, 10_000)])
    const cut = deleteRange(base, 2000, 3000)
    expect(cut).toEqual([self(0, 2000), self(3000, 10_000)])
    expect(editedDuration(cut)).toBe(9000)
    expect(() => deleteRange(base, 0, 10_000)).toThrow(/whole recording/)
    expect(isOriginal(base, 10_000)).toBe(true)
    expect(isOriginal(cut, 10_000)).toBe(false)
  })

  it('stitches clips at the start, the end or the playhead, and reorders them', () => {
    const other: Segment = { source: 'recording', recordingId: 'other', startMs: 0, endMs: 2000 }
    const at = insert([self(0, 10_000)], 4000, other)
    expect(at).toEqual([self(0, 4000), other, self(4000, 10_000)])
    expect(insert([self(0, 1000)], 'start', other)[0]).toEqual(other)
    expect(move(at, 1, 0)[0]).toEqual(other)
    // Joining back: moving the clip to the end leaves two touching spans of the recording, which become one.
    expect(move(at, 1, 2)).toEqual([self(0, 10_000), other])
  })

  it('cuts spans of the source timeline (transcript words, fillers, silences) and maps time both ways', () => {
    const segs = cutSource([self(0, 10_000)], [{ startMs: 2000, endMs: 3000 }, { startMs: 2500, endMs: 4000 }, { startMs: 9000, endMs: 12_000 }])
    expect(segs).toEqual([self(0, 2000), self(4000, 9000)])
    expect(sourceToEdited(segs, 5000)).toBe(3000)
    expect(sourceToEdited(segs, 3000)).toBeUndefined()
    expect(editedToSource(segs, 2500)?.sourceMs).toBe(4500)
  })

  it('finds filler words and repeats in a transcript', () => {
    const words = [
      { text: 'So', startMs: 0, endMs: 200 }, { text: 'um,', startMs: 300, endMs: 600 }, { text: 'the', startMs: 700, endMs: 800 },
      { text: 'the', startMs: 850, endMs: 950 }, { text: 'thing', startMs: 1000, endMs: 1400 }, { text: 'okay', startMs: 3000, endMs: 3300, filler: true },
    ]
    const found = fillerSuggestions(words, { repeats: true })
    expect(found.map((f) => [f.kind, f.text])).toEqual([['filler', 'um,'], ['repeat', 'the'], ['filler', 'okay']])
    expect(found[0]).toMatchObject({ startMs: 300, endMs: 700 })
    expect(fillerSuggestions(words).some((f) => f.kind === 'repeat')).toBe(false)
  })

  it('reads silencedetect output and keeps a little quiet either side', () => {
    const log = '[silencedetect @ 0x1] silence_start: 2.01\n[silencedetect @ 0x1] silence_end: 4.0 | silence_duration: 1.99\n[silencedetect @ 0x1] silence_start: 5.5\n'
    const ranges = parseSilences(log, 6000)
    expect(ranges).toEqual([{ startMs: 2010, endMs: 4000 }, { startMs: 5500, endMs: 6000 }])
    expect(silenceSuggestions(ranges, { minMs: 1000, padMs: 200 })).toEqual([{ kind: 'silence', startMs: 2210, endMs: 3800, text: '2.0 s pause' }])
  })

  it('moves captions onto the edited timeline and writes SRT', () => {
    const cues = parseVtt('WEBVTT\n\n00:00.000 --> 00:03.000\nHello\n\n00:00:04.000 --> 00:00:06.000\nBye\n')
    expect(cues).toEqual([{ startMs: 0, endMs: 3000, text: 'Hello' }, { startMs: 4000, endMs: 6000, text: 'Bye' }])
    const mapped = mapCues([self(1000, 2000), self(4500, 6000)], cues)
    expect(mapped).toEqual([{ startMs: 0, endMs: 1000, text: 'Hello' }, { startMs: 1000, endMs: 2500, text: 'Bye' }])
    expect(srt(mapped)).toContain('00:00:01,000 --> 00:00:02,500\nBye')
    expect(transcriptCues({ words: [{ text: 'a', startMs: 0, endMs: 100 }, { text: 'b', startMs: 2000, endMs: 2100 }], segments: [] })).toHaveLength(2)
  })
})

describe('thumbnail choice', () => {
  it('prefers a sharp, typical frame over a blank or a blurred one', () => {
    const w = 32
    const h = 18
    const blank = new Uint8Array(w * h)
    const sharp = Uint8Array.from({ length: w * h }, (_, i) => ((i % w) + Math.floor(i / w)) % 2 === 0 ? 20 : 230)
    const blur = Uint8Array.from({ length: w * h }, (_, i) => 100 + ((i % w) * 2))
    expect(sharpness(sharp, w, h)).toBeGreaterThan(sharpness(blur, w, h))
    expect(pickFrame([blank, blur, sharp, sharp], w, h)).toBe(2)
    expect(candidateTimes(10_000, 4)).toEqual([1625, 3875, 6125, 8375])
  })
})

describe('render graph', () => {
  it('composes sources, cuts, background, captions and ducked music into one filter graph', () => {
    const state = EditStateSchema.parse({
      ...originalState(6000),
      segments: [self(0, 2000), { source: 'file', file: 'edit-clip-abcdef.mp4', startMs: 0, endMs: 1000 }, self(4000, 6000)],
      background: { kind: 'color', color: '#112233', color2: '#445566', padding: 0.1 },
      music: { file: 'edit-music-abcdef.m4a', volume: 0.3, duck: true },
      noise: 'light',
    })
    const sources = new Map([
      ['me', { key: 'me', durationMs: 6000, video: { file: '/r/s.webm', offsetMs: 0 }, bubble: { file: '/r/c.webm', offsetMs: 120, shape: DEFAULT_BUBBLE }, audios: [{ file: '/r/m.webm', offsetMs: -50 }] }],
      ['file:edit-clip-abcdef.mp4', { key: 'f', durationMs: 1000, video: { file: '/r/edit-clip-abcdef.mp4', offsetMs: 0 }, audios: [] }],
    ])
    const g = buildGraph({ width: 1280, height: 720, segments: state.segments, sources, selfKey: 'me', state, folder: '/r', want: { video: true, audio: true }, captionsFile: 'edit-captions-x.srt' })
    const graph = g.args[g.args.indexOf('-filter_complex') + 1]!
    expect(g.totalMs).toBe(5000)
    expect(graph).toContain('split=2')
    expect(graph).toContain('concat=n=3:v=1:a=1')
    expect(graph).toContain('pad=1280:720')
    expect(graph).toContain('sidechaincompress')
    expect(graph).toContain('afftdn')
    expect(graph).toContain('subtitles=filename=edit-captions-x.srt')
    expect(graph).toContain("geq=")
    expect(g.args.filter((a) => a === '-protocol_whitelist')).toHaveLength(5)
  })
})

describe('effects adapter', () => {
  it('uses the default bubble when effects.json is absent', async () => {
    const { Library } = await import('../src/store/library.js')
    const { tempDir } = await import('./helpers.js')
    const lib = new Library(await tempDir())
    await lib.prepare('x')
    expect(await readBubble(lib, 'x')).toEqual({ layout: { shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } }, hidden: false, off: [], fill: [] })
  })

  it('reads effects.json in effects\' own shape and places the bubble with bubbleRect', async () => {
    const { Library } = await import('../src/store/library.js')
    const { tempDir } = await import('./helpers.js')
    const { writeFile } = await import('node:fs/promises')
    const { bubbleBox } = await import('../src/features/edit/adapters.js')
    const { bubbleRect, defaultEffects } = await import('../src/features/effects/schema.js')
    const lib = new Library(await tempDir())
    await lib.prepare('y')
    const layout = { shape: 'rounded', size: 2, position: { x: 0.2, y: 0.3 }, frame: { style: 'none', color: '#ffffff' } } as const
    await writeFile(`${lib.folder('y')}/effects.json`, JSON.stringify({ ...defaultEffects(), bubble: layout, spans: [{ startMs: 1000, endMs: 2000, mode: 'hidden' }, { startMs: 3000, endMs: 4000, mode: 'fill' }] }))
    const b = await readBubble(lib, 'y')
    expect(b.layout).toEqual(layout)
    expect(b.off).toEqual([{ startMs: 1000, endMs: 2000 }])
    expect(b.fill).toEqual([{ startMs: 3000, endMs: 4000 }])
    const box = bubbleBox(b, 1280, 720)
    expect({ x: box.x, y: box.y, width: box.width, height: box.height }).toEqual(bubbleRect(layout, 1280, 720))
    expect(box.radius).toBeCloseTo(box.width * 0.22)
  })
})

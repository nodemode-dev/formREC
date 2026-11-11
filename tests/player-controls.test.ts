/**
 * The control bar's pure parts (web/src/player-controls.ts, player-keys.ts) and the captions' default position: the
 * keys and speeds (one file, used by the app's player and the share page), the scrubber marks chapters, and captions that were never moved
 * come down from the old default.
 */
import { describe, expect, it } from 'vitest'
import * as appKeys from '../web/src/player-keys.js'
import { chapterAt, chapterSegments } from '../web/src/player-controls.js'
import { DEFAULT_PREFS, readPrefs } from '../web/src/features/transcripts-logic.js'

describe('the keys and speeds', () => {
  it('show the time as m:ss, or h:mm:ss past an hour', () => {
    expect(appKeys.clockOf(0)).toBe('0:00')
    expect(appKeys.clockOf(74.6)).toBe('1:14')
    expect(appKeys.clockOf(3600 + 62)).toBe('1:01:02')
    expect(appKeys.clockOf(-3)).toBe('0:00')
    expect(appKeys.clockOf(Number.NaN)).toBe('0:00')
  })
})

describe('the scrubber', () => {
  const chapters = [{ startMs: 0, endMs: 9000, title: 'Home' }, { startMs: 9000, endMs: 30000, title: 'The library' }, { startMs: 30000, endMs: 60000, title: 'The studio' }]

  it('marks each chapter as a part of the whole, and names the chapter under a time', () => {
    const segs = chapterSegments(chapters, 60000)
    expect(segs.map((s) => [s.left, Number(s.width.toFixed(4))])).toEqual([[0, 0.15], [0.15, 0.35], [0.5, 0.5]])
    expect(chapterAt(chapters, 9500)?.title).toBe('The library')
    expect(chapterAt(chapters, 60000)).toBeUndefined()
  })

  it('draws no marks for one chapter or none, or for a recording of no length, and keeps marks inside the track', () => {
    expect(chapterSegments([chapters[0]!], 60000)).toEqual([])
    expect(chapterSegments([], 60000)).toEqual([])
    expect(chapterSegments(chapters, 0)).toEqual([])
    const over = chapterSegments([{ startMs: 0, endMs: 50000, title: 'a' }, { startMs: 50000, endMs: 90000, title: 'b' }], 60000)
    expect(over.every((s) => s.left >= 0 && s.left + s.width <= 1)).toBe(true)
  })
})

describe('the captions\' position', () => {
  it('is low on the picture by default', () => {
    expect(DEFAULT_PREFS.y).toBeCloseTo(0.87)
    expect(readPrefs(null).y).toBeCloseTo(0.87)
  })

  it('reads the old default (stored with every other choice) as never moved, and keeps a position someone dragged to', () => {
    expect(readPrefs(JSON.stringify({ captions: true, style: 'large', x: 0.5, y: 0.8 }))).toMatchObject({ style: 'large', x: 0.5, y: 0.87 })
    expect(readPrefs(JSON.stringify({ x: 0.5, y: 0.62 }))).toMatchObject({ x: 0.5, y: 0.62 })
    expect(readPrefs(JSON.stringify({ x: 0.31, y: 0.8 }))).toMatchObject({ x: 0.31, y: 0.8 })
  })
})

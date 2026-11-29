/** The input level's arithmetic (web/src/levels.ts): dBFS, zones, the peak hold, clip counting, hints and the level check. */
import { describe, expect, it } from 'vitest'
import {
  adviceText, blockPeak, CLIP_LEVEL, clipReport, clipStep, dbfs, dbText, dbToFraction, EMPTY_CLIPS, EMPTY_HINT, hintStep, holdStep,
  levelCheck, QUIET_HINT_MS, takeClock, zoneOf, type ClipLog, type HintState,
} from '../web/src/levels.js'
import { loudness } from '../web/src/effects-audio.js'

const fromDb = (db: number): number => 10 ** (db / 20)

describe('dBFS', () => {
  it('turns linear peaks into dBFS', () => {
    expect(dbfs(1)).toBe(0)
    expect(dbfs(0.5)).toBeCloseTo(-6.02, 2)
    expect(dbfs(0.1)).toBeCloseTo(-20, 6)
    expect(dbfs(0)).toBe(-Infinity)
    expect(dbfs(-1)).toBe(-Infinity)
    expect(blockPeak([0.1, -0.7, 0.3])).toBe(0.7)
    expect(blockPeak(new Float32Array(0))).toBe(0)
  })

  it('places peaks in zones around the -18 to -12 dBFS band', () => {
    expect(zoneOf(-70)).toBe('silent')
    expect(zoneOf(-31)).toBe('quiet')
    expect(zoneOf(-24)).toBe('low')
    expect(zoneOf(-18)).toBe('target')
    expect(zoneOf(-12)).toBe('target')
    expect(zoneOf(-11.9)).toBe('high')
    expect(zoneOf(-3)).toBe('red')
    expect(zoneOf(0)).toBe('red')
  })

  it('maps the scale and writes the readout', () => {
    expect(dbToFraction(-60)).toBe(0)
    expect(dbToFraction(0)).toBe(1)
    expect(dbToFraction(-15)).toBeCloseTo(0.75)
    expect(dbToFraction(-Infinity)).toBe(0)
    expect(dbToFraction(3)).toBe(1)
    expect(dbText(-Infinity)).toBe('-inf')
    expect(dbText(-75)).toBe('-inf')
    expect(dbText(-12.34)).toBe('-12.3')
    expect(dbText(1.2)).toBe('0.0')
  })

  it('reads the effects meter against the same zones', () => {
    expect(loudness(fromDb(-31))).toBe('quiet')
    expect(loudness(fromDb(-15))).toBe('ok')
    expect(loudness(fromDb(-1))).toBe('loud')
  })
})

describe('peak hold', () => {
  it('holds the highest peak for 1.5 s, then follows the level', () => {
    let hold = holdStep(undefined, -10, 0)
    hold = holdStep(hold, -20, 1000)
    expect(hold).toEqual({ db: -10, atMs: 0 })
    hold = holdStep(hold, -20, 1501)
    expect(hold).toEqual({ db: -20, atMs: 1501 })
    hold = holdStep(hold, -5, 1600)
    expect(hold).toEqual({ db: -5, atMs: 1600 })
  })
})

describe('clip counting', () => {
  it('counts one clip per burst, with the take time it began at', () => {
    let log: ClipLog = EMPTY_CLIPS
    log = clipStep(log, 0.5, 100)
    expect(log.clips).toHaveLength(0)
    log = clipStep(log, 1, 19_000)
    log = clipStep(log, 1.2, 19_050)
    log = clipStep(log, 1, 19_200)
    expect(log.clips).toEqual([{ atMs: 19_000, peakDb: dbfs(1.2) }])
    log = clipStep(log, 1, 56_400)
    expect(log.clips.map((c) => c.atMs)).toEqual([19_000, 56_400])
  })

  it('counts a sample just under full scale, not one well under it', () => {
    expect(clipStep(EMPTY_CLIPS, CLIP_LEVEL, 0).clips).toHaveLength(1)
    expect(clipStep(EMPTY_CLIPS, fromDb(-0.5), 0).clips).toHaveLength(0)
  })

  it('never changes the log it was given', () => {
    const before = clipStep(EMPTY_CLIPS, 1, 10)
    const after = clipStep(before, 1, 5000)
    expect(before.clips).toHaveLength(1)
    expect(after.clips).toHaveLength(2)
  })

  it('reports the clips with their times', () => {
    expect(clipReport([])).toBe('No clipping.')
    expect(clipReport([{ atMs: 3200, peakDb: 0 }])).toBe('Clipped once, at 0:03.')
    expect(clipReport([{ atMs: 19_000, peakDb: 0 }, { atMs: 56_000, peakDb: 0 }])).toBe('Clipped 2 times, at 0:19, 0:56.')
    const many = Array.from({ length: 14 }, (_, i) => ({ atMs: i * 1000, peakDb: 0 }))
    expect(clipReport(many, 3)).toBe('Clipped 14 times, at 0:00, 0:01, 0:02 and 11 more.')
    expect(takeClock(3_725_000)).toBe('1:02:05')
  })
})

describe('hints', () => {
  const feed = (blocks: [number, number][]): { state: HintState; hint: string } => {
    let state = EMPTY_HINT
    let hint = 'none'
    for (const [db, at] of blocks) ({ state, hint } = hintStep(state, db, at))
    return { state, hint }
  }

  it('asks to come closer after a few seconds of quiet speech, with silence between words', () => {
    const blocks: [number, number][] = []
    for (let t = 0; t <= QUIET_HINT_MS; t += 50) blocks.push([t % 500 < 250 ? -30 : -70, t])
    expect(feed(blocks.slice(0, 20)).hint).toBe('none')
    expect(feed(blocks).hint).toBe('quiet')
  })

  it('ends the quiet stretch on speech in the band', () => {
    expect(feed([[-30, 0], [-30, 2000], [-15, 2500], [-30, 3200]]).hint).toBe('none')
  })

  it('asks to back off after repeated red, one hit per burst', () => {
    expect(feed([[-1, 0], [-1, 50], [-1, 100]]).hint).toBe('none')
    expect(feed([[-1, 0], [-15, 500], [-1, 1000], [-15, 1500], [-2, 2000]]).hint).toBe('loud')
    expect(feed([[-1, 0], [-1, 1000], [-1, 12_000]]).hint).toBe('none')
  })
})

describe('the pre-roll level check', () => {
  const speech = (db: number, n = 40): number[] => Array.from({ length: n }, (_, i) => fromDb(db - (i % 10)))

  it('says turn it up below the band, by about how much', () => {
    const check = levelCheck([...speech(-28), ...Array(20).fill(0.0001)])
    expect(check.advice).toBe('up')
    expect(check.byDb).toBeGreaterThanOrEqual(12)
    expect(adviceText(check)).toMatch(/^Turn your input up about \d+ dB/)
  })

  it('says good inside the band', () => {
    const check = levelCheck(speech(-13))
    expect(check.advice).toBe('ok')
    expect(check.peakDb).toBeGreaterThanOrEqual(-18)
    expect(adviceText(check)).toMatch(/^Good/)
  })

  it('says turn it down above the band or after a clip', () => {
    expect(levelCheck(speech(-6)).advice).toBe('down')
    const clipped = levelCheck([...speech(-15), 1])
    expect(clipped).toMatchObject({ advice: 'down', clips: 1 })
    expect(adviceText(clipped)).toMatch(/clipped once/)
    expect(levelCheck([...speech(-15), 1, 1, 0.1, 1]).clips).toBe(2)
  })

  it('says when nothing was heard', () => {
    const check = levelCheck(Array(50).fill(0.0005))
    expect(check.advice).toBe('silent')
    expect(adviceText(check)).toMatch(/Nothing was heard/)
  })
})

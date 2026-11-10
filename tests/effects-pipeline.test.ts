/** The camera pipeline's and the microphone filter's pure parts, and the studio's layout helpers. */
import { describe, expect, it } from 'vitest'
import {
  applyLevels, applyMatrix, autoLevels, columnMajor, filterMatrix, frameStats, FrameTimer, outputSize, personPrior, saturation,
  Segmenter, skinLikelihood,
} from '../web/src/effects-pipeline.js'
import { GATE, gateStep, type GateState } from '../web/src/effects-gate.js'
import { loudness, micConstraints } from '../web/src/effects-audio.js'
import { bubbleVars, DEFAULT_BUBBLE, DEFAULT_PREFS, dropPosition, initials, parsePrefs, SpanClock } from '../web/src/effects-layout.js'

describe('colour filters', () => {
  it('leaves colours alone with None, and Mono makes every channel equal', () => {
    expect(applyMatrix(filterMatrix('none'), [0.2, 0.5, 0.9])).toEqual([0.2, 0.5, 0.9])
    const [r, g, b] = applyMatrix(filterMatrix('mono'), [0.9, 0.2, 0.1])
    expect(r).toBeCloseTo(g, 6)
    expect(g).toBeCloseTo(b, 6)
  })

  it('Vivid spreads channels, Warm leans red over blue, grey stays grey under saturation', () => {
    const spread = (c: number[]) => Math.max(...c) - Math.min(...c)
    expect(spread(applyMatrix(filterMatrix('vivid'), [0.6, 0.4, 0.3]))).toBeGreaterThan(spread([0.6, 0.4, 0.3]))
    const [wr, , wb] = applyMatrix(filterMatrix('warm'), [0.5, 0.5, 0.5])
    expect(wr).toBeGreaterThan(wb)
    const grey = applyMatrix(saturation(1.8), [0.4, 0.4, 0.4])
    for (const v of grey) expect(v).toBeCloseTo(0.4, 6)
    expect(columnMajor([1, 2, 3, 4, 5, 6, 7, 8, 9])).toEqual([1, 4, 7, 2, 5, 8, 3, 6, 9])
  })
})

describe('auto lighting', () => {
  const block = (values: number[]): Uint8Array => {
    const out = new Uint8Array(values.length * 4)
    values.forEach((v, i) => { out.set([v, v, v, 255], i * 4) })
    return out
  }

  it('reads the mean and the 2nd and 98th percentiles of the luma', () => {
    const s = frameStats(block(Array.from({ length: 100 }, (_, i) => i)))
    expect(s.low).toBeCloseTo(1 / 255, 3)
    expect(s.high).toBeCloseTo(97 / 255, 3)
    expect(s.mean).toBeCloseTo(49.5 / 255, 3)
  })

  it('brightens a dark frame toward a mid grey, bounded, and follows gradually', () => {
    const dark = frameStats(block(Array.from({ length: 200 }, (_, i) => 10 + (i % 50))))
    let levels = autoLevels(dark, undefined, 1)
    expect(levels.scale).toBeLessThanOrEqual(2.2)
    expect(levels.gamma).toBeLessThan(1)
    expect(applyLevels(levels, dark.mean)).toBeGreaterThan(dark.mean * 2)
    expect(applyLevels(levels, dark.mean)).toBeLessThan(0.6)
    const step = autoLevels(dark)
    expect(step.scale).toBeGreaterThan(1)
    expect(step.scale).toBeLessThan(levels.scale)
    levels = autoLevels(frameStats(block(Array.from({ length: 256 }, (_, i) => i))), undefined, 1)
    expect(levels.scale).toBeCloseTo(1.04, 1)
  })
})

describe('segmentation', () => {
  it('knows skin tones and where a person usually sits', () => {
    expect(skinLikelihood(0.85, 0.62, 0.5)).toBeGreaterThan(0.5)
    expect(skinLikelihood(0.2, 0.4, 0.9)).toBe(0)
    expect(skinLikelihood(0.5, 0.8, 0.3)).toBe(0)
    expect(personPrior(0.5, 0.35)).toBeGreaterThan(0.9)
    expect(personPrior(0.5, 0.9)).toBeGreaterThan(0.9)
    expect(personPrior(0.03, 0.05)).toBe(0)
    expect(personPrior(0.97, 0.3)).toBe(0)
  })

  it('separates a person-coloured figure from a distinct background within a few frames', () => {
    const w = 160
    const hgt = 90
    const seg = new Segmenter(w, hgt)
    const frame = new Uint8Array(w * hgt * 4)
    for (let j = 0; j < hgt; j += 1) for (let i = 0; i < w; i += 1) {
      const inside = personPrior((i + 0.5) / w, (j + 0.5) / hgt) > 0.5
      frame.set(inside ? [210, 150, 120, 255] : [40, 90, 200, 255], (j * w + i) * 4)
    }
    for (let n = 0; n < 12; n += 1) seg.update(frame)
    const at = (x: number, y: number) => seg.mask[Math.floor(y * hgt) * w + Math.floor(x * w)]!
    expect(at(0.5, 0.35)).toBeGreaterThan(0.9)
    expect(at(0.5, 0.85)).toBeGreaterThan(0.9)
    expect(at(0.06, 0.1)).toBeLessThan(0.1)
    expect(at(0.94, 0.4)).toBeLessThan(0.1)
    // Where the head shape meets the background, the colour decides: a background-coloured pixel inside the prior's
    // soft edge is background.
    expect(seg.bytes.length).toBe(w * hgt)
    expect(seg.frames).toBe(12)
  })
})

describe('pipeline helpers', () => {
  it('keeps the camera size up to the cap, in even numbers', () => {
    expect(outputSize(1920, 1080, 1280)).toEqual({ width: 1280, height: 720 })
    expect(outputSize(641, 481, 1280)).toEqual({ width: 642, height: 482 })
    expect(outputSize(0, 0, 1280)).toEqual({ width: 1280, height: 720 })
  })

  it('summarises frame times', () => {
    const t = new FrameTimer(4)
    for (const ms of [1, 2, 3, 4, 100]) t.add(ms)
    expect(t.summary()).toEqual({ frames: 4, meanMs: 27.25, p95Ms: 100 })
  })
})

describe('the microphone', () => {
  it('opens the gate for speech and closes it to the floor for room noise, without snapping shut', () => {
    let s: GateState = { gain: 1, envelope: -100, hold: 0 }
    for (let i = 0; i < 200; i += 1) s = gateStep(0.0005, s)
    expect(s.gain).toBeCloseTo(Math.pow(10, GATE.floorDb / 20), 2)
    s = gateStep(0.1, s)
    expect(s.gain).toBeGreaterThan(0.5)
    let open = gateStep(0.1, s)
    for (let i = 0; i < 20; i += 1) open = gateStep(0.1, open)
    // A pause between words: the envelope and the hold keep it open for a while, then it eases down.
    let quiet = gateStep(0.0005, open)
    expect(quiet.gain).toBe(open.gain + (1 - open.gain) * GATE.attack)
    let blocks = 1
    while (quiet.gain > 0.99 && blocks < 500) { quiet = gateStep(0.0005, quiet); blocks += 1 }
    expect(blocks).toBeGreaterThan(GATE.holdBlocks)
    const next = gateStep(0.0005, quiet)
    expect(quiet.gain - next.gain).toBeLessThan(0.05)
  })

  it('reads the level as quiet, ok or loud, and asks the browser for its own processing', () => {
    expect(loudness(0.001)).toBe('quiet')
    expect(loudness(0.3)).toBe('ok')
    expect(loudness(0.95)).toBe('loud')
    expect(micConstraints({ noiseSuppression: true, echoCancellation: false, autoGainControl: true, strongNoiseFilter: true }))
      .toEqual({ noiseSuppression: true, echoCancellation: false, autoGainControl: true })
  })
})

describe('the studio layout helpers', () => {
  it('places the bubble with a transform, in percent of the stage and of itself', () => {
    expect(bubbleVars(DEFAULT_BUBBLE)).toEqual({ '--fx-w': '20.000%', '--fx-h': '35.556%', '--fx-tx': '387.500%', '--fx-ty': '168.750%' })
  })

  it('snaps a dragged bubble to a corner near one, and keeps a spot elsewhere', () => {
    expect(dropPosition(990, 550, 1000, 562.5, DEFAULT_BUBBLE)).toEqual({ corner: 'bottom-right' })
    expect(dropPosition(500, 281.25, 1000, 562.5, DEFAULT_BUBBLE)).toEqual({ x: 0.5, y: 0.5 })
  })

  it('makes initials from a name', () => {
    expect(initials('Ada Lovelace')).toBe('AL')
    expect(initials('mara')).toBe('MA')
    expect(initials('  ')).toBe('')
    expect(initials('<script> x')).toBe('X')
  })

  it('records hide and fill spans on the take clock, leaving pauses out', () => {
    let now = 0
    const clock = new SpanClock(() => now)
    clock.set('hidden', true) // before the take: ignored
    clock.start()
    now = 1000; clock.set('hidden', true)
    now = 2000; clock.pause()
    now = 5000; clock.resume()
    now = 6000; clock.set('fill', true) // closes hidden at 3000 on the take clock
    now = 7000
    expect(clock.stop()).toEqual([{ startMs: 1000, endMs: 3000, mode: 'hidden' }, { startMs: 3000, endMs: 4000, mode: 'fill' }])
  })

  it('reads remembered choices defensively', () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS)
    expect(parsePrefs('not json')).toEqual(DEFAULT_PREFS)
    const p = parsePrefs(JSON.stringify({ bubble: { shape: 'portrait', size: 9, position: { corner: 'top-left' }, frame: { style: 'glow', color: '#ABCDEF' } }, filter: 'mono', touchUp: 3, backgroundImage: 'javascript:alert(1)', avatar: { image: 'data:image/png;base64,AAAA' } }))
    expect(p.bubble).toEqual({ shape: 'portrait', size: 3, position: { corner: 'top-left' }, frame: { style: 'glow', color: '#abcdef' } })
    expect(p.filter).toBe('mono')
    expect(p.touchUp).toBe(1)
    expect(p.backgroundImage).toBeUndefined()
    expect(p.avatar.image).toBe('data:image/png;base64,AAAA')
  })
})

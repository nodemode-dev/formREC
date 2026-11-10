import { describe, expect, it } from 'vitest'
import { compareStep, hamming, normalizeText, overall, tileDelta, wordDiff, type StepSample } from '../src/wtdiff/compare.js'
import { clipOf } from '../src/wtdiff/snapshot.js'
import { spliceArgs } from '../src/wtdiff/splice.js'
import type { Fingerprint } from '../src/wtdiff/fingerprint.js'

const fp = (over: Partial<Fingerprint> = {}): Fingerprint => ({
  tag: 'button', role: 'button', name: 'Save', text: 'Save', regionTag: 'form', regionText: 'Name Save Delete', structure: 'form(label(input),p(button,button))',
  box: { x: 100, y: 200, width: 60, height: 30 }, regionBox: { x: 80, y: 120, width: 400, height: 140 }, ...over,
})
const sample = (over: Partial<StepSample> = {}): StepSample => ({ url: 'http://site.test/shop', fp: fp(), hash: '0f0f0f0f0f0f0f0f', tiles: Array(48).fill(100), ...over })
const now = (over: Partial<StepSample> & { found?: boolean; error?: string } = {}) => ({ found: true, ...sample(), ...over })

describe('text that changes by itself is not a change', () => {
  it('turns clocks, dates, relative times and long numbers into a placeholder', () => {
    const a = 'Updated 09:59:58 on 2026-11-10, 3 minutes ago, order 123456789'
    const b = 'Updated 10:00:03 PM on 2026-12-01, 5 hours ago, order 987654321'
    expect(normalizeText(a)).toBe(normalizeText(b))
    expect(normalizeText('Nov 10, 2026 and 10 Nov 2026 and 10/11/2026')).toBe('# and # and #')
    expect(normalizeText('Save   the\n order')).toBe('Save the order')
    expect(normalizeText('Order 5 items')).toBe('Order 5 items')
    expect(normalizeText('Spring shop')).not.toBe(normalizeText('Autumn shop'))
  })

  it('says what words came and went', () => {
    expect(wordDiff('Spring shop opens', 'Autumn shop opens')).toBe('added "Autumn"; removed "Spring"')
  })
})

describe('the picture thresholds', () => {
  it('counts hash bits and colour differences', () => {
    expect(hamming('0000000000000000', '0000000000000007')).toBe(3)
    expect(hamming('ffffffffffffffff', '0000000000000000')).toBe(64)
    expect(hamming('00', '0000000000000000')).toBe(64)
    expect(tileDelta([0, 10, 20], [3, 10, 17])).toBe(2)
    expect(tileDelta([], [])).toBe(255)
  })

  it('keeps the picture the size of the element with a margin, on screen, and bounded', () => {
    expect(clipOf({ x: 100, y: 100, width: 50, height: 20 }, { width: 900, height: 600 })).toEqual({ x: 100, y: 100, width: 50, height: 20 })
    expect(clipOf({ x: -30, y: -30, width: 100, height: 100 }, { width: 900, height: 600 })).toEqual({ x: 0, y: 0, width: 70, height: 70 })
    expect(clipOf({ x: 0, y: 0, width: 5000, height: 5000 }, { width: 900, height: 600 })).toEqual({ x: 0, y: 0, width: 800, height: 500 })
    expect(clipOf({ x: 3000, y: 3000, width: 50, height: 50 }, { width: 900, height: 600 })).toEqual({ x: 0, y: 0, width: 800, height: 500 })
  })
})

describe('one step, then and now', () => {
  it('is the same through anti-aliasing, a few bits of a ticking digit, a clock in the text and a box that moved a little', () => {
    const d = compareStep('save', sample({ fp: fp({ regionText: 'Name 09:59:58 Save' }) }), now({
      hash: '0f0f0f0f0f0f0f07', tiles: Array(48).fill(104), fp: fp({ regionText: 'Name 10:00:03 Save', box: { x: 105, y: 204, width: 62, height: 30 } }),
    }))
    expect(d).toMatchObject({ status: 'same', reasons: [], distance: 1 })
  })

  it('names what changed: text, layout, appearance, page', () => {
    expect(compareStep('s', sample(), now({ fp: fp({ text: 'Save order', name: 'Save order' }) }))).toMatchObject({ status: 'changed', reasons: ['text'] })
    const moved = compareStep('s', sample(), now({ fp: fp({ box: { x: 100, y: 260, width: 60, height: 30 } }) }))
    expect(moved).toMatchObject({ status: 'changed', reasons: ['layout'] })
    expect(moved.details.join(' ')).toMatch(/moved 0 px across and 60 px down/)
    expect(compareStep('s', sample(), now({ fp: fp({ box: { x: 100, y: 200, width: 120, height: 30 } }) })).details.join(' ')).toMatch(/resized from 60x30 to 120x30/)
    expect(compareStep('s', sample(), now({ hash: 'ffffffffffffffff' }))).toMatchObject({ status: 'changed', reasons: ['appearance'], distance: 32 })
    expect(compareStep('s', sample(), now({ tiles: Array(48).fill(160) }))).toMatchObject({ status: 'changed', reasons: ['appearance'] })
    expect(compareStep('s', sample(), now({ url: 'http://site.test/checkout' }))).toMatchObject({ status: 'changed', reasons: ['page'] })
    expect(compareStep('s', sample(), now({ url: 'http://site.test/shop/' })).status).toBe('same')
  })

  it('judges a step about the whole page by the page, and a step about an element by the element', () => {
    const page = (text: string, structure: string) => fp({ tag: 'body', role: '', name: '', text, regionTag: 'body', regionText: text, structure })
    const before = sample({ fp: page('Shop Save Delete', 'body(main(form(button,button)))') })
    expect(compareStep('p', before, now({ fp: page('Shop Save', 'body(main(form(button)))') }))).toMatchObject({ status: 'changed', reasons: ['text', 'layout'] })
    // The neighbour's button went: this step's button is the same.
    expect(compareStep('s', sample(), now({ fp: fp({ regionText: 'Name Save', structure: 'form(label(input),p(button))' }) })).status).toBe('same')
  })

  it('is broken when the target is gone or the step failed, and changed when there is nothing to compare with', () => {
    expect(compareStep('s', sample(), { url: '', found: false })).toMatchObject({ status: 'broken', reasons: ['target-missing'] })
    expect(compareStep('s', sample(), { url: '', found: true, error: 'Timeout 10000ms exceeded' })).toMatchObject({ status: 'broken', reasons: ['action-failed'] })
    expect(compareStep('s', undefined, now())).toMatchObject({ status: 'changed', reasons: ['new-step'] })
  })

  it('summarises a walkthrough: broken beats stale beats fresh', () => {
    expect(overall([{ status: 'same' }, { status: 'same' }])).toBe('fresh')
    expect(overall([{ status: 'same' }, { status: 'changed' }])).toBe('stale')
    expect(overall([{ status: 'changed' }, { status: 'broken' }])).toBe('broken')
  })
})

describe('joining video', () => {
  it('cuts the old video where the kept steps are and puts the new segments between', () => {
    const args = spliceArgs({ old: '/r/video.webm', out: '/r/video.new.webm', width: 900, height: 600, fps: 10, pieces: [
      { kind: 'old', fromMs: 0, toMs: 2500 }, { kind: 'new', file: '/tmp/a.webm' }, { kind: 'old', fromMs: 4000, toMs: 6000 },
    ] })
    const graph = args[args.indexOf('-filter_complex') + 1]!
    expect(args.filter((a) => a === '-i')).toHaveLength(2)
    expect(graph).toContain('[0:v]split=2[o0][o1]')
    expect(graph).toContain('[o0]trim=start=0.000:end=2.500')
    expect(graph).toContain('[1:v]setpts=PTS-STARTPTS')
    expect(graph).toContain('[o1]trim=start=4.000:end=6.000')
    expect(graph).toContain('[v0][v1][v2]concat=n=3:v=1:a=0[out]')
    expect(args.at(-1)).toBe('/r/video.new.webm')
  })
})

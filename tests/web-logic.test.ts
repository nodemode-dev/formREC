/** The parts of the browser client that need no browser. */
import { describe, expect, it } from 'vitest'
import { newestCalls } from '../web/src/rtc.js'
import { peak, toBar } from '../web/src/meter.js'
import { sortRecordings } from '../web/src/library.js'
import { length } from '../web/src/view-kit.js'
import type { Recording } from '../web/src/api.js'

describe('newestCalls', () => {
  it('keeps only messages from each sender\'s newest offer on', () => {
    const batch = [
      { n: 1, from: 'a', data: { type: 'offer', call: 'old' } },
      { n: 2, from: 'a', data: { type: 'candidate', call: 'old' } },
      { n: 3, from: 'b', data: { type: 'candidate', call: 'x' } },
      { n: 4, from: 'a', data: { type: 'offer', call: 'new' } },
      { n: 5, from: 'a', data: { type: 'candidate', call: 'new' } },
    ]
    expect(newestCalls(batch).map((s) => s.n)).toEqual([3, 4, 5])
    expect(newestCalls([])).toEqual([])
  })
})

describe('the studio meter', () => {
  it('reads the peak of a block and maps it onto a -60..0 dB bar', () => {
    expect(peak(new Float32Array([0, -0.5, 0.25]))).toBe(0.5)
    expect(peak(new Float32Array([2]))).toBe(1)
    expect(toBar(0)).toBe(0)
    expect(toBar(1)).toBe(1)
    expect(toBar(0.001)).toBeCloseTo(0, 5)
    expect(toBar(0.1)).toBeCloseTo(2 / 3, 5)
  })
})

describe('the library and player helpers', () => {
  it('sorts recordings by date without changing the list it was given', () => {
    const list = [
      { id: 'b', createdAt: '2026-11-02T10:00:00Z' },
      { id: 'a', createdAt: '2026-11-01T10:00:00Z' },
      { id: 'c', createdAt: '2026-11-03T10:00:00Z' },
    ] as unknown as Recording[]
    expect(sortRecordings(list, 'newest').map((r) => r.id)).toEqual(['c', 'b', 'a'])
    expect(sortRecordings(list, 'oldest').map((r) => r.id)).toEqual(['a', 'b', 'c'])
    expect(list.map((r) => r.id)).toEqual(['b', 'a', 'c'])
  })

  it('writes lengths as people read them', () => {
    expect(length(0)).toBe('0:00')
    expect(length(65_400)).toBe('1:05')
    expect(length(3_725_000)).toBe('1:02:05')
    expect(length(-5)).toBe('0:00')
  })
})

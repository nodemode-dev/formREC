/** The parts of the browser client that need no browser. */
import { describe, expect, it } from 'vitest'
import { newestCalls } from '../web/src/rtc.js'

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

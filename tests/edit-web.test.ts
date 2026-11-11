/** The editor's browser logic that needs no browser: playing an edit by skipping cut spans, and mapping time. */
import { describe, expect, it } from 'vitest'
import { clockMs, follow, kept, starts, toEdited, toSource, total, type Segment } from '../web/src/edit-logic.js'

const self = (startMs: number, endMs: number): Segment => ({ source: 'self', startMs, endMs })
const segs: Segment[] = [self(0, 2000), { source: 'recording', recordingId: 'x', startMs: 0, endMs: 1000 }, self(4000, 6000)]

describe('edited playback', () => {
  it('jumps over a cut, skips clips it cannot play, and ends after the last kept span', () => {
    expect(follow(segs, 0, 1000)).toEqual({ index: 0 })
    expect(follow(segs, 0, 1990)).toEqual({ index: 2, seekTo: 4000 })
    expect(follow(segs, 2, 5990)).toEqual({ index: 2, end: true })
    // A seek into a cut span moves on to the next kept one; a seek inside one is followed.
    expect(follow(segs, -1, 3000)).toEqual({ index: 2, seekTo: 4000 })
    expect(follow(segs, 0, 4500)).toEqual({ index: 2 })
    expect(follow(segs, -1, 7000)).toEqual({ index: -1, end: true })
  })

  it('maps between the edited timeline and the recording', () => {
    expect(total(segs)).toBe(5000)
    expect(starts(segs)).toEqual([0, 2000, 3000])
    expect(toSource(segs, 3500)).toEqual({ index: 2, ms: 4500 })
    expect(toSource(segs, 2500)).toEqual({ index: 1, ms: undefined })
    expect(toEdited(segs, 4500)).toBe(3500)
    expect(toEdited(segs, 3000)).toBeUndefined()
    expect(kept(segs, 2500, 3500)).toBe(false)
    expect(kept(segs, 100, 300)).toBe(true)
    expect(clockMs(61_250)).toBe('1:01.3')
  })
})

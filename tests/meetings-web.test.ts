/** The meetings client's logic that needs no DOM: grouping, the stop rule for a take, hash helpers. */
import { describe, expect, it } from 'vitest'
import { groupMeetings, isMeetingLayout, meetingIdOfHash, runActive, shouldStop } from '../web/src/meetings-logic.js'
import type { MeetingRow } from '../web/src/meetings-api.js'

const row = (id: string, start: string): MeetingRow => ({ id: `m-${id.padStart(16, '0')}`, title: id, start, end: start, allDay: false, source: 'ics', record: '#', marked: false, why: 'none' })

describe('meetings client logic', () => {
  it('groups today and coming up soonest first, and the last 30 days newest first', () => {
    const now = new Date(2026, 10, 10, 12, 0)
    const at = (d: number, h: number) => new Date(2026, 10, d, h, 0).toISOString()
    const g = groupMeetings([row('a', at(10, 15)), row('b', at(8, 9)), row('c', at(12, 9)), row('d', at(10, 9)), row('e', at(1, 9))], now)
    expect(g.today.map((m) => m.title)).toEqual(['d', 'a'])
    expect(g.upcoming.map((m) => m.title)).toEqual(['c'])
    expect(g.earlier.map((m) => m.title)).toEqual(['b', 'e'])
  })

  it('stops a take when the meeting window closes for two checks, or the calendar end has passed', () => {
    const end = '2026-11-10T10:30:00Z'
    const t = (m: number) => Date.parse('2026-11-10T10:00:00Z') + m * 60_000
    let s = { seen: false, missing: 0 }
    let v = shouldStop(s, { appOpen: true, windows: true, endIso: end, nowMs: t(5) })
    expect(v.stop).toBe(false)
    s = v
    v = shouldStop(s, { appOpen: false, windows: true, endIso: end, nowMs: t(6) })
    expect(v.stop).toBe(false)
    v = shouldStop(v, { appOpen: false, windows: true, endIso: end, nowMs: t(7) })
    expect(v).toMatchObject({ stop: true, why: 'the meeting window closed' })
    // Without a window list, only the calendar decides, with ten minutes of grace.
    expect(shouldStop({ seen: false, missing: 0 }, { appOpen: false, windows: false, endIso: end, nowMs: t(35) }).stop).toBe(false)
    expect(shouldStop({ seen: false, missing: 0 }, { appOpen: false, windows: false, endIso: end, nowMs: t(41) })).toMatchObject({ stop: true, why: 'the meeting ended' })
  })

  it('reads the hash', () => {
    expect(isMeetingLayout('#/record/meeting?meeting=m-0123456789abcdef')).toBe(true)
    expect(isMeetingLayout('#/record/canvas')).toBe(false)
    expect(meetingIdOfHash('#/record/meeting?meeting=m-0123456789abcdef')).toBe('m-0123456789abcdef')
    expect(meetingIdOfHash('#/record/meeting')).toBeUndefined()
    expect(runActive({ state: 'waiting' })).toBe(true)
    expect(runActive({ state: 'saved' })).toBe(false)
  })
})

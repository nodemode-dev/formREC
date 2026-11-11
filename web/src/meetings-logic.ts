/** The meetings client's logic that needs no DOM (tested in tests/meetings-web.test.ts). */
import type { MeetingRow, Run } from './meetings-api.js'

export const RUN_LABELS: Record<string, string> = {
  joining: 'Joining', waiting: 'Waiting to be let in', recording: 'Recording', leaving: 'Leaving', saved: 'Saved', failed: 'Did not finish', stopped: 'Stopped',
}

export const runActive = (r: Pick<Run, 'state'>): boolean => !['saved', 'failed', 'stopped'].includes(r.state)

export interface Groups { today: MeetingRow[]; upcoming: MeetingRow[]; earlier: MeetingRow[] }

/** Today and what is coming, soonest first; then the last 30 days, newest first. A meeting that is over today is in Today. */
export function groupMeetings(list: readonly MeetingRow[], now: Date): Groups {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const endOfDay = startOfDay + 86_400_000
  const out: Groups = { today: [], upcoming: [], earlier: [] }
  for (const m of [...list].sort((a, b) => a.start.localeCompare(b.start))) {
    const s = new Date(m.start).getTime()
    if (s >= startOfDay && s < endOfDay) out.today.push(m)
    else if (s >= endOfDay) out.upcoming.push(m)
    else out.earlier.unshift(m)
  }
  return out
}

/** Whether to stop a take of a meeting: its app was open and has been gone for two checks, or the calendar end passed by `graceMs`. */
export function shouldStop(state: { seen: boolean; missing: number }, now: { appOpen: boolean; windows: boolean; endIso?: string; nowMs: number }, graceMs = 10 * 60_000): { stop: boolean; seen: boolean; missing: number; why?: string } {
  const seen = state.seen || now.appOpen
  const missing = now.appOpen ? 0 : state.missing + 1
  if (now.windows && seen && missing >= 2) return { stop: true, seen, missing, why: 'the meeting window closed' }
  if (!now.windows && !seen && now.endIso && now.nowMs > new Date(now.endIso).getTime() + graceMs) return { stop: true, seen, missing, why: 'the meeting ended' }
  if (now.windows && !seen && now.endIso && now.nowMs > new Date(now.endIso).getTime() + graceMs) return { stop: true, seen, missing, why: 'the meeting ended' }
  return { stop: false, seen, missing }
}

export function meetingIdOfHash(hash: string): string | undefined {
  return /[?&]meeting=(m-[a-f0-9]{16})/.exec(hash)?.[1]
}

export const isMeetingLayout = (hash: string): boolean => /^#\/record\/meeting(\?|$)/.test(hash)

export function sourceLabel(s: MeetingRow['source']): string {
  return s === 'google' ? 'Google Calendar' : s === 'microsoft' ? 'Microsoft calendar' : 'Calendar link'
}

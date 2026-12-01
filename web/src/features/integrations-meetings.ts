/**
 * Meeting reminders. The #/meetings view itself is the meetings feature's (web/src/meetings-view.ts); what stays here is
 * what the reminders and the view share: how soon a meeting starts, which reminders are due, and the background
 * reminder: shortly before a meeting from any connected calendar starts it shows a system notification (when the person
 * allowed them) that opens the Meeting mode.
 */
import { meetings } from '../meetings-api.js'
import type { Meeting } from './integrations-api.js'

/** "in 5 min", "now", "in 2 h": how soon a meeting starts. Pure, for tests. */
export function soon(startIso: string, endIso: string, now = Date.now()): string {
  const start = new Date(startIso).getTime()
  if (now >= start && now < new Date(endIso).getTime()) return 'now'
  const min = Math.round((start - now) / 60_000)
  if (min < 60) return `in ${Math.max(0, min)} min`
  if (min < 24 * 60) return `in ${Math.round(min / 60)} h`
  return `in ${Math.round(min / 1440)} d`
}

/** The meetings a reminder is due for: starting within `minutes`, not started more than a minute ago, not yet told. */
export function due(list: Meeting[], minutes: number, told: Set<string>, now = Date.now()): Meeting[] {
  return list.filter((m) => {
    if (m.allDay || told.has(m.id)) return false
    const start = new Date(m.start).getTime()
    return start - now <= minutes * 60_000 && now - start <= 60_000
  })
}

const told = new Set<string>()

/** The background reminder: once a minute, while a calendar is connected and notifications are allowed. */
export function startReminders(): void {
  let connected = true
  const check = async () => {
    if (!connected || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const data = await meetings.view().catch(() => undefined)
    if (!data) return
    connected = data.sources.length > 0
    for (const m of due(data.meetings, data.remindMinutes, told)) {
      told.add(m.id)
      const n = new Notification(`${m.title} ${soon(m.start, m.end)}`, { body: 'Open FormREC to record it.', tag: `formrec-${m.id}` })
      n.onclick = () => { window.focus(); location.hash = m.record; n.close() }
    }
  }
  setInterval(() => void check(), 60_000)
  setTimeout(() => void check(), 5_000)
}

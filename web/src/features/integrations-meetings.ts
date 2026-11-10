/**
 * #/meetings: the coming week's meetings from the connected calendar, each with its join link and a Record button
 * that opens the studio's Meeting mode for it (#/record?mode=audio&meeting=<id>). The view waits for the list
 * before it is drawn, so it appears whole. A reminder runs in the background on every view: shortly before a meeting
 * starts it shows a system notification (when the person allowed them) that opens the Meeting mode.
 */
import { h, safeHref } from '../dom.js'
import { icon } from '../view-kit.js'
import { integrations, setText, type Meeting, type Meetings } from './integrations-api.js'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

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

function item(m: Meeting): HTMLElement {
  const join = safeHref(m.joinUrl)
  return h('li', { class: 'ig-meeting', 'data-ig-meeting': m.id },
    h('div', { class: 'ig-meeting-when' }, h('strong', {}, m.allDay ? 'All day' : time(m.start)), h('span', {}, day(m.start))),
    h('div', { class: 'ig-meeting-main' },
      h('strong', { class: 'ig-meeting-title' }, m.title),
      h('span', { class: 'ig-meeting-meta' }, [m.organizer, m.location].filter(Boolean).join('  ') || ' '),
      h('span', { class: 'ig-meeting-soon', 'data-ig-meeting-soon': m.id }, soon(m.start, m.end))),
    h('div', { class: 'ig-meeting-actions' },
      join ? h('a', { class: 'rv-btn', href: join, target: '_blank', rel: 'noopener noreferrer', 'data-ig-join': m.id }, icon('external', 14), h('span', { class: 'rv-label' }, 'Join')) : null,
      h('a', { class: 'rv-btn rv-cta', href: m.record, 'data-ig-record': m.id }, icon('record', 14), h('span', { class: 'rv-label' }, 'Record'))))
}

export async function meetingsView(): Promise<HTMLElement> {
  let data: Meetings
  try {
    data = await integrations.meetings()
  } catch (error) {
    data = { connected: false, meetings: [], remindMinutes: 2, error: (error as Error).message }
  }
  const allowed = typeof Notification !== 'undefined' && Notification.permission === 'granted'
  const remind = h('button', { type: 'button', class: 'rv-btn', 'data-ig-remind': '', disabled: allowed || typeof Notification === 'undefined' }, icon('clock', 14),
    h('span', { class: 'rv-label' }, allowed ? `Reminders on (${data.remindMinutes} min before)` : 'Turn on reminders'))
  remind.addEventListener('click', () => {
    void Notification.requestPermission().then((p) => {
      setText(remind.querySelector('.rv-label'), p === 'granted' ? `Reminders on (${data.remindMinutes} min before)` : 'Reminders are blocked in this browser')
      if (p === 'granted') remind.setAttribute('disabled', '')
    })
  })
  const note = !data.connected
    ? 'No calendar is connected. Add an iCalendar link or an .ics file in Settings, Integrations, Calendar.'
    : data.error ? `The calendar could not be read: ${data.error}` : data.meetings.length === 0 ? 'Nothing in the next week.' : `${data.meetings.length} meetings in the next week. Record one on this computer; nothing joins the call for you.`
  const list = h('ol', { class: 'ig-meetings', 'data-ig-meetings': '' }, ...data.meetings.map(item))
  const view = h('section', { class: 'rv ig-meetings-view', 'data-view': 'meetings' },
    h('header', { class: 'rv-viewhead' },
      h('div', {}, h('h1', {}, 'Meetings'), h('p', { class: 'rv-sub', 'data-ig-meetings-note': '' }, note)),
      h('div', { class: 'rv-actions' }, remind, h('a', { class: 'rv-btn', href: '#/', 'data-settings-open': 'integrations' }, icon('editor', 14), h('span', { class: 'rv-label' }, 'Calendar settings')))),
    list)
  // "in 5 min" stays true while the view is open: text only.
  const timer = setInterval(() => {
    for (const m of data.meetings) setText(view.querySelector(`[data-ig-meeting-soon="${m.id}"]`), soon(m.start, m.end))
  }, 30_000)
  window.addEventListener('formrec:leave', () => clearInterval(timer), { once: true })
  return view
}

const told = new Set<string>()

/** The background reminder: once a minute, while a calendar is connected and notifications are allowed. */
export function startReminders(): void {
  let connected = true
  const check = async () => {
    if (!connected || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const data = await integrations.meetings().catch(() => undefined)
    if (!data) return
    connected = data.connected
    for (const m of due(data.meetings, data.remindMinutes, told)) {
      told.add(m.id)
      const n = new Notification(`${m.title} ${soon(m.start, m.end)}`, { body: 'Open FormRec to record it.', tag: `formrec-${m.id}` })
      n.onclick = () => { window.focus(); location.hash = m.record; n.close() }
    }
  }
  setInterval(() => void check(), 60_000)
  setTimeout(() => void check(), 5_000)
}

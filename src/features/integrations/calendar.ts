/**
 * Meetings from a calendar (R1-46, R1-47, R4-75): FormRec reads an iCalendar feed (the "secret address in iCal
 * format" Google Calendar and Outlook give, a webcal:// link, or an .ics file on this computer) and lists what is
 * coming. Loom sends a bot into the call; FormRec records on this computer instead: each meeting links to the studio's
 * Meeting mode (#/record?mode=audio&meeting=<id>), and the client reminds the person shortly before it starts.
 *
 * The parser handles what calendar exports contain: folded lines, escaped text, UTC (Z), floating and TZID times
 * (TZID times are read in this computer's zone, which is right for a person's own calendar), all-day dates, and
 * DAILY and WEEKLY RRULEs with COUNT, UNTIL, INTERVAL and BYDAY, expanded inside the window. Other rules show only
 * their first occurrence. Cancelled events and EXDATEs are left out.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { send } from './outgoing.js'

export interface Meeting {
  id: string
  uid: string
  title: string
  start: string
  end: string
  allDay: boolean
  location?: string
  /** A Zoom, Meet, Teams, Webex or other http(s) meeting link found in the event. */
  joinUrl?: string
  organizer?: string
  /** Attendee email addresses (lower case), when the calendar lists them: what the meetings feature's rules read. */
  attendees?: string[]
  /** The studio's Meeting mode for this meeting. */
  record: string
}

interface RawEvent {
  props: Map<string, { value: string; params: Record<string, string> }[]>
}

export function unfold(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n')
}

function unescape(v: string): string {
  return v.replace(/\\([\\;,nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c))
}

function parseLine(line: string): { name: string; params: Record<string, string>; value: string } | undefined {
  let inQuote = false
  let colon = -1
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') inQuote = !inQuote
    else if (line[i] === ':' && !inQuote) { colon = i; break }
  }
  if (colon < 0) return undefined
  const [name = '', ...rest] = line.slice(0, colon).split(';')
  const params: Record<string, string> = {}
  for (const p of rest) {
    const eq = p.indexOf('=')
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '')
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) }
}

export function parseEvents(text: string): RawEvent[] {
  const events: RawEvent[] = []
  let current: RawEvent | undefined
  let depth = 0
  for (const line of unfold(text)) {
    const p = parseLine(line)
    if (!p) continue
    if (p.name === 'BEGIN') {
      if (p.value.toUpperCase() === 'VEVENT') { current = { props: new Map() }; depth = 0 }
      else if (current) depth++
      continue
    }
    if (p.name === 'END') {
      if (p.value.toUpperCase() === 'VEVENT' && current) { events.push(current); current = undefined }
      else if (current) depth--
      continue
    }
    if (current && depth === 0) {
      const list = current.props.get(p.name) ?? []
      list.push({ value: p.value, params: p.params })
      current.props.set(p.name, list)
    }
  }
  return events
}

/** An iCalendar DATE or DATE-TIME as a Date; `allDay` for VALUE=DATE. */
export function parseTime(value: string, params: Record<string, string> = {}): { date: Date; allDay: boolean } | undefined {
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(value)
  if (d || params['VALUE'] === 'DATE') {
    const m = d ?? /^(\d{4})(\d{2})(\d{2})/.exec(value)
    if (!m) return undefined
    return { date: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])), allDay: true }
  }
  const t = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value)
  if (!t) return undefined
  const [y, mo, da, hh, mi, ss] = t.slice(1, 7).map(Number) as [number, number, number, number, number, number]
  const date = t[7] === 'Z' ? new Date(Date.UTC(y, mo - 1, da, hh, mi, ss)) : new Date(y, mo - 1, da, hh, mi, ss)
  return { date, allDay: false }
}

const JOIN = /https:\/\/[^\s<>"']*(zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|meet\.jit\.si|around\.co|gotomeeting\.com)[^\s<>"']*/i
const ANY_HTTPS = /https:\/\/[^\s<>"']+/i

export function joinUrlOf(...texts: (string | undefined)[]): string | undefined {
  for (const t of texts) {
    const m = t ? JOIN.exec(t) : null
    if (m) return m[0].replace(/[).,;]+$/, '')
  }
  for (const t of texts) {
    const m = t ? ANY_HTTPS.exec(t) : null
    if (m) return m[0].replace(/[).,;]+$/, '')
  }
  return undefined
}

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** Occurrence starts of an event inside [from, to), at most 200. */
export function occurrences(start: Date, rrule: string | undefined, exdates: Set<number>, from: Date, to: Date): Date[] {
  const out: Date[] = []
  const push = (d: Date) => { if (!exdates.has(d.getTime()) && d >= from && d < to) out.push(d) }
  if (!rrule) { push(start); return out }
  const rule = Object.fromEntries(rrule.split(';').map((p) => p.split('=') as [string, string]))
  const freq = rule['FREQ']
  const interval = Math.max(1, Number(rule['INTERVAL'] ?? 1) || 1)
  const count = rule['COUNT'] ? Number(rule['COUNT']) : Infinity
  const until = rule['UNTIL'] ? parseTime(rule['UNTIL'])?.date : undefined
  if (freq !== 'DAILY' && freq !== 'WEEKLY') { push(start); return out }
  const byday = freq === 'WEEKLY' && rule['BYDAY'] ? rule['BYDAY'].split(',').map((d) => DAYS.indexOf(d.slice(-2))).filter((d) => d >= 0) : [start.getDay()]
  let n = 0
  for (let step = 0; step < 5000 && out.length < 200; step++) {
    const base = new Date(start)
    if (freq === 'DAILY') {
      base.setDate(start.getDate() + step * interval)
      if ((until && base > until) || n >= count || base >= to) break
      n++
      push(base)
      continue
    }
    // WEEKLY: each week of the interval, every BYDAY in order, from the week of the start.
    const weekStart = new Date(start)
    weekStart.setDate(start.getDate() - start.getDay() + step * 7 * interval)
    let stop = false
    for (const day of [...byday].sort()) {
      const d = new Date(weekStart)
      d.setDate(weekStart.getDate() + day)
      d.setHours(start.getHours(), start.getMinutes(), start.getSeconds(), 0)
      if (d < start) continue
      if ((until && d > until) || n >= count || d >= to) { stop = true; break }
      n++
      push(d)
    }
    if (stop) break
  }
  return out
}

export function meetingsFrom(text: string, from: Date, to: Date): Meeting[] {
  const out: Meeting[] = []
  for (const ev of parseEvents(text)) {
    const one = (name: string) => ev.props.get(name)?.[0]
    if (one('STATUS')?.value.toUpperCase() === 'CANCELLED') continue
    const dtstart = one('DTSTART')
    const start = dtstart && parseTime(dtstart.value, dtstart.params)
    if (!start) continue
    const dtend = one('DTEND')
    const end = dtend ? parseTime(dtend.value, dtend.params) : undefined
    const lengthMs = end ? Math.max(0, end.date.getTime() - start.date.getTime()) : (start.allDay ? 86_400_000 : 30 * 60_000)
    const exdates = new Set<number>()
    for (const ex of ev.props.get('EXDATE') ?? []) for (const v of ex.value.split(',')) { const t = parseTime(v, ex.params); if (t) exdates.add(t.date.getTime()) }
    const uid = one('UID')?.value ?? `${dtstart.value}-${one('SUMMARY')?.value ?? ''}`
    const title = unescape(one('SUMMARY')?.value ?? 'Meeting').slice(0, 300)
    const location = one('LOCATION') ? unescape(one('LOCATION')!.value).slice(0, 500) : undefined
    const description = one('DESCRIPTION') ? unescape(one('DESCRIPTION')!.value) : undefined
    const joinUrl = joinUrlOf(one('URL')?.value, location, one('X-GOOGLE-CONFERENCE')?.value, description)
    const organizer = one('ORGANIZER')?.params['CN'] ?? one('ORGANIZER')?.value.replace(/^mailto:/i, '')
    const people = [...(ev.props.get('ATTENDEE') ?? []), ...(ev.props.get('ORGANIZER') ?? [])]
      .map((a) => a.value.replace(/^mailto:/i, '').trim().toLowerCase())
      .filter((a) => a.includes('@'))
    const attendees = people.length ? [...new Set(people)].slice(0, 200) : undefined
    for (const at of occurrences(start.date, one('RRULE')?.value, exdates, new Date(from.getTime() - lengthMs), to)) {
      const id = `m-${createHash('sha256').update(`${uid}|${at.getTime()}`).digest('hex').slice(0, 16)}`
      out.push({
        id, uid, title, start: at.toISOString(), end: new Date(at.getTime() + lengthMs).toISOString(), allDay: start.allDay,
        location, joinUrl, organizer: organizer?.slice(0, 200), attendees,
        // The studio's Meeting layout (web/src/features/studio.ts studio-layout route), carrying which meeting it is.
        record: `#/record/meeting?meeting=${id}`,
      })
    }
  }
  return out.filter((m) => new Date(m.end) > from).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 200)
}

export const ICS_LIMIT = 5 * 1024 * 1024

/** Read the calendar the person connected: a link (webcal:// is read as https://) or an .ics file. */
export async function readCalendar(source: { url?: string; file?: string }): Promise<string> {
  if (source.url) {
    const url = source.url.replace(/^webcal:/i, 'https:')
    const reply = await send({ url, headers: { Accept: 'text/calendar' }, timeoutMs: 15_000 })
    if (!reply.ok) throw new Error(`the calendar answered ${reply.status}`)
    if (!/BEGIN:VCALENDAR/.test(reply.text)) throw new Error('that link did not return a calendar (iCalendar)')
    return reply.text
  }
  if (source.file) {
    const file = path.resolve(source.file)
    if (!/\.ics$/i.test(file)) throw new Error('the calendar file must be an .ics file')
    const info = await stat(file)
    if (!info.isFile() || info.size > ICS_LIMIT) throw new Error('the calendar file is not a file or is too large')
    const text = await readFile(file, 'utf8')
    if (!/BEGIN:VCALENDAR/.test(text)) throw new Error('that file is not a calendar (iCalendar)')
    return text
  }
  throw new Error('no calendar connected')
}

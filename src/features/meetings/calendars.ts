/**
 * The calendars Meetings reads, as one list of meetings from yesterday's month to next week:
 * - the iCalendar link or file already connected in Settings, Integrations (integrations/calendar.ts);
 * - Google Calendar: GET {api}/calendars/primary/events?timeMin&timeMax&singleEvents=true&orderBy=startTime&maxResults=250
 *   (https://developers.google.com/workspace/calendar/api/v3/reference/events/list), scope calendar.readonly;
 * - Microsoft Graph: GET {api}/me/calendar/calendarView?startDateTime&endDateTime&$top&$select with
 *   `Prefer: outlook.timezone="UTC"` and @odata.nextLink paging
 *   (https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview), permission Calendars.Read.
 * Each source fails on its own: the others still list, and the failure is reported by name.
 */
import { createHash } from 'node:crypto'
import { joinUrlOf, meetingsFrom, readCalendar, type Meeting } from '../integrations/calendar.js'
import { readConnections, service } from '../integrations/connections.js'
import { sendOk } from '../integrations/outgoing.js'
import { accessToken, endpointsFor } from './oauth.js'
import { readAccounts, type Provider } from './settings.js'

export type Source = 'ics' | Provider

export interface CalendarMeeting extends Meeting {
  source: Source
  /** The owner's own address in this event, when the calendar says which attendee is the owner. */
  self?: string
  /** The owner declined it. */
  declined?: boolean
}

export const PAST_DAYS = 30
export const FUTURE_DAYS = 7
const MAX_PAGES = 10

export function meetingId(source: string, id: string, startIso: string): string {
  return `m-${createHash('sha256').update(`${source}|${id}|${startIso}`).digest('hex').slice(0, 16)}`
}

function record(id: string): string {
  return `#/record/meeting?meeting=${id}`
}

const clip = (s: string | undefined, n: number): string | undefined => (s ? s.slice(0, n) : undefined)

// --- Google ---

interface GoogleEvent {
  id?: string
  status?: string
  summary?: string
  description?: string
  location?: string
  hangoutLink?: string
  start?: { date?: string; dateTime?: string }
  end?: { date?: string; dateTime?: string }
  organizer?: { email?: string; displayName?: string; self?: boolean }
  attendees?: { email?: string; self?: boolean; resource?: boolean; responseStatus?: string }[]
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] }
}

const dateOnly = (d: string): Date => {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number]
  return new Date(y, m - 1, day)
}

export function fromGoogle(ev: GoogleEvent): CalendarMeeting | undefined {
  if (!ev.id || ev.status === 'cancelled') return undefined
  const allDay = Boolean(ev.start?.date && !ev.start.dateTime)
  const start = allDay ? dateOnly(ev.start!.date!) : ev.start?.dateTime ? new Date(ev.start.dateTime) : undefined
  const end = allDay ? (ev.end?.date ? dateOnly(ev.end.date) : undefined) : ev.end?.dateTime ? new Date(ev.end.dateTime) : undefined
  if (!start || Number.isNaN(start.getTime())) return undefined
  const stop = end && !Number.isNaN(end.getTime()) ? end : new Date(start.getTime() + 30 * 60_000)
  const video = ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video' && e.uri?.startsWith('https:'))?.uri
  const joinUrl = ev.hangoutLink ?? video ?? joinUrlOf(ev.location, ev.description)
  const people = (ev.attendees ?? []).filter((a) => a.email && !a.resource).map((a) => a.email!.toLowerCase())
  if (ev.organizer?.email) people.push(ev.organizer.email.toLowerCase())
  const me = ev.attendees?.find((a) => a.self)
  const id = meetingId('google', ev.id, start.toISOString())
  return {
    id, uid: ev.id, title: clip(ev.summary, 300) ?? 'Meeting', start: start.toISOString(), end: stop.toISOString(), allDay,
    location: clip(ev.location, 500), joinUrl, organizer: clip(ev.organizer?.displayName ?? ev.organizer?.email, 200),
    attendees: people.length ? [...new Set(people)].slice(0, 200) : undefined, record: record(id), source: 'google',
    self: me?.email?.toLowerCase() ?? (ev.organizer?.self ? ev.organizer.email?.toLowerCase() : undefined), declined: me?.responseStatus === 'declined',
  }
}

export async function googleMeetings(dataDir: string, from: Date, to: Date): Promise<CalendarMeeting[]> {
  const token = await accessToken(dataDir, 'google')
  const { api } = await endpointsFor(dataDir, 'google')
  const out: CalendarMeeting[] = []
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250', ...(pageToken ? { pageToken } : {}) })
    const reply = await sendOk('Google Calendar', { url: `${api}/calendars/primary/events?${q}`, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
    const body = reply.json as { items?: GoogleEvent[]; nextPageToken?: string } | undefined
    for (const ev of body?.items ?? []) { const m = fromGoogle(ev); if (m) out.push(m) }
    pageToken = body?.nextPageToken
    if (!pageToken) break
  }
  return out
}

// --- Microsoft Graph ---

interface GraphEvent {
  id?: string
  subject?: string
  isCancelled?: boolean
  isAllDay?: boolean
  start?: { dateTime?: string; timeZone?: string }
  end?: { dateTime?: string; timeZone?: string }
  onlineMeeting?: { joinUrl?: string } | null
  onlineMeetingUrl?: string | null
  location?: { displayName?: string }
  bodyPreview?: string
  organizer?: { emailAddress?: { name?: string; address?: string } }
  attendees?: { type?: string; status?: { response?: string }; emailAddress?: { name?: string; address?: string } }[]
  responseStatus?: { response?: string }
}

/** Graph returns UTC when asked with the Prefer header: "2026-11-10T09:00:00.0000000" is UTC without a Z. */
const utc = (v?: string): Date | undefined => {
  if (!v) return undefined
  const d = new Date(/[zZ]|[+-]\d{2}:\d{2}$/.test(v) ? v : `${v}Z`)
  return Number.isNaN(d.getTime()) ? undefined : d
}

export function fromGraph(ev: GraphEvent, self?: string): CalendarMeeting | undefined {
  if (!ev.id || ev.isCancelled) return undefined
  const start = utc(ev.start?.dateTime)
  if (!start) return undefined
  const end = utc(ev.end?.dateTime) ?? new Date(start.getTime() + 30 * 60_000)
  const joinUrl = ev.onlineMeeting?.joinUrl ?? ev.onlineMeetingUrl ?? joinUrlOf(ev.location?.displayName, ev.bodyPreview)
  const people = (ev.attendees ?? []).filter((a) => a.type !== 'resource' && a.emailAddress?.address).map((a) => a.emailAddress!.address!.toLowerCase())
  const org = ev.organizer?.emailAddress?.address?.toLowerCase()
  if (org) people.push(org)
  const id = meetingId('microsoft', ev.id, start.toISOString())
  return {
    id, uid: ev.id, title: clip(ev.subject, 300) ?? 'Meeting', start: start.toISOString(), end: end.toISOString(), allDay: ev.isAllDay === true,
    location: clip(ev.location?.displayName, 500), joinUrl, organizer: clip(ev.organizer?.emailAddress?.name ?? org, 200),
    attendees: people.length ? [...new Set(people)].slice(0, 200) : undefined, record: record(id), source: 'microsoft', self,
    declined: ev.responseStatus?.response === 'declined',
  }
}

export async function graphMeetings(dataDir: string, from: Date, to: Date): Promise<CalendarMeeting[]> {
  const token = await accessToken(dataDir, 'microsoft')
  const { api } = await endpointsFor(dataDir, 'microsoft')
  const self = (await readAccounts(dataDir)).microsoft?.email
  const out: CalendarMeeting[] = []
  const q = new URLSearchParams({
    startDateTime: from.toISOString(), endDateTime: to.toISOString(), $top: '100',
    $select: 'subject,start,end,isCancelled,isAllDay,onlineMeeting,onlineMeetingUrl,location,bodyPreview,organizer,attendees,responseStatus',
  })
  let url: string | undefined = `${api}/me/calendar/calendarView?${q}`
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const reply = await sendOk('Microsoft Graph', { url, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', Prefer: 'outlook.timezone="UTC"' } })
    const body = reply.json as { value?: GraphEvent[]; '@odata.nextLink'?: string } | undefined
    for (const ev of body?.value ?? []) { const m = fromGraph(ev, self); if (m) out.push(m) }
    url = body?.['@odata.nextLink']
  }
  return out
}

// --- all of them ---

export interface MeetingList {
  meetings: CalendarMeeting[]
  /** Which sources are connected. */
  sources: Source[]
  errors: Partial<Record<Source, string>>
}

let cache: { key: string; at: number; list: MeetingList } | undefined

export function clearMeetingCache(): void {
  cache = undefined
}

/** Meetings from PAST_DAYS back to FUTURE_DAYS ahead, newest last, cached for a minute. */
export async function listMeetings(dataDir: string, now = new Date()): Promise<MeetingList> {
  const from = new Date(now.getTime() - PAST_DAYS * 86_400_000)
  const to = new Date(now.getTime() + FUTURE_DAYS * 86_400_000)
  const connections = await readConnections(dataDir)
  const ics = service(connections, 'calendar')
  const accounts = await readAccounts(dataDir)
  const key = JSON.stringify([ics?.url, ics?.file, Boolean(accounts.google?.tokens), Boolean(accounts.microsoft?.tokens)])
  if (cache && cache.key === key && now.getTime() - cache.at < 60_000) return cache.list
  const sources: Source[] = []
  const errors: MeetingList['errors'] = {}
  const jobs: Promise<CalendarMeeting[]>[] = []
  const run = (source: Source, work: () => Promise<CalendarMeeting[]>) => {
    sources.push(source)
    jobs.push(work().catch((e: Error) => { errors[source] = e.message; return [] }))
  }
  if (ics) run('ics', async () => meetingsFrom(await readCalendar(ics), from, to).map((m) => ({ ...m, source: 'ics' as const })))
  if (accounts.google?.tokens) run('google', () => googleMeetings(dataDir, from, to))
  if (accounts.microsoft?.tokens) run('microsoft', () => graphMeetings(dataDir, from, to))
  const seen = new Set<string>()
  const meetings = (await Promise.all(jobs)).flat()
    .filter((m) => !m.declined && (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .sort((a, b) => a.start.localeCompare(b.start))
  const list = { meetings, sources, errors }
  cache = { key, at: now.getTime(), list }
  return list
}

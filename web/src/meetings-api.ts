/** The meetings feature's calls to its routes (/api/meetings/...), with the run's token, and the shapes they answer. */
import { token } from './api.js'

export type Rule = 'all' | 'internal' | 'internal-no-1on1' | 'manual'

export interface MeetingRow {
  id: string; title: string; start: string; end: string; allDay: boolean; location?: string; joinUrl?: string; organizer?: string
  attendees?: string[]; source: 'ics' | 'google' | 'microsoft'
  /** The studio's Meeting mode for this meeting (#/record/meeting?meeting=<id>). */
  record: string
  /** Marked to record (the rule, or the person's toggle). */
  marked: boolean
  why: 'toggle' | 'rule' | 'none'
}
export interface AccountState { configured: boolean; connected: boolean; clientId: string; hasSecret: boolean; tenant: string; email?: string; connectedAt?: string }
export interface Run { id: string; url: string; title: string; state: string; detail: string; startedAt: string; recording?: string; error?: string; ended?: string; chatPosted?: boolean; recapNote?: string }
export interface Settings {
  rule: Rule
  internalDomains: string[]
  consent: { notice: boolean; message: string; postInChat: boolean }
  notetaker: { auto: boolean; headless: boolean; name: string; admitMinutes: number; aloneSeconds: number; maxMinutes: number }
  recap: { make: boolean; email: boolean }
}
export interface View {
  now: string; remindMinutes: number; meetings: MeetingRow[]; sources: string[]; errors: Record<string, string>
  settings: Settings; rules: Record<Rule, string>; domains: string[]
  accounts: { google: AccountState; microsoft: AccountState }
  notetakerAllowed: boolean; runs: Run[]
}
export interface Consent { notice: boolean; message: string; points: string[] }
export interface Now {
  meeting?: MeetingRow; app?: { product: string; process: string; title: string }; windows: boolean; offer: boolean; product?: string; consent: Consent
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token()}` }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`/api/meetings${path}`, { ...init, headers })
  const body = (await res.json().catch(() => ({}))) as T & { error?: unknown }
  if (!res.ok) throw new Error(typeof body.error === 'string' ? body.error : Array.isArray(body.error) ? body.error.join('; ') : res.statusText)
  return body
}
const put = (body: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(body) })
const post = (body?: unknown): RequestInit => ({ method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

export const meetings = {
  view: () => call<View>(''),
  now: () => call<Now>('/now'),
  consent: () => call<Consent>('/consent'),
  settings: (patch: Partial<{ rule: Rule; internalDomains: string[]; consent: Partial<Settings['consent']>; notetaker: Partial<Settings['notetaker']>; recap: Partial<Settings['recap']> }>) => call<Settings>('/settings', put(patch)),
  mark: (id: string, record: boolean | null) => call<unknown>(`/meeting/${id}`, put({ record })),
  account: (p: 'google' | 'microsoft', body: { clientId: string; clientSecret?: string; tenant?: string }) => call<unknown>(`/accounts/${p}`, put(body)),
  forget: (p: 'google' | 'microsoft') => call<unknown>(`/accounts/${p}`, { method: 'DELETE' }),
  connect: (p: 'google' | 'microsoft') => call<{ authUrl: string }>(`/accounts/${p}/connect`, post()),
  status: (p: 'google' | 'microsoft') => call<{ state: string; error?: string; accounts: View['accounts'] }>(`/accounts/${p}/status`),
  runs: () => call<{ allowed: boolean; runs: Run[] }>('/notetaker'),
  send: (body: { url: string; title?: string; meeting?: { id?: string; attendees?: string[]; organizer?: string } }) => call<Run>('/notetaker', post(body)),
  stop: (id: string) => call<unknown>(`/notetaker/${id}/stop`, post()),
  mark_recording: (id: string, body: { title: string; link?: string; attendees?: string[]; meetingId?: string; noticeShown?: boolean; organizer?: string }) => call<unknown>(`/recordings/${id}`, put(body)),
}

/** Set text only when it changed (no repaint of an unchanged node). */
export function setText(el: Element | null | undefined, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}

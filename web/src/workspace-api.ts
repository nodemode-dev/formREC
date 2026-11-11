/**
 * The workspace feature's client calls (/api/workspace/..., with the run's token) and the small pure helpers its
 * Settings sections use. Kept apart from the DOM so tests/workspace-*.test.ts can check the logic without a browser.
 */
import { token } from './api.js'

export interface ProfileRow { id: string; name: string; dir: string; createdAt: string; current: boolean; active: boolean }
export interface ProfilesView { home: string; current: string; active: string; profiles: ProfileRow[] }
export interface Person { id: string; name: string; email: string; groups: string[]; active: boolean; addedAt: string }
export interface Group { id: string; name: string }
export interface Account { name: string; email: string; avatar: 'png' | 'jpg' | null }
export interface Rule { action: 'keep' | 'archive' | 'trash'; days: number }
export interface Policy {
  networkLinks: 'anyone' | 'owner' | 'groups' | 'nobody'; networkLinkGroups: string[]
  defaultPrivacy: 'private' | 'people' | 'workspace' | 'network'; gatedAccess: 'people' | 'domains'; allowedDomains: string[]
  linkExpiryDefaultDays: number | null; linkExpiryMaxDays: number | null
  downloads: boolean; requirePasscode: boolean; passcodeMinLength: number; commentsNeedEmail: boolean
  previews: 'off' | 'public' | 'all'
  retention: { library: Rule | null; folders: Record<string, Rule> }
  limits: { maxBytes: number | null; maxRecordings: number | null; maxDurationMinutes: number | null }
  recordingDefaults: VideoSettings
}
/** A recording's settings, and the workspace default of each (src/features/workspace/video-settings.ts). */
export interface VideoSettings {
  comments: boolean; reactions: boolean; replies: boolean; notifyComments: boolean; transcript: boolean; transcriptShown: boolean
  viewCounts: boolean; brandedPlayer: boolean; speed: number; download: boolean; gifThumbnail: boolean; stitch: boolean; noiseFilter: boolean; keycast: boolean
}
export type VideoDefaultKey = { [K in keyof VideoSettings]: VideoSettings[K] extends boolean ? K : never }[keyof VideoSettings]
/** The on/off settings with their labels, in the order Policies and each recording's dialogs list them. */
export const VIDEO_DEFAULTS: [VideoDefaultKey, string, string][] = [
  ['comments', 'Comments', 'Viewers may comment.'],
  ['reactions', 'Emoji reactions', 'Viewers may react.'],
  ['replies', 'Record a reply', 'Viewers may answer with a recording.'],
  ['notifyComments', 'Notify me of comments', 'New comments reach you, and your email when mail is set up.'],
  ['transcript', 'Transcripts', 'Make a transcript for the recording.'],
  ['transcriptShown', 'Show the transcript to viewers', 'Off hides the transcript on share pages; captions stay.'],
  ['viewCounts', 'Show analytics to viewer', 'Viewers see how many have watched.'],
  ['brandedPlayer', 'Branded player', 'Share pages use your branding (Branding).'],
  ['download', 'Allow downloads', 'Share pages offer the video; the Downloads policy still wins.'],
  ['gifThumbnail', 'Animated GIF thumbnail', 'Link previews and email may use the animated picture.'],
  ['stitch', 'Allow stitching', 'Others may use the recording as a clip in an edit.'],
  ['noiseFilter', 'Noise filter', 'Clean the microphone sound of the recording.'],
  ['keycast', 'Show keystrokes to viewers', 'Share pages show the shortcuts and keys pressed (never typed text) over the picture.'],
]
export const SPEEDS = [0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5]
export interface Branding { accent: string | null; logo: 'png' | 'jpg' | null; name: string; hideFormrec: boolean; promptViewers: boolean }
export interface Activity { at: string; actor: string; action: string; target?: string; detail?: string }
export interface Insights {
  recordings: number; totalMs: number; bySource: { person: number; agent: number }
  perMonth: { month: string; count: number }[]; largest: { id: string; title: string; bytes: number }[]
  profiles: { id: string; name: string; dir: string; bytes: number; recordings: number }[]
  activity90d: Record<string, number>
  usage: { bytes: number; recordings: number; state: 'ok' | 'near' | 'over'; limits: Policy['limits']; overLength: string[] }
}

export class WsError extends Error {}

/** A call to the workspace API; JSON in and out unless body is a Blob. */
export async function ws<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token()}` }
  let body: BodyInit | undefined
  if (init.body instanceof Blob) body = init.body
  else if (init.body !== undefined) { body = JSON.stringify(init.body); headers['Content-Type'] = 'application/json' }
  const res = await fetch(`/api/workspace/${path}`, { method: init.method ?? 'GET', headers, body })
  const text = await res.text()
  const value = text ? JSON.parse(text) as unknown : undefined
  if (!res.ok) throw new WsError((value as { error?: string } | undefined)?.error ?? `HTTP ${res.status}`)
  return value as T
}

/** The activity CSV as a Blob (the anchor download needs the token in a header, so it is fetched first). */
export async function activityCsv(action?: string): Promise<Blob> {
  const q = action ? `?action=${encodeURIComponent(action)}` : ''
  const res = await fetch(`/api/workspace/activity.csv${q}`, { headers: { Authorization: `Bearer ${token()}` } })
  if (!res.ok) throw new WsError(`HTTP ${res.status}`)
  return res.blob()
}

/** An image route as a blob: URL (img elements cannot send the token header). */
export async function imageUrl(path: 'branding/logo' | 'account/avatar'): Promise<string | undefined> {
  const res = await fetch(`/api/workspace/${path}`, { headers: { Authorization: `Bearer ${token()}` } })
  if (!res.ok) return undefined
  return URL.createObjectURL(await res.blob())
}

/** "1.4 GB", "820 KB". */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

/** "a.com, b.org  c.net" as a clean list. */
export function list(text: string): string[] {
  return text.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
}

/** A number field's value: a positive integer, or null when empty. */
export function maybeInt(text: string): number | null {
  const t = text.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isInteger(n) && n > 0 ? n : null
}

/** The usage meter's fill (0 to 1) against the tighter limit, and its label. */
export function meter(u: Insights['usage']): { fill: number; label: string } {
  const parts: number[] = []
  if (u.limits.maxBytes) parts.push(u.bytes / u.limits.maxBytes)
  if (u.limits.maxRecordings) parts.push(u.recordings / u.limits.maxRecordings)
  const fill = parts.length ? Math.min(1, Math.max(...parts)) : 0
  const of = u.limits.maxBytes ? ` of ${bytes(u.limits.maxBytes)}` : ''
  const recs = u.limits.maxRecordings ? ` of ${u.limits.maxRecordings}` : ''
  return { fill, label: `${bytes(u.bytes)}${of}, ${u.recordings}${recs} recordings` }
}

/** The last n months (YYYY-MM) ending at now, with counts filled in (0 where none), for the per-month bars. */
export function lastMonths(perMonth: Insights['perMonth'], now: Date, n = 12): { month: string; count: number }[] {
  const counts = new Map(perMonth.map((m) => [m.month, m.count]))
  const out: { month: string; count: number }[] = []
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    const month = d.toISOString().slice(0, 7)
    out.push({ month, count: counts.get(month) ?? 0 })
  }
  return out
}

/** A friendly line for an activity entry's verb. */
export function verb(action: string): string {
  return action.replace(/-/g, ' ')
}

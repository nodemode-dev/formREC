/**
 * The Zoom REST client, over the owner's own Zoom app (no FormRec-hosted app, no middleman). Shapes are Zoom's, from
 * developers.zoom.us:
 * - Server-to-Server OAuth ("Internal apps, S2S OAuth"): POST {oauth}/oauth/token, form body grant_type=account_credentials
 *   and account_id, Authorization Basic base64(client_id:client_secret). The reply has access_token and expires_in (one
 *   hour); there is no refresh token, a new token is asked for the same way.
 * - General app, authorization code with PKCE (docs/integrations/PKCE): POST {oauth}/oauth/token with grant_type
 *   authorization_code, code, client_id, redirect_uri and code_verifier (no Authorization header for a public client; a
 *   confidential client sends Basic instead), and grant_type=refresh_token with refresh_token (and client_id). Every
 *   refresh returns a new refresh token (90 days), which is stored.
 * - List cloud recordings (Meetings API, Cloud Recording): GET {api}/users/{userId}/recordings (scope recording:read or
 *   recording:read:admin) or GET {api}/accounts/{accountId}/recordings (Master API, recording:master), with from and to
 *   (yyyy-mm-dd UTC, at most a month), page_size (default 30) and next_page_token. Each meeting has uuid, id, topic,
 *   start_time, duration and recording_files[] (id, file_type MP4 | M4A | TRANSCRIPT | CHAT | ..., file_extension,
 *   recording_type, download_url, status, file_size, recording_start, recording_end).
 * - Download: GET download_url with the OAuth access token (or the download_access_token) as a Bearer token, following
 *   redirects. The token goes only to Zoom's own hosts (and to the endpoints the owner configured, for tests).
 */
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { readSecrets, readSettings, updateSecrets, updateSettings, type Settings } from './settings.js'

export const DEFAULT_OAUTH = 'https://zoom.us'
export const DEFAULT_API = 'https://api.zoom.us/v2'
export const PAGE_SIZE = 30
const TIMEOUT_MS = 30_000
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000
const SKEW_MS = 60_000

export class ZoomError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

const FileSchema = z.object({
  id: z.string().optional(),
  file_type: z.string().optional(),
  file_extension: z.string().optional(),
  recording_type: z.string().optional(),
  download_url: z.string().optional(),
  status: z.string().optional(),
  file_size: z.number().optional(),
  recording_start: z.string().optional(),
  recording_end: z.string().optional(),
}).passthrough()
export type ZoomFile = z.infer<typeof FileSchema>

const MeetingSchema = z.object({
  uuid: z.string().min(1).max(300),
  id: z.union([z.number(), z.string()]).optional(),
  topic: z.string().default(''),
  start_time: z.string().default(''),
  duration: z.number().default(0),
  recording_files: z.array(FileSchema).default([]),
}).passthrough()
export type ZoomMeeting = z.infer<typeof MeetingSchema>

const ListSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  next_page_token: z.string().optional(),
  total_records: z.number().optional(),
  meetings: z.array(MeetingSchema).default([]),
}).passthrough()
export type ZoomList = z.infer<typeof ListSchema>

const TokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
}).passthrough()

export interface Where { oauth: string; api: string }
export const where = (s: Settings): Where => ({ oauth: (s.endpoints.oauth ?? DEFAULT_OAUTH).replace(/\/+$/, ''), api: (s.endpoints.api ?? DEFAULT_API).replace(/\/+$/, '') })

async function problem(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    const j = JSON.parse(text) as { message?: string; reason?: string; error_description?: string; error?: string }
    return j.message ?? j.reason ?? j.error_description ?? j.error ?? `HTTP ${res.status}`
  } catch {
    return text.slice(0, 200) || `HTTP ${res.status}`
  }
}

async function tokenRequest(oauthBase: string, form: Record<string, string>, basic?: { id: string; secret: string }): Promise<z.infer<typeof TokenSchema>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
  if (basic) headers['Authorization'] = `Basic ${Buffer.from(`${basic.id}:${basic.secret}`).toString('base64')}`
  let res: Response
  try {
    res = await fetch(`${oauthBase}/oauth/token`, { method: 'POST', headers, body: new URLSearchParams(form), signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new ZoomError(`could not reach Zoom: ${(error as Error).message}`)
  }
  if (!res.ok) throw new ZoomError(`Zoom refused the sign-in: ${await problem(res)}`, res.status)
  const parsed = TokenSchema.safeParse(await res.json().catch(() => undefined))
  if (!parsed.success) throw new ZoomError('Zoom sent a token reply without an access token')
  return parsed.data
}

const flights = new Map<string, Promise<string>>()

async function fetchToken(dataDir: string): Promise<string> {
  const settings = await readSettings(dataDir)
  const secrets = await readSecrets(dataDir)
  const base = where(settings).oauth
  if (!settings.clientId) throw new ZoomError('add the Zoom app\'s client id first (Settings, Zoom)')
  let granted: z.infer<typeof TokenSchema>
  if (settings.method === 's2s') {
    if (!settings.accountId || !secrets.clientSecret) throw new ZoomError('add the Zoom account id, client id and client secret first (Settings, Zoom)')
    granted = await tokenRequest(base, { grant_type: 'account_credentials', account_id: settings.accountId }, { id: settings.clientId, secret: secrets.clientSecret })
  } else {
    if (!secrets.refresh) throw new ZoomError('connect Zoom first (Settings, Zoom, Connect)')
    granted = secrets.clientSecret
      ? await tokenRequest(base, { grant_type: 'refresh_token', refresh_token: secrets.refresh }, { id: settings.clientId, secret: secrets.clientSecret })
      : await tokenRequest(base, { grant_type: 'refresh_token', refresh_token: secrets.refresh, client_id: settings.clientId })
  }
  const expiresAt = Date.now() + (granted.expires_in ?? 3600) * 1000
  await updateSecrets(dataDir, (s) => ({ ...s, access: granted.access_token, expiresAt, refresh: granted.refresh_token ?? s.refresh }))
  if (!settings.connectedAt) await updateSettings(dataDir, (s) => ({ ...s, connectedAt: new Date().toISOString() }))
  return granted.access_token
}

/** A bearer token that is good for another minute: the stored one, or a new one (one request at a time). */
export async function accessToken(dataDir: string, force = false): Promise<string> {
  if (!force) {
    const s = await readSecrets(dataDir)
    if (s.access && (s.expiresAt ?? 0) - SKEW_MS > Date.now()) return s.access
  }
  const pending = flights.get(dataDir)
  if (pending) return pending
  const run = fetchToken(dataDir).finally(() => flights.delete(dataDir))
  flights.set(dataDir, run)
  return run
}

/** Exchange an authorization code (the PKCE sign-in's last step) and store the tokens. */
export async function exchangeCode(dataDir: string, input: { code: string; verifier: string; redirectUri: string }): Promise<void> {
  const settings = await readSettings(dataDir)
  const secrets = await readSecrets(dataDir)
  if (!settings.clientId) throw new ZoomError('add the Zoom app\'s client id first')
  const form = { grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri, code_verifier: input.verifier }
  const granted = secrets.clientSecret
    ? await tokenRequest(where(settings).oauth, form, { id: settings.clientId, secret: secrets.clientSecret })
    : await tokenRequest(where(settings).oauth, { ...form, client_id: settings.clientId })
  if (!granted.refresh_token) throw new ZoomError('Zoom did not send a refresh token')
  await updateSecrets(dataDir, (s) => ({ ...s, access: granted.access_token, refresh: granted.refresh_token, expiresAt: Date.now() + (granted.expires_in ?? 3600) * 1000 }))
  await updateSettings(dataDir, (s) => ({ ...s, connectedAt: new Date().toISOString(), lastError: undefined }))
}

async function authorized(dataDir: string, send: (token: string) => Promise<Response>): Promise<Response> {
  let res = await send(await accessToken(dataDir))
  // A token Zoom no longer accepts (revoked, or expired early): ask once for a new one and try again.
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined)
    res = await send(await accessToken(dataDir, true))
  }
  return res
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
export interface ListQuery { from?: string; to?: string; next?: string; pageSize?: number }

/** One page of cloud recordings (30 by default). `from` and `to` are yyyy-mm-dd UTC, at most a month apart. */
export async function listRecordings(dataDir: string, q: ListQuery = {}): Promise<ZoomList> {
  const settings = await readSettings(dataDir)
  const path = settings.scope === 'account'
    ? `/accounts/${encodeURIComponent(settings.accountId ?? '')}/recordings`
    : `/users/${encodeURIComponent(settings.userId)}/recordings`
  const url = new URL(`${where(settings).api}${path}`)
  if (q.from && DATE.test(q.from)) url.searchParams.set('from', q.from)
  if (q.to && DATE.test(q.to)) url.searchParams.set('to', q.to)
  url.searchParams.set('page_size', String(q.pageSize ?? PAGE_SIZE))
  if (q.next) url.searchParams.set('next_page_token', q.next)
  let res: Response
  try {
    res = await authorized(dataDir, (token) => fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }))
  } catch (error) {
    if (error instanceof ZoomError) throw error
    throw new ZoomError(`could not reach Zoom: ${(error as Error).message}`)
  }
  if (!res.ok) throw new ZoomError(`Zoom would not list recordings: ${await problem(res)}`, res.status)
  const parsed = ListSchema.safeParse(await res.json().catch(() => undefined))
  if (!parsed.success) throw new ZoomError('Zoom sent a recordings list in a shape FormRec does not know')
  return parsed.data
}

/**
 * One meeting's recording files (GET /meetings/{meetingId}/recordings, scope recording:read). A UUID that begins with
 * "/" or contains "//" must be URL-encoded twice, as Zoom documents.
 */
export async function getMeeting(dataDir: string, uuid: string): Promise<ZoomMeeting> {
  const settings = await readSettings(dataDir)
  const once = encodeURIComponent(uuid)
  const id = uuid.startsWith('/') || uuid.includes('//') ? encodeURIComponent(once) : once
  const url = `${where(settings).api}/meetings/${id}/recordings`
  let res: Response
  try {
    res = await authorized(dataDir, (token) => fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }))
  } catch (error) {
    if (error instanceof ZoomError) throw error
    throw new ZoomError(`could not reach Zoom: ${(error as Error).message}`)
  }
  if (!res.ok) throw new ZoomError(`Zoom would not give that meeting's recordings: ${await problem(res)}`, res.status)
  const parsed = MeetingSchema.safeParse(await res.json().catch(() => undefined))
  if (!parsed.success) throw new ZoomError('Zoom sent a meeting in a shape FormRec does not know')
  return parsed.data
}

function zoomHost(host: string): boolean {
  return /(^|\.)(zoom\.us|zoom\.com|zoomgov\.com)$/i.test(host)
}

async function fetchFile(dataDir: string, file: string): Promise<Response> {
  const settings = await readSettings(dataDir)
  const w = where(settings)
  const url = new URL(file)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new ZoomError('Zoom sent a download link that is not https')
  const trusted = zoomHost(url.hostname) || url.origin === new URL(w.api).origin || url.origin === new URL(w.oauth).origin
  if (!trusted) throw new ZoomError(`Zoom sent a download link on ${url.hostname}, which is not a Zoom address`)
  let res: Response
  try {
    res = await authorized(dataDir, (token) => fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }))
  } catch (error) {
    if (error instanceof ZoomError) throw error
    throw new ZoomError(`could not download from Zoom: ${(error as Error).message}`)
  }
  if (!res.ok || !res.body) throw new ZoomError(`Zoom would not send the file: ${await problem(res)}`, res.status)
  return res
}

/** Download a recording file to `dest` (streamed, never held in memory). */
export async function downloadTo(dataDir: string, file: string, dest: string): Promise<void> {
  const res = await fetchFile(dataDir, file)
  try {
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest, { mode: 0o600 }))
  } catch (error) {
    await rm(dest, { force: true })
    throw new ZoomError(`the download from Zoom broke off: ${(error as Error).message}`)
  }
}

/** Download a small text file (a transcript or a chat), at most 8 MiB. */
export async function downloadText(dataDir: string, file: string): Promise<string> {
  const res = await fetchFile(dataDir, file)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > 8 * 1024 * 1024) throw new ZoomError('that text file is larger than 8 MiB')
  return bytes.toString('utf8')
}

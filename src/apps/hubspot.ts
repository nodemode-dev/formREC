/**
 * The HubSpot app's server half ('hubspot'). Routes under /apps/hubspot/:
 * - GET connect / GET callback: OAuth (authorization code, then refresh) against app.hubspot.com and
 *   api.hubapi.com/oauth/v1/token; the tokens are kept as app state.
 * - GET card?objectId=&objectTypeId=: the data for the CRM card on Contact (0-1) and Deal (0-3) records: the
 *   recordings the contact (or the deal's contacts) watched, and recent recordings to send.
 * - POST card {action:"send", objectId, objectTypeId, shareId}: logs a note with the recording's link on the record.
 *   Both card routes come from hubspot.fetch in the card and are accepted only with a valid X-HubSpot-Signature-v3
 *   (HMAC-SHA256 of method + URI + body + timestamp with the app's client secret, base64, within 5 minutes).
 * A viewed event with a known viewer email sends a timeline event (POST /crm/v3/timeline/events) from the
 * "Watched a FormRec" template, on a new visit and again when the visit reaches the end.
 * Docs: OAuth tokens, validating requests (v3), timeline events, notes, associations (see the report's SOURCES).
 */
import { createHmac } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AppContext, AppEvent, IntegrationApp } from './types.js'
import { engagementFor, newToken, readBody, recordView, redirect, safeEqual, sendJson, sendPage, serialQueue, viewerEmail, type WatchedRecording } from './crm-common.js'

const ID = 'hubspot' as const
export const DEFAULT_API_BASE = 'https://api.hubapi.com'
export const DEFAULT_AUTH_BASE = 'https://app.hubspot.com'
export const SIGNATURE_WINDOW_MS = 5 * 60 * 1000
export const SCOPES = ['timeline', 'crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.deals.read', 'crm.objects.deals.write']
const CONTACT_TYPE = '0-1'
const DEAL_TYPE = '0-3'
const PENDING_TTL_MS = 15 * 60 * 1000

const TokensSchema = z.object({ accessToken: z.string(), refreshToken: z.string(), expiresAt: z.number() })
type Tokens = z.infer<typeof TokensSchema>
const PendingSchema = z.object({ items: z.array(z.object({ state: z.string(), at: z.number() })) })
const TokenResponseSchema = z.object({ access_token: z.string(), refresh_token: z.string(), expires_in: z.number() })
const PropsSchema = z.object({ properties: z.object({ email: z.string().nullish() }) })
const AssocSchema = z.object({ results: z.array(z.object({ toObjectId: z.union([z.string(), z.number()]) })) })
const SendSchema = z.object({ action: z.literal('send'), objectId: z.union([z.string(), z.number()]), objectTypeId: z.enum([CONTACT_TYPE, DEAL_TYPE]), shareId: z.string().min(1).max(64) })

interface Settings {
  clientId: string
  clientSecret: string
  eventTemplateId: string
  apiBase: string
  authBase: string
}

function settings(c: Record<string, string>): Settings {
  return {
    clientId: c.clientId ?? '',
    clientSecret: c.clientSecret ?? '',
    eventTemplateId: c.eventTemplateId ?? '',
    apiBase: (c.apiBase || DEFAULT_API_BASE).replace(/\/+$/, ''),
    authBase: (c.authBase || DEFAULT_AUTH_BASE).replace(/\/+$/, ''),
  }
}

/** The request URI as HubSpot signs it: the listed percent-encoded characters decoded (the query's "?" stays). */
export function decodeSignedUri(uri: string): string {
  const table: Record<string, string> = { '%3A': ':', '%2F': '/', '%3F': '?', '%40': '@', '%21': '!', '%24': '$', '%27': "'", '%28': '(', '%29': ')', '%2A': '*', '%2C': ',', '%3B': ';' }
  return uri.replace(/%(?:3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi, (m) => table[m.toUpperCase()] ?? m)
}

export interface SignedRequest {
  method: string
  /** The full URL HubSpot called, https://host/path?query. */
  uri: string
  body: string
  timestamp: string | undefined
  signature: string | undefined
}

/** The v3 signature: base64 HMAC-SHA256 of method + decoded URI + body + timestamp, keyed by the client secret. */
export function signV3(secret: string, r: Pick<SignedRequest, 'method' | 'uri' | 'body'> & { timestamp: string }): string {
  return createHmac('sha256', secret).update(`${r.method}${decodeSignedUri(r.uri)}${r.body}${r.timestamp}`, 'utf8').digest('base64')
}

/** True when the request carries a fresh (under 5 minutes) timestamp and a signature that matches. */
export function verifyV3(secret: string, r: SignedRequest, nowMs: number): boolean {
  if (!secret || !r.signature || !r.timestamp || !/^\d{10,16}$/.test(r.timestamp)) return false
  if (Math.abs(nowMs - Number(r.timestamp)) > SIGNATURE_WINDOW_MS) return false
  return safeEqual(signV3(secret, { method: r.method, uri: r.uri, body: r.body, timestamp: r.timestamp }), r.signature)
}

/** The timeline event body for a watch: tokens match the "Watched a FormRec" template. */
export function timelineBody(templateId: string, email: string, event: Pick<AppEvent, 'title' | 'url' | 'shareId'>, pct: number, at: Date): Record<string, unknown> {
  return {
    eventTemplateId: templateId,
    email,
    timestamp: at.toISOString(),
    tokens: { title: event.title, url: event.url, percent: Math.round(pct), shareId: event.shareId },
  }
}

async function postToken(ctx: AppContext, s: Settings, params: Record<string, string>): Promise<Tokens | undefined> {
  const res = await ctx.fetch(`${s.apiBase}/oauth/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  })
  if (!res.ok) return undefined
  const parsed = TokenResponseSchema.safeParse(await res.json().catch(() => undefined))
  if (!parsed.success) return undefined
  const tokens = { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token, expiresAt: ctx.now().getTime() + parsed.data.expires_in * 1000 }
  await ctx.writeState(ID, 'tokens', TokensSchema, tokens)
  return tokens
}

async function refresh(ctx: AppContext, s: Settings, tokens: Tokens): Promise<Tokens | undefined> {
  return postToken(ctx, s, { grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: s.clientId, client_secret: s.clientSecret })
}

/** An authorised API call; the access token is refreshed before it expires and once more on 401. */
async function api(ctx: AppContext, s: Settings, method: string, pathAndQuery: string, body?: unknown): Promise<Response | undefined> {
  let tokens = await ctx.readState(ID, 'tokens', TokensSchema)
  if (!tokens) return undefined
  if (tokens.expiresAt - ctx.now().getTime() < 60_000) tokens = (await refresh(ctx, s, tokens)) ?? tokens
  const call = (t: Tokens): Promise<Response> =>
    ctx.fetch(`${s.apiBase}${pathAndQuery}`, {
      method,
      headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  let res = await call(tokens)
  if (res.status === 401) {
    const next = await refresh(ctx, s, tokens)
    if (!next) return res
    res = await call(next)
  }
  return res
}

async function sendTimeline(ctx: AppContext, event: AppEvent): Promise<void> {
  const email = viewerEmail(event)
  if (!email || event.type !== 'viewed') return
  const s = settings(await ctx.config(ID))
  if (!s.clientId || !s.eventTemplateId) return
  const visit = await recordView(ctx, ID, email, event)
  if (!visit.isNewVisit && !visit.reachedEnd) return
  const res = await api(ctx, s, 'POST', '/crm/v3/timeline/events', timelineBody(s.eventTemplateId, email, visit.entry, visit.entry.bestPct, ctx.now()))
  if (!res?.ok) ctx.log(ID, `timeline event not sent (${res?.status ?? 'no connection'})`)
}

async function connect(res: ServerResponse, ctx: AppContext): Promise<void> {
  const s = settings(await ctx.config(ID))
  if (!s.clientId) return sendPage(res, 400, 'Set the HubSpot client ID in FormREC Settings first.')
  const state = newToken(16)
  const now = ctx.now().getTime()
  const old = (await ctx.readState(ID, 'oauth-pending', PendingSchema))?.items ?? []
  await ctx.writeState(ID, 'oauth-pending', PendingSchema, { items: [...old.filter((p) => now - p.at < PENDING_TTL_MS), { state, at: now }] })
  const q = new URLSearchParams({ client_id: s.clientId, redirect_uri: `${ctx.publicBase}/apps/hubspot/callback`, scope: SCOPES.join(' '), state })
  redirect(res, `${s.authBase}/oauth/authorize?${q.toString()}`)
}

async function callback(res: ServerResponse, url: URL, ctx: AppContext): Promise<void> {
  const s = settings(await ctx.config(ID))
  const code = url.searchParams.get('code')
  const pending = (await ctx.readState(ID, 'oauth-pending', PendingSchema))?.items ?? []
  const mine = pending.find((p) => p.state === url.searchParams.get('state') && ctx.now().getTime() - p.at < PENDING_TTL_MS)
  if (!code || !mine) return sendPage(res, 400, 'This sign-in link is not valid or has expired. Start again from FormREC Settings.')
  await ctx.writeState(ID, 'oauth-pending', PendingSchema, { items: pending.filter((p) => p !== mine) })
  const tokens = await postToken(ctx, s, {
    grant_type: 'authorization_code',
    client_id: s.clientId,
    client_secret: s.clientSecret,
    redirect_uri: `${ctx.publicBase}/apps/hubspot/callback`,
    code,
  })
  if (!tokens) return sendPage(res, 502, 'HubSpot did not accept the sign-in.')
  sendPage(res, 200, 'FormREC is connected to HubSpot. You can close this page.')
}

async function emailOf(ctx: AppContext, s: Settings, id: string): Promise<string | undefined> {
  const res = await api(ctx, s, 'GET', `/crm/v3/objects/contacts/${encodeURIComponent(id)}?properties=email`)
  const parsed = res?.ok ? PropsSchema.safeParse(await res.json().catch(() => undefined)) : undefined
  const email = parsed?.success ? parsed.data.properties.email : undefined
  return email ? email.toLowerCase() : undefined
}

/** The emails a record stands for: the contact's own, or those of a deal's associated contacts. */
async function emailsFor(ctx: AppContext, s: Settings, objectTypeId: string, objectId: string): Promise<string[]> {
  if (objectTypeId === CONTACT_TYPE) {
    const e = await emailOf(ctx, s, objectId)
    return e ? [e] : []
  }
  const res = await api(ctx, s, 'GET', `/crm/v4/objects/deals/${encodeURIComponent(objectId)}/associations/contacts`)
  const parsed = res?.ok ? AssocSchema.safeParse(await res.json().catch(() => undefined)) : undefined
  const ids = parsed?.success ? parsed.data.results.slice(0, 10).map((r) => String(r.toObjectId)) : []
  const emails = await Promise.all(ids.map((id) => emailOf(ctx, s, id)))
  return emails.filter((e): e is string => e !== undefined)
}

const idParam = (v: string | null): string | undefined => (v && /^\d{1,20}$/.test(v) ? v : undefined)

async function cardData(res: ServerResponse, url: URL, ctx: AppContext, s: Settings): Promise<void> {
  const objectId = idParam(url.searchParams.get('objectId'))
  const objectTypeId = url.searchParams.get('objectTypeId') ?? CONTACT_TYPE
  if (!objectId || (objectTypeId !== CONTACT_TYPE && objectTypeId !== DEAL_TYPE)) return sendJson(res, 400, { error: 'record-required' })
  const emails = await emailsFor(ctx, s, objectTypeId, objectId)
  const watched: WatchedRecording[] = []
  for (const email of emails) watched.push(...(await engagementFor(ctx, ID, email)).recordings.map((r) => ({ ...r })))
  watched.sort((a, b) => b.lastViewedAt.localeCompare(a.lastViewedAt))
  const recent = (await ctx.recent(8)).map((r) => ({ shareId: r.shareId, title: r.preview ? r.title : 'Shared recording', url: r.url, durationMs: r.durationMs }))
  sendJson(res, 200, { emails, watched, recent })
}

async function sendRecording(res: ServerResponse, body: string, ctx: AppContext, s: Settings): Promise<void> {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return sendJson(res, 400, { error: 'bad-json' })
  }
  const parsed = SendSchema.safeParse(json)
  if (!parsed.success) return sendJson(res, 400, { error: 'bad-request' })
  const { objectId, objectTypeId, shareId } = parsed.data
  const recent = await ctx.recent(50)
  const info = recent.find((r) => r.shareId === shareId) ?? (await ctx.lookup(`${ctx.publicBase}/v/${shareId}`))
  if (!info) return sendJson(res, 404, { error: 'recording-not-found' })
  const name = info.preview ? info.title : 'a recording'
  const note = await api(ctx, s, 'POST', '/crm/v3/objects/notes', {
    properties: { hs_timestamp: ctx.now().toISOString(), hs_note_body: `Sent ${name}: ${info.url}` },
  })
  const created = note?.ok ? z.object({ id: z.string() }).safeParse(await note.json().catch(() => undefined)) : undefined
  if (!created?.success) return sendJson(res, 502, { error: 'note-not-created' })
  const kind = objectTypeId === CONTACT_TYPE ? 'contacts' : 'deals'
  const assoc = await api(ctx, s, 'PUT', `/crm/v4/objects/notes/${created.data.id}/associations/default/${kind}/${encodeURIComponent(String(objectId))}`)
  if (!assoc?.ok) return sendJson(res, 502, { error: 'note-not-associated' })
  sendJson(res, 200, { ok: true, noteId: created.data.id, url: info.url })
}

export const hubspotApp: IntegrationApp = {
  id: ID,
  title: 'HubSpot',
  description: 'A card on Contact and Deal records showing which recordings the contact watched, a way to send one, and a "Watched a FormREC" entry on the contact timeline.',
  folder: 'apps/hubspot',
  fields: [
    { key: 'clientId', label: 'Client ID', required: true, help: 'From the app created with the project in apps/hubspot (see its INSTALL.md).' },
    { key: 'clientSecret', label: 'Client secret', secret: true, required: true, help: 'Also verifies the signature on every card request.' },
    { key: 'eventTemplateId', label: 'Timeline event template ID', required: true, help: 'The ID returned when you created the "Watched a FormREC" template.' },
    { key: 'apiBase', label: 'API base', help: 'Defaults to https://api.hubapi.com.' },
    { key: 'authBase', label: 'Authorize base', help: 'Defaults to https://app.hubspot.com.' },
  ],
  async handle(req, res, parts, url, ctx) {
    const [route] = parts
    if (req.method === 'GET' && route === 'connect') return await connect(res, ctx), true
    if (req.method === 'GET' && route === 'callback') return await callback(res, url, ctx), true
    if (route !== 'card' || (req.method !== 'GET' && req.method !== 'POST')) return false
    const s = settings(await ctx.config(ID))
    const body = req.method === 'POST' ? await readBody(req) : ''
    if (body === undefined) return sendJson(res, 413, { error: 'too-large' }), true
    const header = (name: string): string | undefined => (typeof req.headers[name] === 'string' ? req.headers[name] : undefined)
    const signed: SignedRequest = {
      method: req.method,
      uri: `${ctx.publicBase}${req.url ?? ''}`,
      body,
      timestamp: header('x-hubspot-request-timestamp'),
      signature: header('x-hubspot-signature-v3'),
    }
    if (!verifyV3(s.clientSecret, signed, ctx.now().getTime())) return sendJson(res, 401, { error: 'bad-signature' }), true
    if (req.method === 'GET') await cardData(res, url, ctx, s)
    else await sendRecording(res, body, ctx, s)
    return true
  },
  start(ctx) {
    const enqueue = serialQueue()
    ctx.on((event) => {
      enqueue(() => sendTimeline(ctx, event).catch((e: unknown) => ctx.log(ID, `timeline event failed: ${e instanceof Error ? e.message : String(e)}`)))
    })
  },
}

/**
 * The Salesforce app's server half ('salesforce'). Routes under /apps/salesforce/:
 * - GET connect: sends the owner to Salesforce's authorize endpoint (OAuth 2.0 web server flow with PKCE).
 * - GET callback: exchanges the code (with the PKCE code_verifier) for tokens and keeps them as app state.
 * - GET engagement?email=: what that person watched (views, completion, last viewed, play links), for the
 *   formrecPlayer Lightning web component through an Apex callout. Authenticated by the org's shared secret in the
 *   X-FormRec-Secret header, compared in constant time.
 * A viewed event with a known viewer email looks the person up (SOQL: Contact, then Lead, by Email) and logs a
 * completed Task "Watched <title> (NN%)" through the REST API; later events in the same visit update that Task.
 * Access tokens are refreshed with the refresh token when Salesforce answers 401.
 * Docs: OAuth web server flow, REST query resource, sobjects Task (see the report's SOURCES).
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AppContext, AppEvent, IntegrationApp } from './types.js'
import { engagementFor, newToken, recordView, redirect, safeEqual, saveEntry, sendJson, sendPage, serialQueue, viewerEmail } from './crm-common.js'

const ID = 'salesforce' as const
export const DEFAULT_LOGIN_URL = 'https://login.salesforce.com'
export const DEFAULT_API_VERSION = '62.0'
const SECRET_HEADER = 'x-formrec-secret'
const PENDING_TTL_MS = 15 * 60 * 1000

const TokensSchema = z.object({ accessToken: z.string(), refreshToken: z.string().optional(), instanceUrl: z.string() })
type Tokens = z.infer<typeof TokensSchema>
const PendingSchema = z.object({ items: z.array(z.object({ state: z.string(), verifier: z.string(), at: z.number() })) })
const TokenResponseSchema = z.object({ access_token: z.string(), refresh_token: z.string().optional(), instance_url: z.string() })
const QuerySchema = z.object({ records: z.array(z.object({ Id: z.string() })) })
const CreatedSchema = z.object({ id: z.string() })

interface Settings {
  clientId: string
  clientSecret: string
  loginUrl: string
  apiVersion: string
  engagementSecret: string
}

function settings(c: Record<string, string>): Settings {
  return {
    clientId: c.clientId ?? '',
    clientSecret: c.clientSecret ?? '',
    loginUrl: (c.loginUrl || DEFAULT_LOGIN_URL).replace(/\/+$/, ''),
    apiVersion: c.apiVersion || DEFAULT_API_VERSION,
    engagementSecret: c.engagementSecret ?? '',
  }
}

/** The PKCE code_challenge: the base64url SHA-256 of the verifier. */
export function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

/** A SOQL string literal's content: backslash and single quote escaped. */
export function soqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export function soqlFor(object: 'Contact' | 'Lead', email: string): string {
  const where = object === 'Lead' ? `Email = '${soqlString(email)}' AND IsConverted = false` : `Email = '${soqlString(email)}'`
  return `SELECT Id FROM ${object} WHERE ${where} ORDER BY LastModifiedDate DESC LIMIT 1`
}

/** The Task body for a watch: completed, due today, on the matching Contact or Lead. */
export function taskBody(whoId: string, event: Pick<AppEvent, 'title' | 'url'>, pct: number, today: string): Record<string, string> {
  return {
    Subject: `Watched ${event.title} (${Math.round(pct)}%)`,
    Status: 'Completed',
    Priority: 'Normal',
    ActivityDate: today,
    WhoId: whoId,
    Description: `Watched ${Math.round(pct)}% of ${event.title} in FormREC.\n${event.url}`,
  }
}

async function postToken(ctx: AppContext, s: Settings, params: Record<string, string>): Promise<Tokens | undefined> {
  const res = await ctx.fetch(`${s.loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  })
  if (!res.ok) return undefined
  const parsed = TokenResponseSchema.safeParse(await res.json().catch(() => undefined))
  if (!parsed.success) return undefined
  return { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token, instanceUrl: parsed.data.instance_url.replace(/\/+$/, '') }
}

async function refresh(ctx: AppContext, s: Settings, tokens: Tokens): Promise<Tokens | undefined> {
  if (!tokens.refreshToken) return undefined
  const next = await postToken(ctx, s, { grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: s.clientId, client_secret: s.clientSecret })
  if (!next) return undefined
  const merged = { ...next, refreshToken: next.refreshToken ?? tokens.refreshToken, instanceUrl: next.instanceUrl || tokens.instanceUrl }
  await ctx.writeState(ID, 'tokens', TokensSchema, merged)
  return merged
}

/** An authorised REST call; on 401 the access token is refreshed once and the call repeated. */
async function api(ctx: AppContext, s: Settings, method: string, pathAndQuery: string, body?: unknown): Promise<Response | undefined> {
  let tokens = await ctx.readState(ID, 'tokens', TokensSchema)
  if (!tokens) return undefined
  const call = (t: Tokens): Promise<Response> =>
    ctx.fetch(`${t.instanceUrl}/services/data/v${s.apiVersion}${pathAndQuery}`, {
      method,
      headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  let res = await call(tokens)
  if (res.status === 401) {
    tokens = await refresh(ctx, s, tokens)
    if (!tokens) return undefined
    res = await call(tokens)
  }
  return res
}

async function findWho(ctx: AppContext, s: Settings, email: string): Promise<string | undefined> {
  for (const object of ['Contact', 'Lead'] as const) {
    const res = await api(ctx, s, 'GET', `/query?${new URLSearchParams({ q: soqlFor(object, email) }).toString()}`)
    if (!res?.ok) continue
    const parsed = QuerySchema.safeParse(await res.json().catch(() => undefined))
    const id = parsed.success ? parsed.data.records[0]?.Id : undefined
    if (id) return id
  }
  return undefined
}

/** Log (or update) the Task for one viewed event. Never throws. */
async function logWatch(ctx: AppContext, event: AppEvent): Promise<void> {
  const email = viewerEmail(event)
  if (!email || event.type !== 'viewed') return
  const s = settings(await ctx.config(ID))
  if (!s.clientId) return
  const visit = await recordView(ctx, ID, email, event)
  const pct = visit.entry.bestPct
  if (!visit.isNewVisit && visit.entry.crmId) {
    const res = await api(ctx, s, 'PATCH', `/sobjects/Task/${encodeURIComponent(visit.entry.crmId)}`, {
      Subject: `Watched ${visit.entry.title} (${Math.round(pct)}%)`,
      Description: `Watched ${Math.round(pct)}% of ${visit.entry.title} in FormREC.\n${visit.entry.url}`,
    })
    if (!res?.ok) ctx.log(ID, `could not update the Task (${res?.status ?? 'no connection'})`)
    return
  }
  const who = await findWho(ctx, s, email)
  if (!who) {
    ctx.log(ID, 'no Contact or Lead matches the viewer; no Task logged')
    return
  }
  const res = await api(ctx, s, 'POST', '/sobjects/Task', taskBody(who, visit.entry, pct, ctx.now().toISOString().slice(0, 10)))
  const created = res?.ok ? CreatedSchema.safeParse(await res.json().catch(() => undefined)) : undefined
  if (!created?.success) {
    ctx.log(ID, `could not create the Task (${res?.status ?? 'no connection'})`)
    return
  }
  await saveEntry(ctx, ID, email, { ...visit.entry, crmId: created.data.id })
}

async function connect(res: ServerResponse, ctx: AppContext): Promise<void> {
  const s = settings(await ctx.config(ID))
  if (!s.clientId) return sendPage(res, 400, 'Set the Salesforce consumer key in FormREC Settings first.')
  const state = newToken(16)
  const verifier = newToken(48)
  const now = ctx.now().getTime()
  const old = (await ctx.readState(ID, 'oauth-pending', PendingSchema))?.items ?? []
  const items = [...old.filter((p) => now - p.at < PENDING_TTL_MS), { state, verifier, at: now }]
  await ctx.writeState(ID, 'oauth-pending', PendingSchema, { items })
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: s.clientId,
    redirect_uri: `${ctx.publicBase}/apps/salesforce/callback`,
    code_challenge: codeChallenge(verifier),
    state,
  })
  redirect(res, `${s.loginUrl}/services/oauth2/authorize?${q.toString()}`)
}

async function callback(res: ServerResponse, url: URL, ctx: AppContext): Promise<void> {
  const s = settings(await ctx.config(ID))
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const pending = (await ctx.readState(ID, 'oauth-pending', PendingSchema))?.items ?? []
  const mine = pending.find((p) => p.state === state && ctx.now().getTime() - p.at < PENDING_TTL_MS)
  if (!code || !mine) return sendPage(res, 400, 'This sign-in link is not valid or has expired. Start again from FormREC Settings.')
  await ctx.writeState(ID, 'oauth-pending', PendingSchema, { items: pending.filter((p) => p !== mine) })
  const tokens = await postToken(ctx, s, {
    grant_type: 'authorization_code',
    code,
    client_id: s.clientId,
    client_secret: s.clientSecret,
    redirect_uri: `${ctx.publicBase}/apps/salesforce/callback`,
    code_verifier: mine.verifier,
  })
  if (!tokens) return sendPage(res, 502, 'Salesforce did not accept the sign-in.')
  await ctx.writeState(ID, 'tokens', TokensSchema, tokens)
  sendPage(res, 200, 'FormREC is connected to Salesforce. You can close this page.')
}

async function engagement(req: IncomingMessage, res: ServerResponse, url: URL, ctx: AppContext): Promise<void> {
  const s = settings(await ctx.config(ID))
  if (!s.engagementSecret) return sendJson(res, 503, { error: 'not-configured' })
  const given = req.headers[SECRET_HEADER]
  if (typeof given !== 'string' || !safeEqual(given, s.engagementSecret)) return sendJson(res, 401, { error: 'unauthorized' })
  const email = (url.searchParams.get('email') ?? '').trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'email-required' })
  sendJson(res, 200, await engagementFor(ctx, ID, email))
}

export const salesforceApp: IntegrationApp = {
  id: ID,
  title: 'Salesforce',
  description: 'Shows who watched your recordings on Lead, Contact, Opportunity and Account records, and logs a completed Task when a known person watches.',
  folder: 'apps/salesforce',
  fields: [
    { key: 'clientId', label: 'Consumer key', required: true, help: 'From the External Client App or Connected App you create in Salesforce (see apps/salesforce/INSTALL.md).' },
    { key: 'clientSecret', label: 'Consumer secret', secret: true, required: true },
    { key: 'engagementSecret', label: 'Shared secret for the Lightning component', secret: true, required: true, help: 'The same value as the FormREC Relay external credential in Salesforce.' },
    { key: 'loginUrl', label: 'Login URL', help: 'https://login.salesforce.com, https://test.salesforce.com, or your My Domain.' },
    { key: 'apiVersion', label: 'REST API version', help: 'For example 62.0.' },
  ],
  async handle(req, res, parts, url, ctx) {
    const [route] = parts
    if (req.method === 'GET' && route === 'connect') return await connect(res, ctx), true
    if (req.method === 'GET' && route === 'callback') return await callback(res, url, ctx), true
    if (req.method === 'GET' && route === 'engagement') return await engagement(req, res, url, ctx), true
    return false
  },
  start(ctx) {
    const enqueue = serialQueue()
    ctx.on((event) => {
      enqueue(() => logWatch(ctx, event).catch((e: unknown) => ctx.log(ID, `watch not logged: ${e instanceof Error ? e.message : String(e)}`)))
    })
  },
}

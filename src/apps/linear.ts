/**
 * The Linear app's server half (apps/linear/INSTALL.md). Routes, under /apps/linear/:
 * - GET oauth/start: sends the owner to Linear's authorize page (scopes read, issues:create, comments:create;
 *   actor=app) with a one-use state.
 * - GET oauth/callback: exchanges the code at POST https://api.linear.app/oauth/token, asks Linear which workspace
 *   the token belongs to and keeps the token under that workspace's id (a stranger who completes the flow only adds
 *   a token for their own workspace, which no signed webhook of ours ever names).
 * - POST webhook: Linear's Issue and Comment deliveries. Linear-Signature is the hex HMAC-SHA256 of the raw body
 *   under the webhook's signing secret, and webhookTimestamp must be within a minute of now (Linear's replay rule).
 *   On create, a FormRec share link in the issue description or comment gets an attachment (GraphQL attachmentCreate:
 *   issueId, title, subtitle, url, iconUrl); Linear treats url plus issue as the identity, so repeating is an update.
 * Docs: linear.app/developers/webhooks, /attachments, /oauth-2-0-authentication.
 */
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { apiBase, CALL_TIMEOUT_MS, clock, findLinks, header, hmacHex, lookupAll, readRaw, safeEqual, sendJson } from './dev-common.js'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'

export const LINEAR_API = 'https://api.linear.app'
export const LINEAR_AUTHORIZE = 'https://linear.app/oauth/authorize'
export const SCOPES = 'read,issues:create,comments:create'
const REPLAY_WINDOW_MS = 60_000
const STATE_TTL_MS = 10 * 60_000

const Tokens = z.object({
  workspaces: z.record(z.string(), z.object({ accessToken: z.string(), refreshToken: z.string().optional(), expiresAt: z.string() })),
})
const Pending = z.object({ states: z.record(z.string(), z.string()) })

const Payload = z.object({
  action: z.string(),
  type: z.string(),
  organizationId: z.string().optional(),
  webhookTimestamp: z.number(),
  data: z.object({ id: z.string().optional(), issueId: z.string().optional(), description: z.string().nullable().optional(), body: z.string().nullable().optional() }),
})

export const ATTACHMENT_CREATE = `mutation FormRecAttachment($input: AttachmentCreateInput!) {
  attachmentCreate(input: $input) { success attachment { id } }
}`

export function validSignature(secret: string, body: Buffer, given: string): boolean {
  return secret !== '' && safeEqual(hmacHex(secret, body), given)
}

/** What the issue shows: the title and the duration, or just that it is a FormRec when the share hides previews. */
export function attachmentInput(issueId: string, info: AppShareInfo): Record<string, string> {
  return {
    issueId,
    title: info.preview && info.title ? info.title.slice(0, 120) : 'FormREC recording',
    subtitle: info.preview ? `FormREC, ${clock(info.durationMs)}` : 'FormREC recording',
    url: info.url,
  }
}

async function form(ctx: AppContext, base: string, params: Record<string, string>): Promise<Response> {
  return ctx.fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
}

const TokenResponse = z.object({ access_token: z.string(), refresh_token: z.string().optional(), expires_in: z.number().optional() })

async function graphql(ctx: AppContext, base: string, token: string, query: string, variables: unknown): Promise<unknown> {
  const res = await ctx.fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`GraphQL: HTTP ${res.status}`)
  const body = z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() }).parse(await res.json())
  if (body.errors?.length) throw new Error('GraphQL returned errors')
  return body.data
}

async function oauthStart(res: Parameters<NonNullable<IntegrationApp['handle']>>[1], ctx: AppContext, cfg: Record<string, string>): Promise<void> {
  if (!cfg.clientId) return sendJson(res, 400, { error: 'set the client id first' })
  const state = randomBytes(16).toString('base64url')
  const now = ctx.now().getTime()
  const pending = (await ctx.readState('linear', 'oauth', Pending)) ?? { states: {} }
  const fresh = Object.fromEntries(Object.entries(pending.states).filter(([, at]) => now - Date.parse(at) < STATE_TTL_MS))
  await ctx.writeState('linear', 'oauth', Pending, { states: { ...fresh, [state]: ctx.now().toISOString() } })
  const u = new URL(LINEAR_AUTHORIZE)
  u.search = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: `${ctx.publicBase}/apps/linear/oauth/callback`, response_type: 'code', scope: SCOPES, actor: 'app', state }).toString()
  res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' })
  res.end()
}

async function oauthCallback(res: Parameters<NonNullable<IntegrationApp['handle']>>[1], url: URL, ctx: AppContext, cfg: Record<string, string>): Promise<void> {
  const code = url.searchParams.get('code') ?? ''
  const state = url.searchParams.get('state') ?? ''
  const pending = (await ctx.readState('linear', 'oauth', Pending)) ?? { states: {} }
  const issued = pending.states[state]
  if (!code || !issued || ctx.now().getTime() - Date.parse(issued) > STATE_TTL_MS) return sendJson(res, 400, { error: 'unknown or expired state' })
  const { [state]: _used, ...rest } = pending.states
  await ctx.writeState('linear', 'oauth', Pending, { states: rest })
  const base = apiBase(cfg.apiBase, LINEAR_API)
  const t = await form(ctx, base, {
    code,
    redirect_uri: `${ctx.publicBase}/apps/linear/oauth/callback`,
    client_id: cfg.clientId ?? '',
    client_secret: cfg.clientSecret ?? '',
    grant_type: 'authorization_code',
  })
  if (!t.ok) return sendJson(res, 502, { error: 'Linear refused the code' })
  const token = TokenResponse.parse(await t.json())
  const data = z.object({ organization: z.object({ id: z.string() }) }).parse(await graphql(ctx, base, token.access_token, '{ organization { id } }', {}))
  const old = (await ctx.readState('linear', 'tokens', Tokens)) ?? { workspaces: {} }
  const expiresAt = new Date(ctx.now().getTime() + (token.expires_in ?? 86_399) * 1000).toISOString()
  await ctx.writeState('linear', 'tokens', Tokens, { workspaces: { ...old.workspaces, [data.organization.id]: { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt } } })
  const text = 'FormREC is connected to Linear. You can close this tab.'
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(text)
}

/** The workspace's token, refreshed first when it has expired (refresh tokens rotate). */
async function tokenFor(ctx: AppContext, base: string, cfg: Record<string, string>, workspace: string): Promise<string | undefined> {
  const all = (await ctx.readState('linear', 'tokens', Tokens)) ?? { workspaces: {} }
  const t = all.workspaces[workspace]
  if (!t) return undefined
  if (Date.parse(t.expiresAt) - 60_000 > ctx.now().getTime()) return t.accessToken
  if (!t.refreshToken) return undefined
  const r = await form(ctx, base, { grant_type: 'refresh_token', refresh_token: t.refreshToken, client_id: cfg.clientId ?? '', client_secret: cfg.clientSecret ?? '' })
  if (!r.ok) return undefined
  const n = TokenResponse.parse(await r.json())
  const expiresAt = new Date(ctx.now().getTime() + (n.expires_in ?? 86_399) * 1000).toISOString()
  await ctx.writeState('linear', 'tokens', Tokens, { workspaces: { ...all.workspaces, [workspace]: { accessToken: n.access_token, refreshToken: n.refresh_token ?? t.refreshToken, expiresAt } } })
  return n.access_token
}

async function webhook(req: Parameters<NonNullable<IntegrationApp['handle']>>[0], res: Parameters<NonNullable<IntegrationApp['handle']>>[1], ctx: AppContext, cfg: Record<string, string>): Promise<void> {
  const raw = await readRaw(req)
  if (!raw) return sendJson(res, 413, { error: 'too large' })
  if (!validSignature(cfg.webhookSecret ?? '', raw, header(req, 'linear-signature'))) return sendJson(res, 401, { error: 'bad signature' })
  let json: unknown
  try {
    json = JSON.parse(raw.toString('utf8'))
  } catch {
    return sendJson(res, 400, { error: 'not JSON' })
  }
  const parsed = Payload.safeParse(json)
  if (!parsed.success) return sendJson(res, 400, { error: 'unreadable payload' })
  const p = parsed.data
  if (Math.abs(ctx.now().getTime() - p.webhookTimestamp) > REPLAY_WINDOW_MS) return sendJson(res, 400, { error: 'stale delivery' })
  const issueId = p.type === 'Issue' ? p.data.id : p.type === 'Comment' ? p.data.issueId : undefined
  const text = p.type === 'Issue' ? p.data.description : p.data.body
  if (p.action !== 'create' || !issueId || !p.organizationId) return sendJson(res, 200, { ignored: true })
  const links = findLinks(text ?? '', ctx.publicBase)
  if (links.length === 0) return sendJson(res, 200, { ignored: true })
  const base = apiBase(cfg.apiBase, LINEAR_API)
  try {
    const token = await tokenFor(ctx, base, cfg, p.organizationId)
    if (!token) return sendJson(res, 200, { ignored: 'workspace not connected' })
    const infos = await lookupAll(links, (l) => ctx.lookup(l))
    for (const info of infos) {
      const input = { ...attachmentInput(issueId, info), iconUrl: `${ctx.publicBase}/brand/mark-dark-128.png` }
      await graphql(ctx, base, token, ATTACHMENT_CREATE, { input })
    }
    return sendJson(res, 200, { attached: infos.length })
  } catch (err) {
    ctx.log('linear', `attachment failed: ${(err as Error).message}`)
    return sendJson(res, 502, { error: 'could not attach the recording' })
  }
}

export const linearApp: IntegrationApp = {
  id: 'linear',
  title: 'Linear',
  description: 'A FormREC link in a Linear issue or comment becomes a FormREC card on the issue.',
  folder: 'apps/linear',
  fields: [
    { key: 'clientId', label: 'OAuth client id', required: true },
    { key: 'clientSecret', label: 'OAuth client secret', secret: true, required: true },
    { key: 'webhookSecret', label: 'Webhook signing secret', secret: true, required: true },
    { key: 'apiBase', label: 'API address', help: 'Leave empty for Linear.' },
  ],
  async handle(req, res, parts, url, ctx) {
    const cfg = await ctx.config('linear')
    if (parts[0] === 'webhook' && parts.length === 1 && req.method === 'POST') {
      await webhook(req, res, ctx, cfg)
      return true
    }
    if (parts[0] === 'oauth' && parts.length === 2 && req.method === 'GET') {
      if (parts[1] === 'start') await oauthStart(res, ctx, cfg)
      else if (parts[1] === 'callback') await oauthCallback(res, url, ctx, cfg)
      else return false
      return true
    }
    return false
  },
}

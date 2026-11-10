/**
 * Notion (Loom R4-76): the server half of FormRec's Notion Link Preview, answering /apps/notion/... on the public server.
 *
 * What Notion's public developer documentation describes (https://developers.notion.com/guides/link-previews/introduction
 * and https://developers.notion.com/reference/unfurl-attribute-object): a Link Preview is rendered from an array of
 * unfurl attribute objects, which must include a `title` and a `dev` attribute; the source service authenticates the
 * user with OAuth 2.0; the source service tells Notion when a preview changes and Notion tells it when a preview is
 * deleted. Link Previews exist for "selected partner services": the documentation gives no self-serve way to register
 * one, and does not publish the callback paths, the request body Notion sends, or the token exchange it performs. So
 * this file builds, and tests, the documented part (the attribute array, with the documented types, sections and
 * limits) behind a standard OAuth 2.0 authorization-code flow (RFC 6749, https://www.oauth.com/), and the paths below
 * are FormRec's own. Notion's partner approval is what connects them (apps/notion/README.md lists what to ask for).
 *
 *   GET  /apps/notion/unfurl?url=<share link>        the unfurl attributes {"attributes":[...]} (POST {"url"} too)
 *   GET  /apps/notion/oauth/authorize?response_type=code&client_id=&redirect_uri=&state=   redirects with a code
 *   POST /apps/notion/oauth/token                    grant_type=authorization_code (form body; client in Basic or body)
 *   POST /apps/notion/preview-deleted                acknowledges a deleted preview (nothing is subscribed per preview)
 *
 * unfurl needs an access token from the token endpoint. Authorize asks nobody: what unfurl returns is what the share's
 * previews setting lets anyone with the link see (a protected share gets a generic title and no picture or player), so
 * a token grants nothing a link does not. Client id and secret and the redirect URI come from Settings; the secret is
 * compared in constant time, the redirect URI must match exactly, codes live five minutes and work once, and only
 * hashes of codes and tokens are stored.
 */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'
import { bearer, readBody, safeEqual, safeEqualAny, sha256 } from './token-check.js'

const CODE_TTL_MS = 5 * 60_000
const TOKEN_TTL_MS = 365 * 24 * 3600_000
const MAX_TOKENS = 50

const StateSchema = z.object({
  codes: z.array(z.object({ hash: z.string(), until: z.number(), redirectUri: z.string() })).max(50).default([]),
  tokens: z.array(z.object({ hash: z.string(), until: z.number() })).max(MAX_TOKENS).default([]),
})
type State = z.infer<typeof StateSchema>
const STATE = 'oauth.json'

const hex = (value: string): string => sha256(value).toString('hex')
const fresh = (prefix: string): string => `${prefix}${randomBytes(32).toString('base64url')}`

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

function oauthError(res: ServerResponse, status: number, error: string, description: string): void {
  send(res, status, { error, error_description: description })
}

async function readState(ctx: AppContext): Promise<State> {
  return (await ctx.readState('notion', STATE, StateSchema)) ?? StateSchema.parse({})
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/**
 * The array of unfurl attribute objects for one share (shapes from the Unfurl attribute reference): `title` (inline,
 * sub-type title, section title) and `dev` (inline plain_text, section secondary) are always there; the length is a
 * plain_text in section primary; the summary a plain_text in body; the picture an embed image (section entity); the
 * player an embed html (an iframe at src_url, section embed), or the MP4 as an embed video when the share lets
 * products play it. A share whose previews are hidden gets the generic title and nothing else.
 */
export function unfurlAttributes(info: AppShareInfo): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [
    { id: 'title', name: 'Title', type: 'inline', inline: { title: { value: (info.preview ? info.title : 'A FormRec recording').slice(0, 200), section: 'title' } } },
    { id: 'dev', name: 'Developer Name', type: 'inline', inline: { plain_text: { value: 'FormRec', section: 'secondary' } } },
  ]
  if (!info.preview) return out
  out.push({ id: 'duration', name: 'Length', type: 'inline', inline: { plain_text: { value: clock(info.durationMs), section: 'primary' } } })
  if (info.summary) out.push({ id: 'summary', name: 'Summary', type: 'inline', inline: { plain_text: { value: info.summary.slice(0, 500), section: 'body' } } })
  if (info.posterUrl) out.push({ id: 'poster', name: 'Poster', type: 'embed', embed: { src_url: info.posterUrl, image: { section: 'entity' } } })
  out.push(info.videoUrl
    ? { id: 'player', name: 'Video', type: 'embed', embed: { src_url: info.videoUrl, video: { section: 'embed' } } }
    : { id: 'player', name: 'Player', type: 'embed', embed: { src_url: info.embedUrl, html: { section: 'embed' } } })
  return out
}

async function authorized(req: IncomingMessage, ctx: AppContext): Promise<boolean> {
  const token = bearer(req)
  if (!token) return false
  const now = ctx.now().getTime()
  const state = await readState(ctx)
  return safeEqualAny(hex(token), state.tokens.filter((t) => t.until > now).map((t) => t.hash))
}

async function unfurl(req: IncomingMessage, res: ServerResponse, url: URL, ctx: AppContext): Promise<void> {
  if (!(await authorized(req, ctx))) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="formrec-notion"')
    return oauthError(res, 401, 'invalid_token', 'Send the access token the token endpoint gave as a Bearer token.')
  }
  let link = url.searchParams.get('url') ?? ''
  if (req.method === 'POST') {
    let raw: unknown
    try {
      raw = JSON.parse((await readBody(req, 16 * 1024)) || '{}')
    } catch {
      raw = undefined
    }
    const body = z.object({ url: z.string().max(2000) }).safeParse(raw)
    if (!body.success) return send(res, 400, { error: 'send {"url": "<a FormRec link>"}' })
    link = body.data.url
  }
  const info = link ? await ctx.lookup(link) : undefined
  if (!info) return send(res, 404, { error: 'not a FormRec share link' })
  send(res, 200, { url: info.url, attributes: unfurlAttributes(info) })
}

async function authorize(res: ServerResponse, url: URL, ctx: AppContext): Promise<void> {
  const config = await ctx.config('notion')
  const q = url.searchParams
  if (!config['clientId'] || !config['redirectUri']) return oauthError(res, 503, 'temporarily_unavailable', 'The Notion app is not set up: add the client id, secret and redirect URI in Settings.')
  // Nothing is redirected until the client and the redirect URI are known: an unknown one gets an error page, not a redirect.
  if (!safeEqual(q.get('client_id') ?? '', config['clientId']) || q.get('redirect_uri') !== config['redirectUri']) return oauthError(res, 400, 'invalid_request', 'Unknown client or redirect URI.')
  let target: URL
  try {
    target = new URL(config['redirectUri'])
  } catch {
    return oauthError(res, 503, 'temporarily_unavailable', 'The redirect URI in Settings is not a URL.')
  }
  if (q.get('state')) target.searchParams.set('state', q.get('state')!.slice(0, 500))
  if (q.get('response_type') !== 'code') {
    target.searchParams.set('error', 'unsupported_response_type')
    return void res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' }).end()
  }
  const code = fresh('frc_')
  const state = await readState(ctx)
  const now = ctx.now().getTime()
  await ctx.writeState('notion', STATE, StateSchema, { ...state, codes: [...state.codes.filter((c) => c.until > now), { hash: hex(code), until: now + CODE_TTL_MS, redirectUri: config['redirectUri'] }].slice(-50) })
  target.searchParams.set('code', code)
  res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' }).end()
}

/** RFC 6749 section 2.3.1: the client may authenticate with HTTP Basic or with client_id and client_secret in the body. */
function clientOf(req: IncomingMessage, form: URLSearchParams): { id: string; secret: string } {
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization ?? '').trim())
  if (basic) {
    const text = Buffer.from(basic[1]!, 'base64').toString('utf8')
    const at = text.indexOf(':')
    if (at > 0) return { id: decodeURIComponent(text.slice(0, at)), secret: decodeURIComponent(text.slice(at + 1)) }
  }
  return { id: form.get('client_id') ?? '', secret: form.get('client_secret') ?? '' }
}

async function token(req: IncomingMessage, res: ServerResponse, ctx: AppContext): Promise<void> {
  const config = await ctx.config('notion')
  const form = new URLSearchParams(await readBody(req, 16 * 1024))
  const client = clientOf(req, form)
  const knownClient = Boolean(config['clientId']) && safeEqual(client.id, config['clientId']!)
  // Both checks always run, so a wrong id and a wrong secret look the same and take the same time.
  const knownSecret = safeEqual(client.secret, config['clientSecret'] ?? '')
  if (!knownClient || !knownSecret) return oauthError(res, 401, 'invalid_client', 'Client authentication failed.')
  if (form.get('grant_type') !== 'authorization_code') return oauthError(res, 400, 'unsupported_grant_type', 'Only authorization_code is supported.')
  const state = await readState(ctx)
  const now = ctx.now().getTime()
  const given = hex(form.get('code') ?? '')
  const match = state.codes.find((c) => c.until > now && safeEqual(given, c.hash))
  // The code is spent whether or not the rest matches (RFC 6749 section 4.1.2).
  const rest = state.codes.filter((c) => c !== match && c.until > now)
  if (!match || form.get('redirect_uri') !== match.redirectUri) {
    await ctx.writeState('notion', STATE, StateSchema, { ...state, codes: rest })
    return oauthError(res, 400, 'invalid_grant', 'The code is unknown, used, expired, or for another redirect URI.')
  }
  const access = fresh('frn_')
  await ctx.writeState('notion', STATE, StateSchema, { codes: rest, tokens: [...state.tokens.filter((t) => t.until > now), { hash: hex(access), until: now + TOKEN_TTL_MS }].slice(-MAX_TOKENS) })
  send(res, 200, { access_token: access, token_type: 'bearer', expires_in: Math.floor(TOKEN_TTL_MS / 1000) })
}

export const notionApp: IntegrationApp = {
  id: 'notion',
  title: 'Notion',
  description: 'Pasted FormRec links unfurl in Notion with the title, length, poster and a player (Link Preview, once Notion approves it), and published pages embed the player.',
  folder: 'apps/notion',
  fields: [
    { key: 'clientId', label: 'OAuth client ID', help: 'Chosen by you and given to Notion with the connection; any 20 to 64 character string.', required: true },
    { key: 'clientSecret', label: 'OAuth client secret', secret: true, help: 'At least 32 random characters, given to Notion with the connection.', required: true },
    { key: 'redirectUri', label: 'Redirect URI', help: 'The OAuth redirect URI Notion gives you for the Link Preview connection.', required: true },
  ],
  async handle(req, res, parts, url, ctx) {
    const [route, sub] = parts
    const method = req.method ?? 'GET'
    if (route === 'unfurl' && parts.length === 1 && (method === 'GET' || method === 'POST')) return (await unfurl(req, res, url, ctx), true)
    if (route === 'oauth' && sub === 'authorize' && parts.length === 2 && method === 'GET') return (await authorize(res, url, ctx), true)
    if (route === 'oauth' && sub === 'token' && parts.length === 2 && method === 'POST') return (await token(req, res, ctx), true)
    if (route === 'preview-deleted' && parts.length === 1 && method === 'POST') {
      if (!(await authorized(req, ctx))) return (oauthError(res, 401, 'invalid_token', 'Send the access token as a Bearer token.'), true)
      res.writeHead(204, { 'Cache-Control': 'no-store' }).end()
      return true
    }
    return false
  },
}

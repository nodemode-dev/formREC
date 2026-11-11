/**
 * The Slack app, server half (R3-23): what Slack calls, under /apps/slack/ on the public server.
 *
 *   POST /apps/slack/events        Events API: url_verification, link_shared (chat.unfurl with a video block), app_home_opened (views.publish)
 *   POST /apps/slack/command       the /formrec slash command: no text lists recent shares, a link posts it, "record" links the recorder
 *   POST /apps/slack/interactive   block_actions from the buttons in the share list (post that share to the channel)
 *   GET  /apps/slack/install       redirects to Slack's OAuth v2 authorize page
 *   GET  /apps/slack/oauth         the redirect URL: oauth.v2.access, then the bot token is kept per team
 *   GET  /apps/slack/record        redirects to formrec://record?mode=screen (Slack only links http(s) reliably)
 *
 * Every POST is verified first (https://docs.slack.dev/authentication/verifying-requests-from-slack/): v0 HMAC-SHA256
 * over "v0:<timestamp>:<raw body>" with the signing secret, a 5 minute window, a timing-safe compare. Slack wants
 * 200 within 3 seconds, so the work that calls Slack back runs after the answer.
 * Notifications: AppContext events (viewed, commented, reacted, replied) become a DM to the person who installed
 * the app, or a post in the configured channel, with a link at the moment in the recording.
 * Slack's API base is the config field api_base (default https://slack.com/api) so tests can point it at a fake.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { timeParam } from '../features/share/model.js'
import type { AppContext, AppEvent, AppShareInfo, IntegrationApp } from './types.js'

const DEFAULT_API = 'https://slack.com/api'
const AUTHORIZE = 'https://slack.com/oauth/v2/authorize'
/** Bot scopes the app uses, each for a call named next to it. */
export const SCOPES = ['links:read', 'links:write', 'links.embed:write', 'commands', 'chat:write', 'im:write'] as const
const WINDOW_SECONDS = 300
const BODY_LIMIT = 1024 * 1024
const BUTTON = 'formrec_post'

const InstallSchema = z.object({
  teamId: z.string(),
  teamName: z.string().default(''),
  botToken: z.string(),
  botUserId: z.string().default(''),
  installerId: z.string().default(''),
  installedAt: z.string(),
})
type Install = z.infer<typeof InstallSchema>
const InstallsSchema = z.object({ teams: z.record(z.string(), InstallSchema).default({}) })

/** Slack's signature check. */
export function verifySignature(secret: string, timestamp: string | undefined, signature: string | undefined, body: string, nowMs: number): boolean {
  if (!secret || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > WINDOW_SECONDS) return false
  const expected = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`)
  const given = Buffer.from(signature)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** Sign a body the way Slack does (used by tests and by the OAuth state). */
export function sign(secret: string, timestamp: string, body: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name]
  return Array.isArray(v) ? v[0] : v
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > BODY_LIMIT) return undefined
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
  return true
}

function text(res: ServerResponse, status: number, body: string): true {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(body)
  return true
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Slack's mrkdwn treats only &, < and > as markup. */
export function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const cut = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}...`)

// ---- Slack Web API -------------------------------------------------------------------------------------------

interface Settings { clientId: string; clientSecret: string; signingSecret: string; channel: string; api: string }

async function settingsOf(ctx: AppContext): Promise<Settings> {
  const c = await ctx.config('slack')
  return {
    clientId: c.client_id ?? '',
    clientSecret: c.client_secret ?? '',
    signingSecret: c.signing_secret ?? '',
    channel: (c.notification_channel ?? '').trim(),
    api: (c.api_base || DEFAULT_API).replace(/\/+$/, ''),
  }
}

interface SlackReply { ok: boolean; error?: string; [key: string]: unknown }

/** A Web API method with a JSON body and the bot token in the Authorization header (https://docs.slack.dev/apis/web-api/). */
async function call(ctx: AppContext, s: Settings, method: string, token: string, body: Record<string, unknown>): Promise<SlackReply> {
  try {
    const res = await ctx.fetch(`${s.api}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    const reply = (await res.json()) as SlackReply
    if (!reply.ok) ctx.log('slack', `${method} failed: ${reply.error ?? res.status}`)
    return reply
  } catch (error) {
    ctx.log('slack', `${method} failed: ${(error as Error).message}`)
    return { ok: false, error: 'request_failed' }
  }
}

/** response_url is Slack's own webhook: only hooks.slack.com, or the overridden API's origin, may be posted to. */
function responseUrlOk(raw: string, s: Settings): boolean {
  try {
    const u = new URL(raw)
    return (u.protocol === 'https:' && u.hostname === 'hooks.slack.com') || u.origin === new URL(s.api).origin
  } catch {
    return false
  }
}

async function respond(ctx: AppContext, s: Settings, url: string, body: Record<string, unknown>): Promise<void> {
  if (!responseUrlOk(url, s)) return ctx.log('slack', 'refused a response_url that is not Slack')
  await ctx.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) }).catch((e: Error) => ctx.log('slack', `response_url failed: ${e.message}`))
}

// ---- blocks --------------------------------------------------------------------------------------------------

/** The video block (https://docs.slack.dev/reference/block-kit/blocks/video-block): video_url is the /e/ player, which Slack frames. */
export function videoBlock(info: AppShareInfo): Record<string, unknown> | undefined {
  const thumb = info.posterUrl ?? info.gifUrl
  if (!info.preview || !thumb) return undefined
  return {
    type: 'video',
    title: { type: 'plain_text', text: cut(info.title || 'Recording', 199) },
    title_url: info.url,
    description: { type: 'plain_text', text: cut(info.summary || `${clock(info.durationMs)} recording`, 199) },
    video_url: info.embedUrl,
    alt_text: cut(`${info.title || 'Recording'} (${clock(info.durationMs)})`, 199),
    thumbnail_url: thumb,
    provider_name: 'FormRec',
    ...(info.ownerName ? { author_name: cut(info.ownerName, 49) } : {}),
  }
}

/** What an unfurl shows for a share: the video, a titled link without a picture, or (preview false) the bare link. */
export function unfurlBlocks(info: AppShareInfo): Record<string, unknown>[] {
  if (!info.preview) return [{ type: 'section', text: { type: 'mrkdwn', text: `<${info.url}>` } }]
  const video = videoBlock(info)
  if (video) return [video]
  return [{ type: 'section', text: { type: 'mrkdwn', text: `*<${info.url}|${escape(info.title)}>*  ${clock(info.durationMs)}` } }]
}

function shareRow(info: AppShareInfo): Record<string, unknown> {
  const label = info.preview ? `*${escape(info.title)}*  ${clock(info.durationMs)}\n<${info.url}>` : `<${info.url}>`
  return {
    type: 'section',
    text: { type: 'mrkdwn', text: label },
    accessory: { type: 'button', action_id: BUTTON, text: { type: 'plain_text', text: 'Post' }, value: info.shareId },
  }
}

async function shareList(ctx: AppContext): Promise<{ text: string; blocks: Record<string, unknown>[] }> {
  const recent = await ctx.recent(8)
  if (recent.length === 0) return { text: 'No shared recordings yet.', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'No shared recordings yet. Share one in FormRec, then run `/formrec` again.' } }] }
  return {
    text: 'Recent FormRec shares',
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*Recent FormRec shares.* Post one to this channel:' } }, ...recent.map(shareRow)],
  }
}

function recorderLink(ctx: AppContext): string {
  return `${ctx.publicBase}/apps/slack/record`
}

// ---- installations -------------------------------------------------------------------------------------------

async function installs(ctx: AppContext): Promise<Record<string, Install>> {
  return (await ctx.readState('slack', 'installations', InstallsSchema))?.teams ?? {}
}

async function installFor(ctx: AppContext, teamId: string | undefined): Promise<Install | undefined> {
  return teamId ? (await installs(ctx))[teamId] : undefined
}

// ---- events --------------------------------------------------------------------------------------------------

const seenEvents = new Map<string, number>()

function fresh(id: string, nowMs: number): boolean {
  for (const [k, at] of seenEvents) if (nowMs - at > WINDOW_SECONDS * 1000) seenEvents.delete(k)
  if (seenEvents.has(id)) return false
  seenEvents.set(id, nowMs)
  return true
}

const LinkShared = z.object({
  type: z.literal('link_shared'),
  channel: z.string().optional(),
  message_ts: z.string().optional(),
  unfurl_id: z.string().optional(),
  source: z.string().optional(),
  links: z.array(z.object({ url: z.string(), domain: z.string().optional() })).max(50),
})
const HomeOpened = z.object({ type: z.literal('app_home_opened'), user: z.string(), tab: z.string().optional() })

async function unfurl(ctx: AppContext, s: Settings, install: Install, event: z.infer<typeof LinkShared>): Promise<void> {
  const unfurls: Record<string, { blocks: Record<string, unknown>[] }> = {}
  for (const link of event.links) {
    const info = await ctx.lookup(link.url).catch(() => undefined)
    if (info) unfurls[link.url] = { blocks: unfurlBlocks(info) }
  }
  if (Object.keys(unfurls).length === 0) return
  const where = event.channel && event.message_ts ? { channel: event.channel, ts: event.message_ts } : event.unfurl_id && event.source ? { unfurl_id: event.unfurl_id, source: event.source } : undefined
  if (!where) return ctx.log('slack', 'link_shared named neither channel and ts nor unfurl_id and source')
  await call(ctx, s, 'chat.unfurl', install.botToken, { ...where, unfurls })
}

async function publishHome(ctx: AppContext, s: Settings, install: Install, user: string): Promise<void> {
  const recent = await ctx.recent(10)
  const blocks: Record<string, unknown>[] = [
    { type: 'header', text: { type: 'plain_text', text: 'Recent recordings' } },
    ...(recent.length === 0
      ? [{ type: 'section', text: { type: 'mrkdwn', text: 'Nothing shared yet. Share a recording in FormRec and it appears here.' } }]
      : recent.map((info) => ({ type: 'section', text: { type: 'mrkdwn', text: info.preview ? `*<${info.url}|${escape(info.title)}>*  ${clock(info.durationMs)}` : `<${info.url}>` } }))),
    { type: 'divider' },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `Record something new: <${recorderLink(ctx)}|open the FormRec recorder>, or type \`/formrec\` in any channel.` }] },
  ]
  await call(ctx, s, 'views.publish', install.botToken, { user_id: user, view: { type: 'home', blocks } })
}

async function onEvent(ctx: AppContext, s: Settings, payload: Record<string, unknown>): Promise<void> {
  const install = await installFor(ctx, payload.team_id as string | undefined)
  if (!install) return ctx.log('slack', `an event from team ${String(payload.team_id)}, which has not installed the app`)
  const linkShared = LinkShared.safeParse(payload.event)
  if (linkShared.success) return unfurl(ctx, s, install, linkShared.data)
  const home = HomeOpened.safeParse(payload.event)
  if (home.success && home.data.tab !== 'messages') return publishHome(ctx, s, install, home.data.user)
}

// ---- slash command and buttons -------------------------------------------------------------------------------

/** A pasted link as Slack hands it over: raw, or wrapped as <url> or <url|label>. */
function linkOf(input: string): string {
  const m = /^<([^|>]+)(?:\|[^>]*)?>$/.exec(input.trim())
  return (m ? m[1]! : input.trim())
}

async function onCommand(ctx: AppContext, s: Settings, form: URLSearchParams): Promise<void> {
  const url = form.get('response_url') ?? ''
  const arg = linkOf(form.get('text') ?? '')
  if (arg === '') {
    const list = await shareList(ctx)
    return respond(ctx, s, url, { response_type: 'ephemeral', ...list })
  }
  if (arg.toLowerCase() === 'record') {
    const link = recorderLink(ctx)
    return respond(ctx, s, url, { response_type: 'ephemeral', text: `Open the FormRec recorder: ${link}`, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `<${link}|Open the FormRec recorder> on your computer, record, then share it and paste the link here.` } }] })
  }
  const info = await ctx.lookup(arg).catch(() => undefined)
  if (!info) return respond(ctx, s, url, { response_type: 'ephemeral', text: 'That is not a link to a recording this FormRec shares. Run `/formrec` for the recent ones.' })
  return respond(ctx, s, url, { response_type: 'in_channel', text: info.preview ? `${info.title}: ${info.url}` : info.url, blocks: unfurlBlocks(info) })
}

async function onInteractive(ctx: AppContext, s: Settings, payload: Record<string, unknown>): Promise<void> {
  const url = String(payload.response_url ?? '')
  const action = (payload.actions as { action_id?: string; value?: string }[] | undefined)?.find((a) => a.action_id === BUTTON)
  if (payload.type !== 'block_actions' || !action?.value) return
  const info = await ctx.lookup(`${ctx.publicBase}/v/${action.value}`).catch(() => undefined)
  if (!info) return respond(ctx, s, url, { response_type: 'ephemeral', replace_original: false, text: 'That share is no longer available.' })
  return respond(ctx, s, url, { response_type: 'in_channel', replace_original: false, text: info.preview ? `${info.title}: ${info.url}` : info.url, blocks: unfurlBlocks(info) })
}

// ---- OAuth ---------------------------------------------------------------------------------------------------

function stateFor(secret: string, nowMs: number): string {
  const t = String(Math.floor(nowMs / 1000))
  return `${t}.${createHmac('sha256', secret).update(`state:${t}`).digest('hex').slice(0, 32)}`
}

function stateOk(secret: string, state: string, nowMs: number): boolean {
  const [t, mac] = state.split('.')
  if (!t || !mac || !/^\d{1,12}$/.test(t) || Math.abs(nowMs / 1000 - Number(t)) > 600) return false
  const expected = Buffer.from(createHmac('sha256', secret).update(`state:${t}`).digest('hex').slice(0, 32))
  return mac.length === expected.length && timingSafeEqual(Buffer.from(mac), expected)
}

const OAuthReply = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  access_token: z.string().optional(),
  bot_user_id: z.string().optional(),
  team: z.object({ id: z.string(), name: z.string().optional() }).nullish(),
  authed_user: z.object({ id: z.string() }).nullish(),
})

async function oauth(ctx: AppContext, s: Settings, res: ServerResponse, url: URL): Promise<true> {
  const page = (status: number, message: string): true => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(`<!doctype html><meta charset="utf-8"><title>FormRec for Slack</title><p>${message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`)
    return true
  }
  if (url.searchParams.get('error')) return page(400, `Slack did not install the app: ${url.searchParams.get('error')}.`)
  const code = url.searchParams.get('code')
  if (!code || !stateOk(s.signingSecret, url.searchParams.get('state') ?? '', ctx.now().getTime())) return page(400, 'This install link is not valid or has expired. Start again from the install link.')
  const basic = Buffer.from(`${encodeURIComponent(s.clientId)}:${encodeURIComponent(s.clientSecret)}`).toString('base64')
  const form = new URLSearchParams({ code, redirect_uri: `${ctx.publicBase}/apps/slack/oauth` })
  let reply: z.infer<typeof OAuthReply>
  try {
    const r = await ctx.fetch(`${s.api}/oauth.v2.access`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` }, body: form.toString() })
    reply = OAuthReply.parse(await r.json())
  } catch (error) {
    ctx.log('slack', `oauth.v2.access failed: ${(error as Error).message}`)
    return page(502, 'Slack could not be reached to finish the install.')
  }
  if (!reply.ok || !reply.access_token || !reply.team) return page(400, `Slack refused the install: ${reply.error ?? 'no bot token'}.`)
  const teams = await installs(ctx)
  const install: Install = { teamId: reply.team.id, teamName: reply.team.name ?? '', botToken: reply.access_token, botUserId: reply.bot_user_id ?? '', installerId: reply.authed_user?.id ?? '', installedAt: ctx.now().toISOString() }
  await ctx.writeState('slack', 'installations', InstallsSchema, { teams: { ...teams, [install.teamId]: install } })
  return page(200, `FormRec is installed in ${install.teamName || install.teamId}. You can close this page.`)
}

// ---- notifications -------------------------------------------------------------------------------------------

const VERB: Partial<Record<AppEvent['type'], string>> = { viewed: 'watched', commented: 'commented on', reacted: 'reacted to', replied: 'replied to' }

/**
 * The words and blocks of one notification, with a link at the moment it happened. A play is one message, when it
 * starts ("0%"), as Loom notifies a view: its progress marks and its end are not messages of their own.
 */
export function notificationMessage(event: AppEvent): { text: string; blocks: Record<string, unknown>[] } | undefined {
  const verb = VERB[event.type]
  if (!verb) return undefined
  if (event.type === 'viewed') {
    if (event.detail !== undefined && event.detail !== '0%') return undefined
    event = { ...event, detail: undefined }
  }
  const link = event.atMs === undefined ? event.url : `${event.url}${event.url.includes('?') ? '&' : '?'}t=${timeParam(event.atMs)}`
  const at = event.atMs === undefined ? '' : ` at ${clock(event.atMs)}`
  const head = `*${escape(event.who)}* ${verb} *${escape(event.title)}*${at}`
  const lines = [head, ...(event.detail ? [`> ${escape(cut(event.detail, 500)).replace(/\n/g, '\n> ')}`] : []), `<${link}|${event.atMs === undefined ? 'Open the recording' : `Open at ${clock(event.atMs)}`}>`]
  return {
    text: `${event.who} ${verb} ${event.title}${at}${event.detail ? `: ${cut(event.detail, 200)}` : ''} ${link}`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }],
  }
}

async function notify(ctx: AppContext, event: AppEvent): Promise<void> {
  const message = notificationMessage(event)
  if (!message) return
  const s = await settingsOf(ctx)
  for (const install of Object.values(await installs(ctx))) {
    let channel = s.channel
    if (!channel) {
      if (!install.installerId) continue
      const opened = await call(ctx, s, 'conversations.open', install.botToken, { users: install.installerId })
      channel = (opened.channel as { id?: string } | undefined)?.id ?? ''
    }
    if (channel) await call(ctx, s, 'chat.postMessage', install.botToken, { channel, ...message, unfurl_links: false })
  }
}

// ---- routes --------------------------------------------------------------------------------------------------

async function signed(req: IncomingMessage, res: ServerResponse, s: Settings, ctx: AppContext): Promise<string | undefined> {
  if (!s.signingSecret) { json(res, 503, { error: 'the Slack app is not set up: add its signing secret in Settings' }); return undefined }
  const body = await readBody(req)
  if (body === undefined) { json(res, 413, { error: 'too large' }); return undefined }
  if (!verifySignature(s.signingSecret, header(req, 'x-slack-request-timestamp'), header(req, 'x-slack-signature'), body, ctx.now().getTime())) {
    json(res, 401, { error: 'bad signature' })
    return undefined
  }
  return body
}

function background(ctx: AppContext, work: Promise<void>): void {
  work.catch((e: Error) => ctx.log('slack', `failed: ${e.message}`))
}

async function handle(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, ctx: AppContext): Promise<boolean> {
  const [route] = parts
  const method = req.method ?? 'GET'
  const s = await settingsOf(ctx)
  if (method === 'GET' && route === 'record' && parts.length === 1) {
    res.writeHead(302, { Location: 'formrec://record?mode=screen', 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><meta charset="utf-8"><title>FormRec</title><p>Opening the FormRec recorder. If nothing happens, install FormRec on this computer.</p>')
    return true
  }
  if (method === 'GET' && route === 'install' && parts.length === 1) {
    if (!s.clientId || !s.signingSecret) return json(res, 503, { error: 'the Slack app is not set up: add its client id and signing secret in Settings' })
    const q = new URLSearchParams({ client_id: s.clientId, scope: SCOPES.join(','), redirect_uri: `${ctx.publicBase}/apps/slack/oauth`, state: stateFor(s.signingSecret, ctx.now().getTime()) })
    res.writeHead(302, { Location: `${AUTHORIZE}?${q.toString()}` }).end()
    return true
  }
  if (method === 'GET' && route === 'oauth' && parts.length === 1) {
    if (!s.clientId || !s.clientSecret || !s.signingSecret) return json(res, 503, { error: 'the Slack app is not set up' })
    return oauth(ctx, s, res, url)
  }
  if (method !== 'POST' || parts.length !== 1) return false
  if (route !== 'events' && route !== 'command' && route !== 'interactive') return false
  const body = await signed(req, res, s, ctx)
  if (body === undefined) return true
  if (route === 'events') {
    let payload: Record<string, unknown>
    try { payload = JSON.parse(body) as Record<string, unknown> } catch { return json(res, 400, { error: 'not JSON' }) }
    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') return json(res, 200, { challenge: payload.challenge })
    const id = typeof payload.event_id === 'string' ? payload.event_id : undefined
    if (id && !fresh(id, ctx.now().getTime())) return text(res, 200, 'ok')
    text(res, 200, 'ok')
    if (payload.type === 'event_callback') background(ctx, onEvent(ctx, s, payload))
    return true
  }
  if (route === 'command') {
    const form = new URLSearchParams(body)
    text(res, 200, '')
    background(ctx, onCommand(ctx, s, form))
    return true
  }
  const raw = new URLSearchParams(body).get('payload')
  let payload: Record<string, unknown>
  try { payload = JSON.parse(raw ?? '') as Record<string, unknown> } catch { return json(res, 400, { error: 'no payload' }) }
  text(res, 200, '')
  background(ctx, onInteractive(ctx, s, payload))
  return true
}

export const slackApp: IntegrationApp = {
  id: 'slack',
  title: 'Slack',
  description: 'Recordings play inside Slack where their links are pasted, /formrec posts one, App Home lists your recent recordings, and comments and views reach you as Slack messages.',
  folder: 'apps/slack',
  fields: [
    { key: 'client_id', label: 'Client ID', help: 'Slack app settings, Basic Information, App Credentials.', required: true },
    { key: 'client_secret', label: 'Client secret', secret: true, help: 'Same place. Used once, to finish the install.', required: true },
    { key: 'signing_secret', label: 'Signing secret', secret: true, help: 'Same place. Every request Slack sends is checked against it.', required: true },
    { key: 'notification_channel', label: 'Notification channel', help: 'A channel ID (C0123...) the app has been invited to. Empty: a direct message to whoever installed the app.' },
    { key: 'api_base', label: 'Slack API address', help: 'Leave empty. Only for tests: replaces https://slack.com/api.' },
  ],
  handle,
  start(ctx) {
    ctx.on((event) => background(ctx, notify(ctx, event)))
  },
}

/**
 * Zendesk Support, the server half of apps/zendesk (a Zendesk Apps Framework v2 ticket sidebar app).
 *
 * Routes, under /apps/zendesk/ (Zendesk's own proxy calls them for the agent's browser, with the app's secure
 * setting "sharedSecret" in the X-FormRec-Secret header, so the secret never reaches the browser):
 *   GET  recent[?limit=n]        the newest recordings an agent may insert        { recordings: Described[] }
 *   POST insert {link|shareId}   the HTML for ticket.comment.appendHtml           { shareId, url, preview, html }
 *   POST resolve {links: [...]}  what the ticket's own links point to, to play    { recordings: Described[] }
 *
 * Every route needs the shared secret (compared in constant time); with none saved the app answers 503. A share
 * whose previews are hidden (preview false) yields a plain link: no title, no picture, in every answer.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'
import { BodyTooLarge, clock, describe, escapeHtml, pictureOf, readRaw, sameSecret, scaled, sendJson } from './support-http.js'

export const SECRET_HEADER = 'x-formrec-secret'
/** The width of the picture inserted in a comment; Zendesk's editor strips most CSS, so size goes in attributes. */
export const COMMENT_PICTURE_WIDTH = 320
const LIST_MAX = 25
const RESOLVE_MAX = 20

const InsertSchema = z.object({ link: z.string().max(2048).optional(), shareId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() })
const ResolveSchema = z.object({ links: z.array(z.string().max(2048)).max(RESOLVE_MAX) })

/** The comment HTML for one share: the picture linked to the share and the title, or just the link. */
export function commentHtml(info: AppShareInfo): string {
  const url = escapeHtml(info.url)
  const picture = pictureOf(info)
  if (!info.preview || !picture) return `<p><a href="${url}">${url}</a></p>`
  const { width, height } = scaled(info, COMMENT_PICTURE_WIDTH)
  const title = escapeHtml(info.title || 'Recording')
  const length = info.durationMs > 0 ? ` (${clock(info.durationMs)})` : ''
  return `<p><a href="${url}"><img src="${escapeHtml(picture)}" alt="${title}" width="${width}" height="${height}"></a></p><p><a href="${url}">${title}${length}</a></p>`
}

async function lookupOne(ctx: AppContext, link: string): Promise<AppShareInfo | undefined> {
  try {
    return await ctx.lookup(link)
  } catch {
    return undefined
  }
}

async function json(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req)
  return raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'))
}

async function recent(res: ServerResponse, url: URL, ctx: AppContext): Promise<true> {
  const asked = Number(url.searchParams.get('limit') ?? 10)
  const limit = Number.isInteger(asked) ? Math.min(LIST_MAX, Math.max(1, asked)) : 10
  const shares = await ctx.recent(limit)
  return sendJson(res, 200, { recordings: shares.slice(0, limit).map(describe) })
}

async function insert(req: IncomingMessage, res: ServerResponse, ctx: AppContext): Promise<true> {
  const parsed = InsertSchema.safeParse(await json(req))
  if (!parsed.success || (!parsed.data.link && !parsed.data.shareId)) return sendJson(res, 400, { error: 'send a link or a shareId' })
  const link = parsed.data.link ?? `${ctx.publicBase}/v/${parsed.data.shareId}`
  const info = await lookupOne(ctx, link)
  if (!info) return sendJson(res, 404, { error: 'that recording is not shared' })
  return sendJson(res, 200, { shareId: info.shareId, url: info.url, preview: info.preview, html: commentHtml(info) })
}

async function resolve(req: IncomingMessage, res: ServerResponse, ctx: AppContext): Promise<true> {
  const parsed = ResolveSchema.safeParse(await json(req))
  if (!parsed.success) return sendJson(res, 400, { error: 'send {"links": [...]}' })
  const seen = new Set<string>()
  const found: AppShareInfo[] = []
  for (const link of parsed.data.links) {
    const info = await lookupOne(ctx, link)
    if (info && !seen.has(info.shareId)) {
      seen.add(info.shareId)
      found.push(info)
    }
  }
  return sendJson(res, 200, { recordings: found.map(describe) })
}

async function handle(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, ctx: AppContext): Promise<boolean> {
  const route = parts[0]
  const method = req.method ?? 'GET'
  const known = (route === 'recent' && method === 'GET') || ((route === 'insert' || route === 'resolve') && method === 'POST')
  if (!known || parts.length !== 1) return false
  const expected = (await ctx.config('zendesk')).sharedSecret ?? ''
  if (expected === '') return sendJson(res, 503, { error: 'set the shared secret in FormRec Settings, Apps, Zendesk' })
  const given = req.headers[SECRET_HEADER]
  if (typeof given !== 'string' || !sameSecret(given, expected)) return sendJson(res, 401, { error: 'wrong shared secret' })
  try {
    if (route === 'recent') return await recent(res, url, ctx)
    return await (route === 'insert' ? insert(req, res, ctx) : resolve(req, res, ctx))
  } catch (e) {
    if (e instanceof BodyTooLarge) return sendJson(res, 413, { error: 'request body too large' })
    if (e instanceof SyntaxError) return sendJson(res, 400, { error: 'the body is not JSON' })
    ctx.log('zendesk', `${route}: ${e instanceof Error ? e.message : String(e)}`)
    return sendJson(res, 500, { error: 'could not answer' })
  }
}

export const zendeskApp: IntegrationApp = {
  id: 'zendesk',
  title: 'Zendesk',
  description: 'Record and insert recordings into a Zendesk ticket from the ticket sidebar, and play the ones already in it.',
  folder: 'apps/zendesk',
  fields: [
    {
      key: 'sharedSecret',
      label: 'Shared secret',
      secret: true,
      required: true,
      help: 'Any long random string. Enter the same value as the app\'s "Shared secret" setting when you install it in Zendesk.',
    },
  ],
  handle,
}

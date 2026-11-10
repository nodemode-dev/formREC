/**
 * The Google Workspace add-on's server half (apps/google/ is the Apps Script half). The add-on calls this server with
 * the Google-signed ID token of the person using it (ScriptApp.getIdentityToken, scope openid), as
 * "Authorization: Bearer <token>". Every call is verified here first: RS256 against Google's certificates
 * (https://www.googleapis.com/oauth2/v3/certs, cached by Cache-Control), issuer, audience (the owner's configured
 * client id), expiry, email_verified, and the allowed domain when one is set.
 *
 *   GET /apps/google/preview?url=<share link>    smart chip data for the /v/ link (title, summary, duration, poster)
 *   GET /apps/google/recent                      recent shares for the Gmail compose picker
 *   GET /apps/google/insert?shareId=<id>         the email snippet: the GIF, sized, linked to the share page (R3-26)
 *   GET /apps/google/event?eventId=&start=&title=  the deep link that starts the Meeting layout for a calendar event
 *   GET /apps/google/open?link=formrec://...     a page that hands a FormRec deep link to the desktop app (Card links must be https)
 *
 * What a share hides (preview false) stays hidden: a plain "FormRec recording" title and no picture.
 */
import { createHash, createPublicKey, verify as rsaVerify } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseDeepLink } from '../features/documents/deeplink.js'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'

export const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com'])
const SHARE_ID = /^[A-Za-z0-9_-]{22}$/
const PLAIN_TITLE = 'FormRec recording'
const GIF_MAX_WIDTH = 480
const SKEW_S = 60

interface Jwk { kid?: string; kty?: string; n?: string; e?: string; alg?: string }
interface Keys { at: number; maxAgeMs: number; keys: Jwk[] }
const caches = new WeakMap<typeof fetch, Keys>()

export interface GoogleIdentity { email: string; sub: string; hd?: string }

function b64json(part: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** Google's signing keys, from the cache while Cache-Control says they are fresh. */
async function certs(ctx: AppContext, force = false): Promise<Jwk[]> {
  const cached = caches.get(ctx.fetch)
  if (!force && cached && ctx.now().getTime() - cached.at < cached.maxAgeMs) return cached.keys
  const res = await ctx.fetch(CERTS_URL, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`Google's certificates answered ${res.status}`)
  const body = (await res.json()) as { keys?: Jwk[] }
  const keys = Array.isArray(body.keys) ? body.keys : []
  const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')
  caches.set(ctx.fetch, { at: ctx.now().getTime(), maxAgeMs: (maxAge ? Number(maxAge[1]) : 300) * 1000, keys })
  return keys
}

export type Verdict = { ok: true; who: GoogleIdentity } | { ok: false; reason: string }

/** Verify a Google ID token for this app's owner settings. Never throws. */
export async function verifyIdToken(token: string, ctx: AppContext): Promise<Verdict> {
  const bad = (reason: string): Verdict => ({ ok: false, reason })
  try {
    const settings = await ctx.config('google')
    const audience = (settings['audience'] ?? '').trim()
    if (!audience) return bad('the owner has not set the add-on client id (audience) in Settings')
    const parts = token.split('.')
    if (parts.length !== 3) return bad('not a JWT')
    const header = b64json(parts[0]!)
    const claims = b64json(parts[1]!)
    if (!header || !claims) return bad('not a JWT')
    if (header['alg'] !== 'RS256') return bad('the token is not signed with RS256')
    const kid = typeof header['kid'] === 'string' ? header['kid'] : ''
    let jwk = (await certs(ctx)).find((k) => k.kid === kid && k.kty === 'RSA')
    if (!jwk) jwk = (await certs(ctx, true)).find((k) => k.kid === kid && k.kty === 'RSA')
    if (!jwk) return bad('the token is signed with an unknown key')
    const key = createPublicKey({ key: jwk as never, format: 'jwk' })
    if (!rsaVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, 'base64url'))) return bad('bad signature')
    if (typeof claims['iss'] !== 'string' || !ISSUERS.has(claims['iss'])) return bad('wrong issuer')
    const aud = claims['aud']
    if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) return bad('wrong audience')
    const nowS = Math.floor(ctx.now().getTime() / 1000)
    if (typeof claims['exp'] !== 'number' || claims['exp'] + SKEW_S < nowS) return bad('the token has expired')
    if (typeof claims['iat'] === 'number' && claims['iat'] - SKEW_S > nowS) return bad('the token is from the future')
    if (claims['email_verified'] !== true) return bad('the Google account email is not verified')
    const email = typeof claims['email'] === 'string' ? claims['email'].toLowerCase() : ''
    if (!email) return bad('the token carries no email (the add-on needs the userinfo.email scope)')
    const domain = (settings['domain'] ?? '').trim().toLowerCase().replace(/^@/, '')
    const hd = typeof claims['hd'] === 'string' ? claims['hd'].toLowerCase() : undefined
    if (domain && !(hd === domain && email.endsWith(`@${domain}`))) return bad(`only ${domain} accounts may use this add-on`)
    return { ok: true, who: { email, sub: String(claims['sub'] ?? ''), ...(hd ? { hd } : {}) } }
  } catch (e) {
    return bad(e instanceof Error ? e.message : 'could not verify the token')
  }
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(body))
  return true
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The card data for one share, honouring privacy. */
function card(info: AppShareInfo): Record<string, unknown> {
  const base = { shareId: info.shareId, url: info.url, durationMs: info.durationMs, createdAt: info.createdAt }
  if (!info.preview) return { ...base, preview: false, title: PLAIN_TITLE, summary: '' }
  return {
    ...base, preview: true, title: info.title, summary: info.summary,
    ...(info.posterUrl ? { posterUrl: info.posterUrl } : {}),
    ...(info.gifUrl ? { gifUrl: info.gifUrl } : {}),
    ...(info.ownerName ? { ownerName: info.ownerName } : {}),
  }
}

/** The GIF's size in an email: at most 480 wide, the recording's aspect ratio. */
export function gifSize(info: Pick<AppShareInfo, 'width' | 'height'>): { width: number; height: number } {
  const w = Math.max(1, info.width || 16)
  const h = Math.max(1, info.height || 9)
  const width = Math.min(GIF_MAX_WIDTH, w)
  return { width, height: Math.max(1, Math.round((width * h) / w)) }
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** The email snippet (R3-26): the GIF with width and height, linked to the share page; a plain link when the share hides previews. */
export function insertSnippet(info: AppShareInfo): { html: string; text: string } {
  const link = esc(info.url)
  if (!info.preview) return { html: `<p><a href="${link}">${PLAIN_TITLE}</a></p>`, text: `${PLAIN_TITLE}: ${info.url}` }
  const title = esc(info.title)
  const picture = info.gifUrl ?? info.posterUrl
  const { width, height } = gifSize(info)
  const image = picture
    ? `<a href="${link}" target="_blank"><img src="${esc(picture)}" alt="${title}" width="${width}" height="${height}" style="display:block;border:0;max-width:100%"></a>`
    : ''
  return {
    html: `<div>${image}<p><a href="${link}" target="_blank">${title}</a> (${mmss(info.durationMs)})</p></div>`,
    text: `${info.title} (${mmss(info.durationMs)}): ${info.url}`,
  }
}

/** The id the integrations calendar gives a meeting (calendar.ts): m- and 16 hex of sha256(uid|start ms). Google's iCal UID is <event id>@google.com. */
export function meetingId(eventId: string, startMs: number): string {
  return `m-${createHash('sha256').update(`${eventId}@google.com|${startMs}`).digest('hex').slice(0, 16)}`
}

async function ownLink(ctx: AppContext, link: string): Promise<AppShareInfo | undefined> {
  let u: URL
  try {
    u = new URL(link)
  } catch {
    return undefined
  }
  if (u.origin !== new URL(ctx.publicBase).origin) return undefined
  return ctx.lookup(link)
}

function openPage(link: string): string {
  const href = esc(link)
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>Open FormRec</title>` +
    `<body style="font:16px system-ui;margin:3rem auto;max-width:28rem"><p>Opening FormRec on this computer.</p><p><a href="${href}">Open FormRec</a></p></body></html>`
}

async function handle(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, ctx: AppContext): Promise<boolean> {
  const route = parts[0]
  if (!route || parts.length !== 1) return false
  if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })

  if (route === 'open') {
    const link = url.searchParams.get('link') ?? ''
    const parsed = parseDeepLink(link)
    if (parsed.action !== 'route') return json(res, 400, { error: 'not a FormRec link' })
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer' })
    res.end(openPage(link))
    return true
  }
  if (!['preview', 'recent', 'insert', 'event'].includes(route)) return false

  const auth = /^Bearer (\S+)$/.exec(String(req.headers['authorization'] ?? ''))
  if (!auth) return json(res, 401, { error: 'send the add-on identity token as a bearer token' })
  const who = await verifyIdToken(auth[1]!, ctx)
  if (!who.ok) {
    ctx.log('google', `refused a call: ${who.reason}`)
    return json(res, 401, { error: who.reason })
  }
  const q = url.searchParams

  if (route === 'preview') {
    const info = await ownLink(ctx, q.get('url') ?? '')
    return info ? json(res, 200, card(info)) : json(res, 404, { error: 'not a FormRec recording link' })
  }
  if (route === 'recent') {
    const limit = Math.min(20, Math.max(1, Number(q.get('limit')) || 8))
    return json(res, 200, { recordings: (await ctx.recent(limit)).map(card), recorder: 'formrec://record' })
  }
  if (route === 'insert') {
    const shareId = q.get('shareId') ?? ''
    if (!SHARE_ID.test(shareId)) return json(res, 400, { error: 'shareId is not a share id' })
    const info = await ctx.lookup(`${ctx.publicBase}/v/${shareId}`)
    return info ? json(res, 200, { ...insertSnippet(info), shareId }) : json(res, 404, { error: 'no such share' })
  }
  const eventId = q.get('eventId') ?? ''
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(eventId)) return json(res, 400, { error: 'eventId is not a calendar event id' })
  const startRaw = q.get('start') ?? '0'
  const startMs = /^\d+$/.test(startRaw) ? Number(startRaw) : Date.parse(startRaw)
  if (!Number.isFinite(startMs)) return json(res, 400, { error: 'start is not a time' })
  const meeting = meetingId(eventId, startMs)
  const deepLink = `formrec://record/meeting?meeting=${meeting}`
  const title = (q.get('title') ?? '').slice(0, 300) || 'Meeting'
  return json(res, 200, { title, meeting, deepLink, openUrl: `${ctx.publicBase}/apps/google/open?link=${encodeURIComponent(deepLink)}` })
}

export const googleApp: IntegrationApp = {
  id: 'google',
  title: 'Google Workspace',
  description: 'Insert recordings into Gmail drafts, record for a Calendar event, and show smart chips for FormRec links in Docs, Sheets and Slides.',
  folder: 'apps/google',
  fields: [
    { key: 'audience', label: 'Add-on client id', required: true, help: 'The OAuth client id of the Google Cloud project the Apps Script project uses; the add-on ID token must be issued to it.' },
    { key: 'domain', label: 'Allowed domain', help: 'Only Google accounts of this domain may use the add-on, for example example.com. Empty allows any verified account.' },
  ],
  handle,
}

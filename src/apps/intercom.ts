/**
 * Intercom, the server half of apps/intercom (a Canvas Kit app for the Inbox and the Messenger).
 *
 * Routes, under /apps/intercom/ (Intercom POSTs both; Canvas Kit "initialize URL" and "submit URL"):
 *   POST initialize   an Inbox conversation panel (body has admin or conversation): the picker of recent recordings.
 *                     A request carrying card_creation_options { shareId } (the Messenger, or the Inbox inserting into
 *                     a reply): the card for that recording, with its picture, a Watch link and Play here (a sheet).
 *   POST submit       a pick shows the recording with a preview and Insert into reply, which answers with
 *                     card_creation_options so Intercom calls initialize for the card to put in the reply.
 *
 * Every request is signed: X-Body-Signature is the hex HMAC-SHA256 of the raw body keyed with the app's client
 * secret. A missing or wrong signature is refused with 401 before the body is read as JSON; with no client secret saved
 * the app answers 503. A share whose previews are hidden (preview false) is shown as a plain link, with no title,
 * picture or sheet. Canvas Kit images and sheets need https addresses, so a picture on any other address is left out.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'
import { BodyTooLarge, clock, pictureOf, readRaw, scaled, sendJson } from './support-http.js'

export const SIGNATURE_HEADER = 'x-body-signature'
const PICK = 'pick:'
const INSERT = 'insert:'
const SHARE_ID = /^[A-Za-z0-9_-]{1,128}$/
const LIST_LIMIT = 10
const CARD_PICTURE_WIDTH = 300
const THUMB_WIDTH = 64

/** The hex HMAC-SHA256 of a body, as Intercom signs it. */
export function sign(body: Buffer | string, clientSecret: string): string {
  return createHmac('sha256', clientSecret).update(body).digest('hex')
}

/** Whether a signature header is the body's signature under the client secret (constant time; false when either is empty). */
export function verifySignature(body: Buffer, header: string | undefined, clientSecret: string): boolean {
  if (!header || clientSecret === '') return false
  const expected = Buffer.from(sign(body, clientSecret), 'utf8')
  const given = Buffer.from(header.trim().toLowerCase(), 'utf8')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

const Request = z.object({
  component_id: z.string().max(300).optional(),
  card_creation_options: z.object({ shareId: z.string().optional() }).passthrough().optional(),
  admin: z.unknown().optional(),
  conversation: z.unknown().optional(),
}).passthrough()
type Req = z.infer<typeof Request>

type Component = Record<string, unknown>
interface Canvas { canvas: { content: { components: Component[] } } }

const canvas = (components: Component[]): Canvas => ({ canvas: { content: { components } } })
const text = (id: string, value: string, style?: 'header' | 'paragraph' | 'muted' | 'error'): Component => ({ type: 'text', id, text: value, align: 'left', ...(style ? { style } : {}) })
const urlAction = (url: string): Component => ({ type: 'url', url })

async function share(ctx: AppContext, shareId: string | undefined): Promise<AppShareInfo | undefined> {
  if (!shareId || !SHARE_ID.test(shareId)) return undefined
  try {
    return await ctx.lookup(`${ctx.publicBase}/v/${shareId}`)
  } catch {
    return undefined
  }
}

function describeLine(info: AppShareInfo): string {
  return info.durationMs > 0 ? clock(info.durationMs) : ''
}

/** A recording as a card shows it: picture and title when previews are allowed, then Watch and Play here; else the link. */
export function cardComponents(info: AppShareInfo): Component[] {
  const out: Component[] = []
  const picture = pictureOf(info)
  if (!info.preview) {
    out.push(text('title', 'A recording was shared with you', 'header'))
    out.push({ type: 'button', id: 'watch', label: 'Watch', style: 'primary', action: urlAction(info.url) })
    return out
  }
  if (picture) {
    const size = scaled(info, CARD_PICTURE_WIDTH)
    out.push({ type: 'image', id: 'picture', url: picture, ...size, align: 'left', rounded: true, action: urlAction(info.url) })
  }
  out.push(text('title', info.title || 'Recording', 'header'))
  const line = describeLine(info)
  if (line) out.push(text('length', line, 'muted'))
  out.push({ type: 'button', id: 'watch', label: 'Watch', style: 'primary', action: urlAction(info.url) })
  if (info.embedUrl.startsWith('https://')) out.push({ type: 'button', id: 'play', label: 'Play here', style: 'secondary', action: { type: 'sheet', url: info.embedUrl } })
  return out
}

function pickerComponents(shares: AppShareInfo[]): Component[] {
  if (shares.length === 0) return [text('none', 'No shared recordings yet. Share one in FormREC, then reopen this panel.', 'muted')]
  const items = shares.map((s): Component => {
    const picture = pictureOf(s)
    const size = scaled(s, THUMB_WIDTH)
    const thumb = picture ? { image: picture, image_width: size.width, image_height: size.height, rounded_image: true } : {}
    return {
      type: 'item',
      id: `${PICK}${s.shareId}`,
      title: s.preview ? s.title || 'Recording' : 'Shared recording',
      ...(s.preview && s.durationMs > 0 ? { subtitle: clock(s.durationMs) } : {}),
      ...thumb,
      action: { type: 'submit' },
    }
  })
  return [text('header', 'Insert a recording', 'header'), { type: 'list', id: 'recordings', items }]
}

function previewComponents(info: AppShareInfo): Component[] {
  return [
    ...cardComponents(info).filter((c) => c.id !== 'play'),
    { type: 'button', id: `${INSERT}${info.shareId}`, label: 'Insert into reply', style: 'primary', action: { type: 'submit' } },
    { type: 'button', id: 'back', label: 'Choose another', style: 'link', action: { type: 'submit' } },
  ]
}

async function picker(ctx: AppContext): Promise<Canvas> {
  return canvas(pickerComponents(await ctx.recent(LIST_LIMIT)))
}

async function initialize(body: Req, ctx: AppContext): Promise<unknown> {
  const options = body.card_creation_options
  if (options) {
    const info = await share(ctx, options.shareId)
    return canvas(info ? cardComponents(info) : [text('gone', 'This recording is no longer shared.', 'error')])
  }
  if (body.admin !== undefined || body.conversation !== undefined) return picker(ctx)
  return canvas([text('hint', 'Recordings from FormREC appear here when a teammate adds one to a reply.', 'muted')])
}

async function submit(body: Req, ctx: AppContext): Promise<unknown> {
  const id = body.component_id ?? ''
  if (id.startsWith(INSERT)) {
    const info = await share(ctx, id.slice(INSERT.length))
    if (info) return { card_creation_options: { shareId: info.shareId } }
    return canvas([text('gone', 'This recording is no longer shared.', 'error'), { type: 'button', id: 'back', label: 'Choose another', style: 'primary', action: { type: 'submit' } }])
  }
  if (id.startsWith(PICK)) {
    const info = await share(ctx, id.slice(PICK.length))
    if (info) return canvas(previewComponents(info))
  }
  return picker(ctx)
}

async function handle(req: IncomingMessage, res: ServerResponse, parts: string[], _url: URL, ctx: AppContext): Promise<boolean> {
  const route = parts[0]
  if (parts.length !== 1 || (route !== 'initialize' && route !== 'submit') || req.method !== 'POST') return false
  const secret = (await ctx.config('intercom')).clientSecret ?? ''
  if (secret === '') return sendJson(res, 503, { error: 'set the client secret in FormREC Settings, Apps, Intercom' })
  try {
    const raw = await readRaw(req)
    const header = req.headers[SIGNATURE_HEADER]
    if (!verifySignature(raw, typeof header === 'string' ? header : undefined, secret)) return sendJson(res, 401, { error: 'bad signature' })
    let json: unknown
    try {
      json = JSON.parse(raw.toString('utf8'))
    } catch {
      return sendJson(res, 400, { error: 'the body is not JSON' })
    }
    const parsed = Request.safeParse(json)
    if (!parsed.success) return sendJson(res, 400, { error: 'not a Canvas Kit request' })
    return sendJson(res, 200, await (route === 'initialize' ? initialize(parsed.data, ctx) : submit(parsed.data, ctx)))
  } catch (e) {
    if (e instanceof BodyTooLarge) return sendJson(res, 413, { error: 'request body too large' })
    ctx.log('intercom', `${route}: ${e instanceof Error ? e.message : String(e)}`)
    return sendJson(res, 500, { error: 'could not answer' })
  }
}

export const intercomApp: IntegrationApp = {
  id: 'intercom',
  title: 'Intercom',
  description: 'Pick a recording in the Inbox and insert it into a reply, and play it inline in the Messenger.',
  folder: 'apps/intercom',
  fields: [
    {
      key: 'clientSecret',
      label: 'Client secret',
      secret: true,
      required: true,
      help: 'The app\'s client secret from the Intercom Developer Hub (Basic information). Intercom signs every request with it.',
    },
  ],
  handle,
}

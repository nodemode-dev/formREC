/**
 * The share listener: HTTPS on every interface (default port 8773), on only while sharing on this network is turned
 * on. It serves shared recordings and nothing else: no library, no token, no owner controls. Its only routes:
 *   GET  /                               the shares listed on this network, and those shared with a verified viewer
 *   GET  /v/:shareId[?t=&speed=&anon_email=]   the share page (or its gate)
 *   GET  /e/:shareId[?autoplay=1&t=&muted=1&hide_title=1&speed=&hide_speed=1]   the embeddable player
 *   GET  /i/:shareId[?embed=1]           the recording's interactive demo (interactive feature), behind the same gates as /v/
 *   GET  /s-api/:shareId/interactive/:n.webp|png   a shown step's picture, by its fixed name, after the same gates
 *   GET  /oembed?url=&format=json|xml&maxwidth=&maxheight=   oEmbed for /v/ and /e/ links (oembed.ts); share pages
 *                                        advertise it with link rel=alternate tags and carry Open Graph video tags
 *   GET  /l/:liveId                      a take's live picture while it records (live/link-http.ts, which also answers
 *                                        /s-api/:liveId/live/... and /s-api/:liveId/unlock), behind a link, a password or people
 *   GET  /s/:file                        the page's script and styles (a fixed list)
 *   GET  /s-api/brand/logo               the uploaded logo
 *   GET  /s-api/:shareId/brand.css       the share's accent colour
 *   GET  /s-api/:shareId/media/:kind     video | poster | gif | captions.vtt | chapters.vtt | download
 *                                        (video?q=<height> or q=original: a rendition, R3-33)
 *   POST /s-api/:shareId/unlock          { password }
 *   POST /s-api/:shareId/identify        { email } | { skip: true }   (the email gate)
 *   POST /s-api/:shareId/events          a view event, appended to the recording's share-events.jsonl
 *   *    /s-api/:shareId/engage/...      engage's comments, reactions, replies, follow and mentions (handleEngage),
 *                                        as the viewer the page identified (an email from the gate, else this browser's
 *                                        anonymous visitor id), after the share and gate checks
 *   POST /s-api/verify/start             { shareId, email }   a one-time code the owner sees (only when no sign-in is set up)
 *   POST /s-api/verify/finish            { email, code }
 *   *    /s-api/auth/...                 viewer accounts: email link, OpenID Connect, sign out, me (viewer-auth.ts)
 *   GET|POST /s-api/invite/:token        accept an invitation as the invited, signed-in email (invite.ts)
 *   GET|POST /s-api/join                 join the workspace through an approved email domain (invite.ts)
 *   *    /s-api/admin/...                people, policy, recordings and activity for signed-in admins (admin.ts)
 *   GET  /r/:secret                      engage's video request page (requestInfo; JSON when asked for JSON)
 *   POST /r/:secret?durationMs=&note=&name=   the requested recording, WebM (fulfilRequest)
 *   GET  /robots.txt
 * /v/:shareId?embed=1 is the embeddable player too (what formrec-embed.js asks for). Files come from the recording's
 * data and fixed names (content.ts), never from a name in the request.
 * PublicShareServer answers the same routes in plain HTTP behind a TLS-terminating proxy (the relay, the tunnel), with
 * one public origin for every link and the forwarded client address for rate limits.
 */
import { randomBytes } from 'node:crypto'
import https from 'node:https'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { access as fsAccess } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody, sendFile, TYPES } from '../../server/files.js'
import { loadTls, lanAddresses } from '../../guests/tls.js'
import { sameOrigin } from '../../guests/server.js'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { mailStatus } from '../../mail/index.js'
import { noiseFilterFor } from '../effects/noise.js'
import { fulfilRequest, handleEngage, requestInfo } from '../engage/handlers.js'
import { sendResult } from '../engage/routes.js'
import { viewerIdFor, type EngageStore, type Viewer } from '../engage/store.js'
import { videoSettings } from '../workspace/video-settings.js'
import { Access, cookie, gateFor, mayOpen, mayPreview, parseCookies } from './access.js'
import { shareKeys } from '../keycast/store.js'
import { avatarFiles, mediaFiles, mimeOf, MP4, pickRendition, qualityParam, renditionsOf, viewData } from './content.js'
import { EventInputSchema, parseTime, SHARE_ID, type Settings, type Share } from './model.js'
import { aspectOf, buildOembed, oembedLinks, oembedXml, playerSize } from './oembed.js'
import { esc, fill, frontBody, gateBody, loadTemplate, requestBody, viewerBody, type FrontRow, type Head, type Mode } from './page.js'
import { appendEvent, checkPassword, findShare, listShares, logoFile, readSettings, ShareError, viewCount } from './store.js'
import { handleAuth, safeReturn, signInOptions, viewerFrom, whoOf, type AuthDeps, type SignedInViewer } from './viewer-auth.js'
import { handleInvite } from './invite.js'
import { handleAdmin } from './admin.js'
import { demoEventOk } from '../interactive/insights.js'
import { readDemo } from '../interactive/store.js'
import { messagePage, pictureFor, renderPage } from '../interactive/public.js'
import { handleLive } from '../live/link-http.js'
import { asShare, linksFor } from '../live/link.js'

/**
 * The page's scripts and styles. formrec-embed.js is the one embed helper (integrations' SDK script): it speaks the
 * message protocol share-view.ts answers on /e/ pages.
 */
const STATIC: Record<string, string> = {
  'share-view.js': 'share-view.js',
  'formrec-embed.js': 'formrec-embed.js',
  'engage-widgets.js': 'engage-widgets.js',
  'dom.js': 'dom.js',
  // The control bar is the app player's own module, not a copy: player-controls.js and what it imports (the keys, the
  // icons) are the files the app serves, and player-bar.css is its stylesheet.
  'player-controls.js': 'player-controls.js',
  'player-keys.js': 'player-keys.js',
  'play.js': 'play.js',
  'view-kit.js': 'view-kit.js',
  'player-bar.css': 'styles/player-bar.css',
  // The playback noise filter (effects, R2-15): loaded only when a recording's Noise filter is on. The worklet imports
  // its two siblings by relative name, so all of them sit under /s/ with the vendored RNNoise module.
  'effects-noise-player.js': 'effects-noise-player.js',
  'effects-noise-node.js': 'effects-noise-node.js',
  'effects-noise.js': 'effects-noise.js',
  'effects-noise-dsp.js': 'effects-noise-dsp.js',
  'effects-gate.js': 'effects-gate.js',
  'rnnoise.wasm': 'vendor/rnnoise/rnnoise.wasm',
  'app.css': 'app.css',
  'share.css': 'styles/share.css',
  'engage.css': 'styles/engage.css',
  // The AI avatar (ai feature): the layer drawn over the picture, loaded by share-view.js only when the page has one.
  'avatar-share.js': 'avatar-share.js',
  'avatar-logic.js': 'avatar-logic.js',
  'avatar-render.js': 'avatar-render.js',
  'avatar-motion.js': 'avatar-motion.js',
  'avatar-visemes.js': 'avatar-visemes.js',
  'avatar-draw.js': 'avatar-draw.js',
  'avatar.css': 'styles/avatar.css',
  // The interactive demo page (interactive feature): its player (no imports) and its styles.
  'interactive-view.js': 'interactive-view.js',
  'interactive.css': 'styles/interactive.css',
  // The keystrokes layer (keycast): loaded by share-view.js only when the page has one.
  'keycast-share.js': 'keycast-share.js',
  'keycast-view.js': 'keycast-view.js',
  'keycast-math.js': 'keycast-math.js',
  'keycast.css': 'styles/keycast.css',
  // The live link's page (live feature): its script, the HLS loader it imports, and its styles.
  'live-view.js': 'live-view.js',
  'live-hls.js': 'live-hls.js',
  'live-view.css': 'styles/live-view.css',
}
const SECRET = /^[A-Za-z0-9_-]{20,64}$/
const VISITOR = /^[A-Za-z0-9_-]{16,40}$/
/** Methods only engage's forwarded paths take. */
const ENGAGE_METHODS = new Set(['PUT', 'PATCH', 'DELETE'])
const EmailBody = z.object({ email: z.string().trim().toLowerCase().max(254).regex(/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/) })
const IdentifyBody = z.union([EmailBody, z.object({ skip: z.literal(true) })])
const UnlockBody = z.object({ password: z.string().min(1).max(200) })
const StartBody = EmailBody.extend({ shareId: z.string().regex(SHARE_ID) })
const FinishBody = EmailBody.extend({ code: z.string().regex(/^\d{6}$/) })

export interface ListenerStatus {
  enabled: boolean
  port?: number
  addresses: string[]
  fingerprint?: string
  /** Set on a public server (the relay, the tunnel's origin): the https origin every link and preview uses. */
  publicOrigin?: string
}

export interface ListenerDeps {
  library: Library
  dataDir: string
  webDir: string
  access: Access
  now: () => Date
  /** The engage store the app runs (comments, reactions, requests); without it those routes answer 404. */
  engage?: EngageStore
  /**
   * The viewer's address for rate limits. A public server sits behind a proxy (the tunnel, the host's TLS), where the
   * socket's address is the proxy's: it reads the forwarded address it trusts. Default: the socket's address.
   */
  clientIp?: (req: IncomingMessage) => string | undefined
  /**
   * Set on an origin open to the whole internet (the tunnel's): tries on unlock, identify, verify and events are
   * capped lower, events also per address, and the front page lists nothing. The LAN listener leaves it off.
   */
  hardened?: boolean
  /** Viewer sign-in hooks (viewer-auth.ts): the fetch toward OpenID providers and the mail sender; defaults: real ones. */
  viewerAuth?: AuthDeps['viewerAuth']
  /**
   * Set on a relay: its people, policy and spaces are a copy the owner pushes, so /s-api/admin refuses writes there
   * (the next push would replace them); admins change the workspace on the owner's computer or its LAN listener.
   */
  readOnlyWorkspace?: boolean
}

/** A rate limit for this server: a third of the LAN's (at least 2) when hardened. */
export function cap(deps: ListenerDeps, lan: number): number {
  return deps.hardened ? Math.max(2, Math.ceil(lan / 3)) : lan
}

export function ipOf(deps: ListenerDeps, req: IncomingMessage): string {
  return deps.clientIp?.(req) ?? req.socket.remoteAddress ?? 'unknown'
}

function secure(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Strict-Transport-Security', 'max-age=300')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Robots-Tag', 'noindex, nofollow')
}

/** Answers one request as a share server does, errors included: the LAN listener and every public server use it. */
export function handleShareRequest(deps: ListenerDeps, info: ListenerStatus, req: IncomingMessage, res: ServerResponse): void {
  secure(res)
  handle(deps, info, req, res).catch((error: unknown) => {
    const status = error instanceof ShareError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500
    if (!res.headersSent) sendJson(res, status, { error: status >= 500 ? 'something went wrong on the host' : status === 400 && !(error instanceof ShareError) ? 'that request is not valid' : (error as Error).message })
    else res.destroy()
  })
}

export class ShareListener {
  private server: https.Server | undefined
  private info: ListenerStatus = { enabled: false, addresses: [] }

  constructor(private readonly deps: ListenerDeps, private readonly options: { host?: string; addresses?: () => string[] } = {}) {}

  status(): ListenerStatus {
    return this.info
  }

  async start(port: number): Promise<ListenerStatus> {
    if (this.server) return this.info
    const lan = this.options.addresses?.() ?? lanAddresses()
    const addresses = lan.length > 0 ? lan : ['127.0.0.1']
    const tls = await loadTls(this.deps.dataDir, addresses)
    const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => handleShareRequest(this.deps, this.info, req, res))
    server.requestTimeout = 120_000
    server.headersTimeout = 20_000
    server.keepAliveTimeout = 10_000
    server.maxConnections = 128
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, this.options.host ?? '0.0.0.0', resolve)
    })
    this.server = server
    this.info = { enabled: true, port: (server.address() as AddressInfo).port, addresses: tls.addresses, fingerprint: tls.fingerprint }
    return this.info
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.info = { enabled: false, addresses: [] }
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

export interface PublicServerOptions {
  /** The https origin people reach this server at (the relay's URL, the tunnel's), without a trailing slash. */
  origin: () => string
  /** Routes a public server adds before the share routes (the relay's API, the integration apps); true when answered. */
  before?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>
}

/**
 * A share server reached from the internet through something that terminates TLS in front of it: the relay behind its
 * host's HTTPS, or the tunnel's loopback origin. Plain HTTP on the address it is given; every link uses the public
 * origin; rate limits key on the address deps.clientIp trusts.
 */
export class PublicShareServer {
  private server: http.Server | undefined
  private info: ListenerStatus = { enabled: false, addresses: [] }

  constructor(private readonly deps: ListenerDeps, private readonly options: PublicServerOptions) {}

  status(): ListenerStatus {
    return this.server ? { ...this.info, publicOrigin: this.options.origin() } : this.info
  }

  async start(host: string, port: number): Promise<ListenerStatus> {
    if (this.server) return this.status()
    const server = http.createServer((req, res) => {
      const info = this.status()
      const before = this.options.before
      if (!before) return handleShareRequest(this.deps, info, req, res)
      before(req, res, new URL(req.url ?? '/', 'https://share.invalid')).then(
        (answered) => (answered ? undefined : handleShareRequest(this.deps, info, req, res)),
        () => {
          if (!res.headersSent) sendJson(res, 500, { error: 'something went wrong on the host' })
          else res.destroy()
        },
      )
    })
    server.requestTimeout = 120_000
    server.headersTimeout = 20_000
    server.keepAliveTimeout = 10_000
    server.maxConnections = 512
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
    this.server = server
    this.info = { enabled: true, port: (server.address() as AddressInfo).port, addresses: [] }
    return this.status()
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.info = { enabled: false, addresses: [] }
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

/** The origin links and previews use: the request's own host when it is one of ours, else the first address. */
function originFor(info: ListenerStatus, host: string | undefined): string {
  if (info.publicOrigin) return info.publicOrigin
  const ours = info.addresses.map((a) => `${a}:${info.port}`)
  // The certificate also covers localhost and 127.0.0.1 (the owner's own preview).
  const pick = host && (ours.includes(host) || host === `localhost:${info.port}` || host === `127.0.0.1:${info.port}`) ? host : ours[0]
  return `https://${pick}`
}

async function handle(deps: ListenerDeps, info: ListenerStatus, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'https://share.invalid')
  const parts = url.pathname.split('/').filter(Boolean)
  const method = req.method ?? 'GET'
  const engagePath = parts.length >= 3 && parts[0] === 's-api' && parts[2] === 'engage'
  const adminPath = parts[0] === 's-api' && parts[1] === 'admin'
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST' && !((engagePath || adminPath) && ENGAGE_METHODS.has(method))) return sendJson(res, 405, { error: 'method not allowed' })
  // The identity provider's POST to a SAML Assertion Consumer Service comes from another site by design; it is bound to the
  // browser that began the sign-in by a cookie and a RelayState, and to a request this server made (sso/saml.ts).
  // Single logout is the same: the identity provider's POST of a signed LogoutRequest or LogoutResponse (sso/saml-logout.ts).
  const samlAcs = method === 'POST' && parts.length === 5 && parts[0] === 's-api' && parts[1] === 'auth' && parts[2] === 'saml' && (parts[4] === 'acs' || parts[4] === 'slo')
  if (method !== 'GET' && method !== 'HEAD' && !samlAcs && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-site request refused' })
  if (parts.length >= 3 && parts[0] === 's-api' && parts[1] === 'auth') return handleAuth(deps, originFor(info, req.headers.host), ipOf(deps, req), req, res, parts, url, method)
  if (parts[0] === 's-api' && ((parts[1] === 'invite' && parts.length === 3) || (parts[1] === 'join' && parts.length === 2))) return handleInvite(deps, req, res, parts, method)
  if (parts[0] === 's-api' && parts[1] === 'admin') return handleAdmin(deps, req, res, parts, url, method)
  if (engagePath) return engage(deps, req, res, parts[1]!, parts.slice(3), url, method)
  if ((parts[0] === 'l' || parts[0] === 's-api') && (await handleLive(deps, info, req, res, parts, method))) return
  if (parts.length === 2 && parts[0] === 'r') return request(deps, req, res, parts[1]!, url, method)
  if (method !== 'POST') {
    if (parts.length === 0) return frontPage(deps, info, req, res, url)
    if (parts.length === 1 && parts[0] === 'robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('User-agent: *\nDisallow: /\n')
      return
    }
    if (parts.length === 1 && parts[0] === 'oembed') return oembed(deps, info, req, res, url)
    if (parts.length === 2 && (parts[0] === 'v' || parts[0] === 'e')) return sharePage(deps, info, req, res, parts[1]!, parts[0] === 'e' || url.searchParams.get('embed') === '1' ? 'embed' : 'network', url)
    if (parts.length === 2 && parts[0] === 'i') return interactivePage(deps, req, res, parts[1]!, url)
    if (parts.length === 4 && parts[0] === 's-api' && parts[2] === 'interactive') return interactivePicture(deps, req, res, parts[1]!, parts[3]!)
    if (parts.length === 2 && parts[0] === 's') return staticFile(deps, req, res, parts[1]!)
    if (parts.length === 3 && parts[0] === 's-api' && parts[1] === 'brand' && parts[2] === 'logo') return logo(deps, req, res)
    if (parts.length === 3 && parts[0] === 's-api' && parts[2] === 'brand.css') return brandCss(deps, res, parts[1]!)
    if (parts.length === 4 && parts[0] === 's-api' && parts[2] === 'media') return media(deps, req, res, parts[1]!, parts[3]!)
    return sendJson(res, 404, { error: 'not found' })
  }
  if (parts[0] !== 's-api' || parts.length !== 3) return sendJson(res, 404, { error: 'not found' })
  if (parts[1] === 'verify' && parts[2] === 'start') return verifyStart(deps, req, res)
  if (parts[1] === 'verify' && parts[2] === 'finish') return verifyFinish(deps, req, res)
  if (parts[2] === 'unlock') return unlock(deps, req, res, parts[1]!)
  if (parts[2] === 'identify') return identify(deps, req, res, parts[1]!)
  if (parts[2] === 'events') return events(deps, req, res, parts[1]!)
  return sendJson(res, 404, { error: 'not found' })
}

/**
 * Who a share page's visitor is to engage: the email the gate collected (or anon_email named), else this browser's
 * anonymous visitor id, kept in an HttpOnly cookie made on first use. Names shown to other viewers never carry the
 * whole email.
 */
async function viewerOf(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, fallbackName?: string): Promise<Viewer> {
  // A signed-in viewer (viewer-auth.ts) carries their verified email and name into every comment, reaction and reply.
  const signed = await viewerFrom(deps, req)
  if (signed) return { id: viewerIdFor({ email: signed.email }), name: signed.name, email: signed.email, owner: false }
  const cookies = parseCookies(req.headers.cookie)
  const who = deps.access.identity(cookies)
  if (who) return { id: viewerIdFor({ email: who.email }), name: (fallbackName || who.email.split('@')[0] || 'Viewer').slice(0, 80), email: who.email, owner: false }
  let visitor = cookies['frs_vid'] ?? ''
  if (!VISITOR.test(visitor)) {
    visitor = randomBytes(16).toString('base64url')
    res.appendHeader('Set-Cookie', cookie('frs_vid', visitor, 365))
  }
  return { id: viewerIdFor({ id: visitor }), name: (fallbackName || 'Guest').slice(0, 80), owner: false }
}

/**
 * The workspace's comment rules made real (Settings, Policies): with "viewers sign in to comment" (commentsNeedEmail)
 * or a required passcode (requirePasscode) on, comments, reactions and replies need a viewer who signed in. While no
 * sign-in method is set up, an email the viewer gave at the page's email gate stands in for it (unless a passcode is
 * required). True when the viewer must still sign in.
 */
async function commentSignIn(deps: ListenerDeps, settings: Settings, signed: SignedInViewer | undefined, cookies: Record<string, string>): Promise<boolean> {
  const rules = settings.policy.rules
  if (signed || (!rules.commentsNeedEmail && !rules.requirePasscode)) return false
  const known = deps.access.identity(cookies)
  const options = await signInOptions(deps)
  const available = options.email || options.providers.length > 0
  return rules.requirePasscode || available ? !known?.verified : !known
}

/** /s-api/<shareId>/engage/<rest>: the share must exist and its gate be passed; then engage answers as the viewer. */
async function engage(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string, rest: string[], url: URL, method: string): Promise<void> {
  if (!deps.engage) return sendJson(res, 404, { error: 'not found' })
  const found = SHARE_ID.test(shareId) ? await load(deps, shareId) : undefined
  if (!found) return sendJson(res, 404, { error: 'not found' })
  const signed = await viewerFrom(deps, req)
  const cookies = parseCookies(req.headers.cookie)
  if (gateFor(deps.access, found.share, found.settings, cookies, deps.now(), whoOf(signed), found.recordingId)) return sendJson(res, 403, { error: 'this recording is protected' })
  if (signed && found.settings.policy.inactive.includes(signed.email) && method !== 'GET' && method !== 'HEAD') return sendJson(res, 403, { error: 'your access to this workspace was turned off' })
  if (rest.some((p) => !/^[A-Za-z0-9_-]{1,64}$/.test(p))) return sendJson(res, 404, { error: 'not found' })
  const writes = method !== 'GET' && method !== 'HEAD'
  if (writes && (rest[0] === 'comments' || rest[0] === 'reactions' || rest[0] === 'replies')) {
    const needs = await commentSignIn(deps, found.settings, signed, cookies)
    if (needs) return sendJson(res, 401, { error: 'Sign in to comment or react.', signIn: true })
  }
  if (writes && !deps.access.allow(`eg:${ipOf(deps, req)}`, 60)) return sendJson(res, 429, { error: 'too many changes; wait a minute' })
  const upload = rest[0] === 'replies' && method === 'POST'
  const body = writes && !upload ? await readJsonBody(req, 64 * 1024).catch(() => undefined) : undefined
  const viewer = await viewerOf(deps, req, res)
  const result = await handleEngage(deps.engage, viewer, found.recordingId, {
    method: method === 'HEAD' ? 'GET' : method, path: rest, query: url.searchParams, body, stream: upload ? req : undefined,
  })
  return sendResult(req, res, result)
}

/** /r/<secret>: engage's video request. GET shows what was asked; POST takes the recording (a WebM body). */
async function request(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, secret: string, url: URL, method: string): Promise<void> {
  if (!deps.engage || !SECRET.test(secret)) return sendJson(res, 404, { error: 'not found' })
  if (method === 'POST') {
    if (!deps.access.allow(`rq:${ipOf(deps, req)}`, 6)) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
    const name = (url.searchParams.get('name') ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
    return sendResult(req, res, await fulfilRequest(deps.engage, secret, await viewerOf(deps, req, res, name || undefined), req, url.searchParams))
  }
  const info = await requestInfo(deps.engage, secret)
  if (String(req.headers.accept ?? '').includes('application/json')) return sendResult(req, res, info)
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'")
  // The page records the camera or the screen with the microphone, on this origin only.
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), geolocation=()')
  res.setHeader('Cache-Control', 'no-store')
  const tpl = await loadTemplate(deps.webDir)
  if (info.status !== 200 || !('body' in info)) return sendHtml(res, 404, fill(tpl, { title: 'Not found', description: 'This request link is closed or does not exist.' }, gateBody('expired', { shareId: '', mode: 'network' }), '/s/'))
  const r = info.body as { title: string; message: string; toName: string; status: string }
  return sendHtml(res, 200, fill(tpl, { title: r.title, description: 'A video request from FormRec' }, requestBody(r, secret), '/s/'))
}

interface Found { recordingId: string; share: Share; rec: Recording; settings: Settings }

async function load(deps: ListenerDeps, shareId: string): Promise<Found | undefined> {
  const found = await findShare(deps.library, shareId)
  if (!found) return undefined
  const rec = await deps.library.get(found.recordingId).catch(() => undefined)
  if (!rec) return undefined
  return { ...found, rec, settings: await readSettings(deps.dataDir) }
}

export function pageHeaders(res: ServerResponse, mode: Mode): void {
  // 'wasm-unsafe-eval' is for the playback noise filter's RNNoise module; it does not allow eval of text.
  res.setHeader('Content-Security-Policy', `default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors ${mode === 'embed' ? '*' : "'self'"}`)
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), display-capture=(), geolocation=()')
  res.setHeader('Cache-Control', 'no-store')
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
}

async function engageShipped(webDir: string): Promise<boolean> {
  return fsAccess(path.join(webDir, 'engage-widgets.js')).then(() => true, () => false)
}

/** The request's cookies; ?anon_email= names the viewer for the email gate, so a link sent to one person skips it (R3-13). */
function withAnonEmail(deps: ListenerDeps, share: Share, req: IncomingMessage, res: ServerResponse, url: URL): Record<string, string> {
  const cookies = parseCookies(req.headers.cookie)
  const anon = EmailBody.safeParse({ email: url.searchParams.get('anon_email') ?? '' })
  if (!anon.success || share.requireEmail === 'off' || deps.access.identity(cookies)) return cookies
  const token = deps.access.setIdentity(anon.data.email, false)
  res.setHeader('Set-Cookie', cookie('frs_id', token, 30))
  return { ...cookies, frs_id: token }
}

/**
 * /i/<shareId>: the recording's interactive demo, behind the gates /v/ has (password, expiry, people and workspace
 * sign-in, the email gate), with the same previews rule for the gate's title. ?embed=1 is the embeddable page. A gated
 * viewer gets the share gate (share-view.js unlocks it and reloads this address); only the steps that are shown, their
 * words and their pictures ever reach the page.
 */
async function interactivePage(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string, url: URL): Promise<void> {
  const mode: Mode = url.searchParams.get('embed') === '1' ? 'embed' : 'network'
  pageHeaders(res, mode)
  const found = SHARE_ID.test(shareId) ? await load(deps, shareId) : undefined
  if (!found) return sendHtml(res, 404, messagePage('Not found', 'This link does not open a demo.'))
  const { share, rec, settings } = found
  const now = deps.now()
  const cookies = withAnonEmail(deps, share, req, res, url)
  const signed = await viewerFrom(deps, req)
  const gate = gateFor(deps.access, share, settings, cookies, now, whoOf(signed), found.recordingId)
  if (gate) {
    const tpl = await loadTemplate(deps.webDir)
    const preview = mayPreview(share, settings, now)
    const signin = gate === 'people' || gate === 'workspace' ? await signInOptions(deps, `/i/${share.shareId}`) : undefined
    const body = gateBody(gate, { shareId: share.shareId, mode, title: preview ? rec.title : undefined, ask: share.requireEmail === 'ask', message: gate === 'people' || gate === 'workspace' ? share.message : undefined, signin, as: signed?.email })
    return sendHtml(res, gate === 'expired' ? 410 : 200, fill(tpl, { title: preview ? rec.title : 'A FormRec demo', description: 'A demo shared with FormRec' }, body, '/s/'))
  }
  const demo = await readDemo(deps.library, rec.id).catch(() => undefined)
  if (!demo) return sendHtml(res, 404, messagePage('No demo', 'This recording has no interactive demo.'))
  return sendHtml(res, 200, renderPage(demo, { embed: mode === 'embed', images: `/s-api/${share.shareId}/interactive/`, lang: url.searchParams.get('lang'), events: `/s-api/${share.shareId}/events` }))
}

/** /s-api/<shareId>/interactive/<n>.webp|png: the picture of a step that is shown, after the share's gates. */
async function interactivePicture(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string, name: string): Promise<void> {
  const found = SHARE_ID.test(shareId) ? await load(deps, shareId) : undefined
  if (!found) return sendJson(res, 404, { error: 'not found' })
  const { share, settings } = found
  if (gateFor(deps.access, share, settings, parseCookies(req.headers.cookie), deps.now(), whoOf(await viewerFrom(deps, req)), found.recordingId)) return sendJson(res, 403, { error: 'this recording is protected' })
  const demo = await readDemo(deps.library, found.recordingId).catch(() => undefined)
  const picture = demo ? pictureFor(demo, name) : undefined
  if (!picture) return sendJson(res, 404, { error: 'not found' })
  return sendFile(req, res, path.join(deps.library.folder(found.recordingId), picture.file), picture.mime)
}

async function sharePage(deps: ListenerDeps, info: ListenerStatus, req: IncomingMessage, res: ServerResponse, shareId: string, mode: Mode, url: URL): Promise<void> {
  pageHeaders(res, mode)
  const tpl = await loadTemplate(deps.webDir)
  const found = SHARE_ID.test(shareId) ? await load(deps, shareId) : undefined
  const origin = originFor(info, req.headers.host)
  const head = (title: string, description: string, extra: Partial<Head> = {}): Head => ({ title, description, ...extra })
  if (!found) {
    return sendHtml(res, 404, fill(tpl, head('Not found', 'This link does not open a recording.'), gateBody('expired', { shareId: '', mode }), '/s/'))
  }
  const { share, rec, settings } = found
  const now = deps.now()
  const cookies = withAnonEmail(deps, share, req, res, url)
  const preview = mayPreview(share, settings, now)
  const pageUrl = `${origin}/v/${share.shareId}`
  const ogHead = head(preview ? rec.title : 'A FormRec recording', preview ? (rec.summary || 'A recording shared with FormRec').slice(0, 300) : 'A protected recording shared with FormRec', {
    url: pageUrl,
    image: preview && (await mediaFiles(deps.library, rec)).poster ? `${origin}/s-api/${share.shareId}/media/poster` : undefined,
    oembed: oembedLinks(origin, pageUrl).json,
    oembedXml: oembedLinks(origin, pageUrl).xml,
    player: preview ? { url: `${origin}/e/${share.shareId}`, ...playerSize(aspectOf(rec.viewport), null, null) } : undefined,
  })
  const signed = await viewerFrom(deps, req)
  const gate = gateFor(deps.access, share, settings, cookies, now, whoOf(signed), found.recordingId)
  if (gate) {
    const signin = gate === 'people' || gate === 'workspace' ? await signInOptions(deps, `/${mode === 'embed' ? 'e' : 'v'}/${share.shareId}`) : undefined
    const body = gateBody(gate, { shareId: share.shareId, mode, title: preview ? rec.title : undefined, ask: share.requireEmail === 'ask', message: gate === 'people' || gate === 'workspace' ? share.message : undefined, signin, as: signed?.email })
    return sendHtml(res, gate === 'expired' ? 410 : 200, fill(tpl, ogHead, body, '/s/'))
  }
  const views = await viewCount(deps.library, rec.id, share.shareId)
  const data = await viewData(deps.library, rec, share, settings.branding, { downloadsAllowed: settings.policy.downloads, views })
  data.avatar = (await avatarFiles(deps.library, rec).catch(() => undefined))?.page
  const keycast = await shareKeys(deps.library, rec).catch(() => undefined)
  if (keycast) data.keycast = { position: keycast.prefs.position }
  const media = `/s-api/${share.shareId}/media/`
  const t = parseTime(url.searchParams.get('t'))
  const speedParam = Number(url.searchParams.get('speed'))
  const engageOn = Boolean(deps.engage) && (await engageShipped(deps.webDir))
  const signInToComment = engageOn && (await commentSignIn(deps, settings, signed, cookies)) ? `/?return=${encodeURIComponent(`/${mode === 'embed' ? 'e' : 'v'}/${share.shareId}`)}` : undefined
  const body = viewerBody(data, {
    mode,
    assets: '/s/',
    media,
    hideTitle: mode === 'embed' && url.searchParams.get('hide_title') === '1',
    hideSpeed: url.searchParams.get('hide_speed') === '1',
    engage: engageOn,
    signInToComment,
    signedAs: signed?.email,
    logo: '/s-api/brand/logo',
    boot: {
      mode,
      shareId: share.shareId,
      // engage's widgets key their state by it; the listener never takes it back (the share id names the recording).
      recordingId: rec.id,
      engage: engageOn,
      api: `/s-api/${share.shareId}/`,
      speed: speedParam >= 0.5 && speedParam <= 2.5 ? speedParam : data.speed,
      startMs: t ?? 0,
      autoplay: url.searchParams.get('autoplay') === '1',
      muted: url.searchParams.get('muted') === '1',
      title: data.title,
      url: pageUrl,
      chapters: data.chapters,
      qualities: data.qualities,
      viewer: signed?.email ?? deps.access.identity(cookies)?.email ?? null,
      // The recording's Noise filter (effects, R2-15): the page plays it through the suppressor when true.
      noiseFilter: (await noiseFilterFor(deps.library, deps.dataDir, rec.id)).enabled,
    },
  })
  const links = [engageOn ? '<link rel="stylesheet" href="/s/engage.css">' : '', data.brand.accent ? `<link rel="stylesheet" href="/s-api/${share.shareId}/brand.css">` : ''].filter(Boolean)
  const html = fill(tpl, ogHead, body, '/s/').replace('</head>', () => [...links, '</head>'].join('\n'))
  return sendHtml(res, 200, html)
}

async function staticFile(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
  const file = Object.hasOwn(STATIC, name) ? STATIC[name] : undefined
  if (!file) return sendJson(res, 404, { error: 'not found' })
  return sendFile(req, res, path.join(deps.webDir, file), TYPES[path.extname(name)] ?? 'application/octet-stream')
}

async function logo(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const settings = await readSettings(deps.dataDir)
  if (!settings.branding.logo) return sendJson(res, 404, { error: 'not found' })
  // The workspace accepts a PNG or a JPEG logo; serve it with its own type (nosniff is on).
  const logo = await logoFile(deps.dataDir)
  return sendFile(req, res, logo, /\.jpe?g$/i.test(logo) ? 'image/jpeg' : 'image/png')
}

async function brandCss(deps: ListenerDeps, res: ServerResponse, shareId: string): Promise<void> {
  const found = await load(deps, shareId)
  const branded = found ? (await videoSettings(deps.library, found.rec.id)).brandedPlayer : false
  const accent = found && branded ? found.share.branding.accent || found.settings.branding.accent : ''
  res.writeHead(found ? 200 : 404, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(/^#[0-9a-fA-F]{6}$/.test(accent) ? `html:root { --accent-color: ${accent}; }\n` : '')
}

const KINDS = new Set(['video', 'poster', 'gif', 'captions.vtt', 'chapters.vtt', 'download', 'avatar.json', 'avatar-voice', 'avatar-photo', 'keys.json'])

async function media(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string, kind: string): Promise<void> {
  if (!KINDS.has(kind)) return sendJson(res, 404, { error: 'not found' })
  const found = await load(deps, shareId)
  if (!found) return sendJson(res, 404, { error: 'not found' })
  const { share, rec, settings } = found
  const now = deps.now()
  const open = !gateFor(deps.access, share, settings, parseCookies(req.headers.cookie), now, whoOf(await viewerFrom(deps, req)), found.recordingId)
  const previewable = (kind === 'poster' || kind === 'gif') && mayPreview(share, settings, now)
  if (!open && !previewable) return sendJson(res, 403, { error: 'this recording is protected' })
  const own = await videoSettings(deps.library, rec.id)
  if (kind === 'gif' && !own.gifThumbnail) return sendJson(res, 404, { error: 'not found' })
  const files = await mediaFiles(deps.library, rec)
  const dir = deps.library.folder(rec.id)
  if (kind === 'download') {
    if (!own.download || !settings.policy.downloads) return sendJson(res, 403, { error: 'downloads are turned off for this recording' })
    const name = (await fsAccess(path.join(dir, MP4)).then(() => MP4, () => undefined)) ?? files.video
    if (!name) return sendJson(res, 404, { error: 'not found' })
    const slug = rec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'recording'
    res.setHeader('Content-Disposition', `attachment; filename="${slug}${path.extname(name)}"`)
    return sendFile(req, res, path.join(dir, name), mimeOf(name))
  }
  if (kind === 'keys.json') {
    // The keystrokes layer (keycast): only when the owner turned it on for this recording.
    const shown = await shareKeys(deps.library, rec)
    return shown ? sendJson(res, 200, shown) : sendJson(res, 404, { error: 'not found' })
  }
  if (kind === 'avatar.json' || kind === 'avatar-voice' || kind === 'avatar-photo') {
    const avatar = await avatarFiles(deps.library, rec)
    if (!avatar) return sendJson(res, 404, { error: 'not found' })
    if (kind === 'avatar.json') return sendJson(res, 200, avatar.view)
    const name = kind === 'avatar-voice' ? avatar.voice : avatar.view.photoFile
    if (!name) return sendJson(res, 404, { error: 'not found' })
    return sendFile(req, res, path.join(dir, name), mimeOf(name))
  }
  if (kind === 'video') {
    // video?q=<height> (R3-33): that rendition, else the nearest below; no q: the highest at or below 720; else the original.
    const q = qualityParam(new URL(req.url ?? '/', 'http://x').searchParams.get('q'))
    const r = pickRendition(await renditionsOf(deps.library, rec.id), q)
    if (r) {
      res.setHeader('X-FormRec-Quality', String(r.height))
      return sendFile(req, res, path.join(dir, r.name), 'video/mp4')
    }
    res.setHeader('X-FormRec-Quality', 'original')
  }
  const pick: Record<string, string | undefined> = {
    video: files.video,
    poster: files.poster,
    gif: files.gif,
    // The transcript's captions (transcript.vtt) or the recording's own; kept when the transcript panel is hidden.
    'captions.vtt': files.captions,
    'chapters.vtt': 'chapters.vtt',
  }
  const name = pick[kind]
  if (!name) return sendJson(res, 404, { error: 'not found' })
  return sendFile(req, res, path.join(dir, name), mimeOf(name))
}

async function unlock(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string): Promise<void> {
  const { password } = UnlockBody.parse(await readJsonBody(req, 4096))
  const found = await load(deps, shareId)
  if (!found || found.share.privacy !== 'password') return sendJson(res, 404, { error: 'not found' })
  if (!deps.access.allow(`pw:${shareId}:${ipOf(deps, req)}`, cap(deps, 10))) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  if (!(await checkPassword(found.share.password, password))) return sendJson(res, 401, { error: 'that password is not right' })
  res.setHeader('Set-Cookie', cookie(`frs_pw_${shareId}`, deps.access.grantPassword(shareId), 7))
  return sendJson(res, 200, { ok: true })
}

async function identify(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string): Promise<void> {
  const body = IdentifyBody.parse(await readJsonBody(req, 4096))
  const found = await load(deps, shareId)
  if (!found || found.share.requireEmail === 'off') return sendJson(res, 404, { error: 'not found' })
  if (deps.hardened && !deps.access.allow(`id:${ipOf(deps, req)}`, 10)) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  if ('skip' in body) {
    if (found.share.requireEmail !== 'ask') return sendJson(res, 403, { error: 'this recording needs an email' })
    res.setHeader('Set-Cookie', cookie(`frs_ok_${shareId}`, deps.access.skip(shareId), 30))
    return sendJson(res, 200, { ok: true })
  }
  res.setHeader('Set-Cookie', cookie('frs_id', deps.access.setIdentity(body.email, false), 30))
  return sendJson(res, 200, { ok: true })
}

async function verifyStart(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { shareId, email } = StartBody.parse(await readJsonBody(req, 4096))
  if (!deps.access.allow(`code:${ipOf(deps, req)}`, cap(deps, 10))) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  const found = await load(deps, shareId)
  // A live link (live/link.ts) is gated like a share: its people are asked the same way.
  const live = found ? undefined : await linksFor(deps.dataDir).get(shareId)
  const target = found ? { share: found.share, settings: found.settings } : live ? { share: asShare(live), settings: await readSettings(deps.dataDir) } : undefined
  // One-time codes the owner reads out are the fallback for when neither an email link nor a provider is set up.
  const options = await signInOptions(deps)
  if (target?.share.privacy === 'people' && !options.email && options.providers.length === 0) deps.access.startCode(target.share, target.settings, email)
  // The same answer whether or not the email may watch: the page never tells who is on the list.
  // With email set up the code is mailed to the viewer (mail/send.ts emailNotice, from the 'code' notice).
  const mailed = (await mailStatus(deps.dataDir)).configured
  return sendJson(res, 200, { ok: true, note: mailed ? 'If this email may watch, a code was just sent to it.' : 'If this email may watch, the person who shared it now has a code for you.' })
}

async function verifyFinish(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { email, code } = FinishBody.parse(await readJsonBody(req, 4096))
  if (!deps.access.allow(`finish:${ipOf(deps, req)}`, cap(deps, 20))) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  if (!deps.access.finishCode(email, code)) return sendJson(res, 401, { error: 'that code is not right or has expired' })
  res.setHeader('Set-Cookie', cookie('frs_id', deps.access.setIdentity(email, true), 30))
  return sendJson(res, 200, { ok: true })
}

async function events(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, shareId: string): Promise<void> {
  const input = EventInputSchema.parse(await readJsonBody(req, 4096))
  const found = await load(deps, shareId)
  if (!found) return sendJson(res, 404, { error: 'not found' })
  const cookies = parseCookies(req.headers.cookie)
  const signed = await viewerFrom(deps, req)
  if (gateFor(deps.access, found.share, found.settings, cookies, deps.now(), whoOf(signed), found.recordingId)) return sendJson(res, 403, { error: 'this recording is protected' })
  if (!deps.access.allow(`ev:${input.visit}`, cap(deps, 120)) || (deps.hardened && !deps.access.allow(`evip:${ipOf(deps, req)}`, 240))) return sendJson(res, 429, { error: 'too many events' })
  if (input.type.startsWith('demo-')) {
    const demo = await readDemo(deps.library, found.recordingId).catch(() => undefined)
    if (!demo || !demoEventOk(demo, input)) return sendJson(res, 400, { error: 'not a step of this demo' })
  }
  const email = signed?.email ?? deps.access.identity(cookies)?.email
  const ok = await appendEvent(deps.library, found.recordingId, { ...input, ts: deps.now().toISOString(), shareId, ...(email ? { email } : {}) })
  return sendJson(res, ok ? 201 : 507, { ok })
}

async function oembed(deps: ListenerDeps, info: ListenerStatus, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const format = url.searchParams.get('format') ?? 'json'
  if (format !== 'json' && format !== 'xml') return sendJson(res, 501, { error: 'only json and xml' })
  let target: URL
  try {
    target = new URL(url.searchParams.get('url') ?? '')
  } catch {
    return sendJson(res, 404, { error: 'not a share link' })
  }
  const m = /^\/(?:v|e)\/([A-Za-z0-9_-]{22})$/.exec(target.pathname)
  const found = m ? await load(deps, m[1]!) : undefined
  if (!found) return sendJson(res, 404, { error: 'not a share link' })
  const { share, rec, settings } = found
  if (!mayPreview(share, settings, deps.now())) return sendJson(res, 401, { error: 'this recording is protected' })
  const origin = originFor(info, target.host)
  const player = playerSize(aspectOf(rec.viewport), url.searchParams.get('maxwidth'), url.searchParams.get('maxheight'))
  const poster = (await mediaFiles(deps.library, rec)).poster
  const data = buildOembed({
    title: rec.title, origin, shareId: share.shareId, player, durationMs: rec.durationMs,
    poster: poster ? `${origin}/s-api/${share.shareId}/media/poster` : undefined,
  })
  // Any website may ask from the browser (a CMS preview, an editor): the answer holds nothing a /v/ page does not.
  res.setHeader('Access-Control-Allow-Origin', '*')
  if (format === 'json') return sendJson(res, 200, data)
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' }).end(oembedXml(data))
}

/** The network's front page: listed shares (the local "all-company space", R3-05) and those shared with the viewer (R3-06). */
async function frontPage(deps: ListenerDeps, _info: ListenerStatus, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  pageHeaders(res, 'network')
  const tpl = await loadTemplate(deps.webDir)
  const now = deps.now()
  const signed = await viewerFrom(deps, req)
  const legacy = deps.access.identity(parseCookies(req.headers.cookie))
  const email = signed?.email ?? (legacy?.verified ? legacy.email : undefined)
  const settings = await readSettings(deps.dataDir)
  const rows: FrontRow[] = []
  for (const { recordingId, share } of await listShares(deps.library)) {
    if (share.expiresAt !== null && Date.parse(share.expiresAt) <= now.getTime()) continue
    const forMe = Boolean(email && mayOpen(share, settings, email, recordingId))
    // The shares listed for everyone are the local network's alone: a server open to the internet shows a viewer only
    // their own.
    if (!forMe && !(share.listed && share.privacy === 'link' && !deps.hardened)) continue
    const rec = await deps.library.get(recordingId).catch(() => undefined)
    if (rec) rows.push({ title: rec.title, shareId: share.shareId, group: forMe ? 'mine' : 'listed' })
  }
  const signin = await signInOptions(deps, safeReturn(url.searchParams.get('return')))
  const body = frontBody({ rows, as: email, name: signed?.name, signin, publicServer: deps.hardened })
  return sendHtml(res, 200, deps.hardened
    ? fill(tpl, { title: 'FormRec', description: 'Recordings shared with FormRec' }, body, '/s/')
    : fill(tpl, { title: 'FormRec recordings', description: 'Recordings shared on this network' }, body, '/s/'))
}

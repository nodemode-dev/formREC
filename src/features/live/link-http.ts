/**
 * The live link on the share servers (the LAN listener, the tunnel's origin; the relay does not carry it). Called by
 * handleShareRequest before its own routes. Its routes:
 *   GET  /l/<liveId>                       the live page (or its gate); once the live has ended, the recording's share
 *                                          page when it is shared with this viewer, else the page saying it ended
 *   GET  /s-api/<liveId>/live/state        { state: waiting|connecting|live|paused|ended, next? } after the same gates
 *   GET  /s-api/<liveId>/live/<name>       index.m3u8, init.mp4 or seg-<n>.m4s: the HLS window, by these names only
 *   POST /s-api/<liveId>/unlock            { password } for a password link, as /s-api/<shareId>/unlock does
 * The people gate's code and sign-in routes are the share server's own (/s-api/verify/..., /s-api/auth/...). The gates
 * are share's gateFor over the link as a share (link.ts asShare), so a link, a password and a list of people answer as
 * /v/ does, with the same rate limits and cookies.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { cookie, gateFor, parseCookies } from '../share/access.js'
import { cap, ipOf, pageHeaders, sendHtml, type ListenerDeps, type ListenerStatus } from '../share/listener.js'
import { fill, gateBody, loadTemplate, type Head } from '../share/page.js'
import { checkPassword, getShare, readSettings } from '../share/store.js'
import { signInOptions, viewerFrom, whoOf } from '../share/viewer-auth.js'
import { liveFileName, liveFolder, liveMime, PLAYLIST } from './hls.js'
import { asShare, linksFor, LIVE_ID, type LinkRecord } from './link.js'
import { liveBody, type LiveViewState } from './link-page.js'

const UnlockBody = z.object({ password: z.string().min(1).max(200) })

/** True when the request was a live link's and has been answered. */
export async function handleLive(deps: ListenerDeps, _info: ListenerStatus, req: IncomingMessage, res: ServerResponse, parts: string[], method: string): Promise<boolean> {
  if (parts[0] === 'l' && parts.length === 2) {
    if (method !== 'GET' && method !== 'HEAD') return false
    await page(deps, req, res, parts[1]!)
    return true
  }
  if (parts[0] === 's-api' && LIVE_ID.test(parts[1] ?? '') && ((parts[2] === 'live' && parts.length === 4) || (parts[2] === 'unlock' && parts.length === 3 && method === 'POST'))) {
    const record = await linksFor(deps.dataDir).get(parts[1]!)
    if (!record) return false
    if (parts[2] === 'unlock') await unlock(deps, req, res, record)
    else if (method === 'GET' || method === 'HEAD') await live(deps, req, res, record, parts[3]!)
    else return false
    return true
  }
  return false
}

async function gateOf(deps: ListenerDeps, req: IncomingMessage, record: LinkRecord): Promise<{ gate: ReturnType<typeof gateFor>; signed: Awaited<ReturnType<typeof viewerFrom>> }> {
  const signed = await viewerFrom(deps, req)
  const gate = gateFor(deps.access, asShare(record), await readSettings(deps.dataDir), parseCookies(req.headers.cookie), deps.now(), whoOf(signed))
  return { gate, signed }
}

/** Where this viewer goes when the live is over: the recording's share page, when it is shared and they may open it. */
async function nextFor(deps: ListenerDeps, req: IncomingMessage, record: LinkRecord): Promise<string | undefined> {
  const share = await getShare(deps.library, record.sessionId).catch(() => undefined)
  if (!share || !(await deps.library.exists(record.sessionId))) return undefined
  const signed = await viewerFrom(deps, req)
  const blocked = gateFor(deps.access, share, await readSettings(deps.dataDir), parseCookies(req.headers.cookie), deps.now(), whoOf(signed), record.sessionId)
  return blocked ? undefined : `/v/${share.shareId}`
}

/** What the viewer's page shows now. */
async function stateOf(deps: ListenerDeps, record: LinkRecord): Promise<LiveViewState> {
  if (record.endedAt) return 'ended'
  const playlist = path.join(liveFolder(deps.library.folder(record.sessionId)), PLAYLIST)
  if (!(await stat(playlist).then((s) => s.size > 0, () => false))) return 'waiting'
  return linksFor(deps.dataDir).isPaused(record.sessionId) ? 'paused' : 'live'
}

async function page(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, liveId: string): Promise<void> {
  pageHeaders(res, 'network')
  const tpl = await loadTemplate(deps.webDir)
  const head = (title: string, description: string): Head => ({ title, description })
  const record = await linksFor(deps.dataDir).get(liveId)
  if (!record) return sendHtml(res, 404, fill(tpl, head('Not found', 'This link does not open a live.'), gateBody('expired', { shareId: '', mode: 'network' }), '/s/'))
  const { gate, signed } = await gateOf(deps, req, record)
  if (gate) {
    const signin = gate === 'people' || gate === 'workspace' ? await signInOptions(deps, `/l/${liveId}`) : undefined
    const body = gateBody(gate, { shareId: liveId, mode: 'network', ask: false, signin, as: signed?.email })
    return sendHtml(res, gate === 'expired' ? 410 : 200, fill(tpl, head('A FormREC live', 'A live recording shared with FormREC'), body, '/s/'))
  }
  const state = await stateOf(deps, record)
  const next = state === 'ended' ? await nextFor(deps, req, record) : undefined
  if (next) {
    res.writeHead(302, { Location: next, 'Cache-Control': 'no-store' }).end()
    return
  }
  const settings = await readSettings(deps.dataDir)
  const body = liveBody({
    liveId,
    title: record.title || 'Live now',
    brandName: settings.branding.name,
    logo: settings.branding.logo ? '/s-api/brand/logo' : undefined,
    accent: settings.branding.accent,
    state,
  })
  const html = fill(tpl, head(record.title || 'Live now', 'A live recording shared with FormREC'), body, '/s/')
    .replace('/s/share-view.js', '/s/live-view.js')
    .replace('</head>', () => '<link rel="stylesheet" href="/s/live-view.css">\n</head>')
  return sendHtml(res, 200, html)
}

async function live(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, record: LinkRecord, name: string): Promise<void> {
  const { gate } = await gateOf(deps, req, record)
  if (gate) return sendJson(res, 403, { error: 'this live is protected' })
  if (name === 'state') {
    const state = await stateOf(deps, record)
    const next = state === 'ended' ? await nextFor(deps, req, record) : undefined
    res.setHeader('Cache-Control', 'no-store')
    return sendJson(res, 200, { state, ...(next ? { next } : {}) })
  }
  const file = liveFileName(name)
  if (!file || record.endedAt) return sendJson(res, 404, { error: 'not found' })
  const bytes = await readFile(path.join(liveFolder(deps.library.folder(record.sessionId)), file)).catch(() => undefined)
  if (!bytes) return sendJson(res, 404, { error: 'not found' })
  // A segment is final once written; the playlist changes every few seconds.
  res.writeHead(200, { 'Content-Type': liveMime(file), 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(req.method === 'HEAD' ? undefined : bytes)
}

async function unlock(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, record: LinkRecord): Promise<void> {
  const { password } = UnlockBody.parse(await readJsonBody(req, 4096))
  if (record.privacy !== 'password') return sendJson(res, 404, { error: 'not found' })
  if (!deps.access.allow(`pw:${record.liveId}:${ipOf(deps, req)}`, cap(deps, 10))) return sendJson(res, 429, { error: 'too many tries; wait a minute' })
  if (!(await checkPassword(record.password, password))) return sendJson(res, 401, { error: 'that password is not right' })
  res.setHeader('Set-Cookie', cookie(`frs_pw_${record.liveId}`, deps.access.grantPassword(record.liveId), 7))
  return sendJson(res, 200, { ok: true })
}

/**
 * The owner's share API on the loopback server (behind the run's token):
 *   GET    /api/share/settings                 { settings, listener, ffmpeg }
 *   PUT    /api/share/settings                 a partial settings object; turns the listener on or off
 *   GET|PUT|DELETE /api/share/logo             the branding logo (PNG, at most 512 KB)
 *   GET|PUT /api/share/auth                    viewer sign-in: the email link switch and the OpenID Connect providers (client
 *                                              secrets are write-only: never returned, kept when a change omits them)
 *   GET    /api/share/viewers                  signed-in viewers (email, name, how, since, last seen)
 *   DELETE /api/share/viewers/:ref | ?email=   sign a viewer out everywhere
 *   GET    /api/share/shares[?q=]              every share in the library, with links and views (the Shared list)
 *   GET    /api/share/recordings/:id           this recording's share (or null), links, embed code, views
 *   PUT    /api/share/recordings/:id           make or change the share (ShareInputSchema)
 *   DELETE /api/share/recordings/:id           stop sharing
 *   GET    /api/share/recordings/:id/codes     one-time codes waiting for people (people shares)
 *   POST   /api/share/recordings/:id/make      { what: poster | gif | mp4 } with FFmpeg
 *   GET    /api/share/recordings/:id/file/:what   poster | gif | mp4 for the owner (download)
 *   POST   /api/share/recordings/:id/export    { password? } the static page; returns its folder and zip
 *   GET    /api/share/recordings/:id/export.zip
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { access as fsAccess } from 'node:fs/promises'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody, sendFile } from '../../server/files.js'
import { BadId } from '../../store/library.js'
import type { FeatureContext, FeatureRoutes } from '../types.js'
import { serviceFor } from '../edit/index.js'
import { GIF, MP4, POSTER, mediaFiles, mimeOf, renditionsOf } from './content.js'
import { queueFor, type RenditionStatus } from './renditions.js'
import { exportPage } from './export.js'
import { hasFfmpeg, makeGif, makeMp4, makePoster } from './media.js'
import { SettingsSchema, ShareInputSchema, type Settings, type Share } from './model.js'
import {
  draftShare, getShare, listShares, logoFile, publicShare, readSettings, saveLogo, saveShare, ShareError, stopShare,
  viewCount, writeSettings, expired,
} from './store.js'
import { shareLinks } from './origin.js'
import type { Runtime } from './runtime.js'
import { listSessions, mergeAuth, publicAuth, readAuthSettings, revokeSessions, writeAuthSettings } from './auth-store.js'
import { mailIsSetUp } from './viewer-auth.js'

const MakeBody = z.object({ what: z.enum(['poster', 'gif', 'mp4']) })
const ExportBody = z.object({ password: z.string().min(4).max(200).optional() })

/** Deep enough merge for the settings' two levels. */
export function mergeSettings(old: Settings, patch: unknown): Settings {
  const p = z.record(z.string(), z.unknown()).parse(patch)
  const out: Record<string, unknown> = { ...old }
  for (const [k, v] of Object.entries(p)) {
    const prev = (old as Record<string, unknown>)[k]
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && prev && typeof prev === 'object' ? { ...prev, ...(v as object) } : v
  }
  return SettingsSchema.parse(out)
}

export interface ShareView {
  recordingId: string
  title?: string
  share: ReturnType<typeof publicShare>
  links: string[]
  embed?: { responsive: string; fixed: string; src: string }
  views: number
  expired: boolean
  /** The qualities the share page offers besides the original, smallest first (R3-33). */
  qualities: { height: number; width: number; kbps: number }[]
  /** The background job that makes them: idle, queued, running (height 0 while the main export renders), failed. */
  preparing: RenditionStatus
}

/** Embed code for a link (R3-19, R3-20, R4-77). Parameters: autoplay, t, muted, hide_title, speed, hide_speed. */
export function embedCode(link: string, title: string, params: Record<string, string> = {}): { responsive: string; fixed: string; src: string } {
  const src = new URL(link.replace('/v/', '/e/'))
  for (const [k, v] of Object.entries(params)) if (v) src.searchParams.set(k, v)
  const t = title.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  const s = src.toString().replace(/&/g, '&amp;')
  return {
    src: src.toString(),
    responsive: `<div style="position:relative;padding-bottom:56.25%;height:0"><iframe src="${s}" title="${t}" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen style="position:absolute;inset:0;width:100%;height:100%"></iframe></div>`,
    fixed: `<iframe src="${s}" title="${t}" width="640" height="360" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen></iframe>`,
  }
}

export async function describe(rt: Runtime, ctx: Pick<FeatureContext, 'library' | 'now'>, recordingId: string, share: Share, title?: string): Promise<ShareView> {
  const status = await rt.listenerInfo()
  const l = await shareLinks(ctx.library, recordingId, share, status)
  return {
    recordingId,
    title,
    share: publicShare(share),
    links: l,
    embed: l[0] ? embedCode(l[0], title ?? 'FormRec recording') : undefined,
    views: await viewCount(ctx.library, recordingId, share.shareId),
    expired: expired(share, ctx.now()),
    qualities: (await renditionsOf(ctx.library, recordingId)).map(({ height, width, kbps }) => ({ height, width, kbps })),
    preparing: queueFor(ctx.library).statusOf(recordingId),
  }
}

export function shareRoutes(ctx: FeatureContext, rt: Runtime): FeatureRoutes {
  return async (req, res, parts, url) => {
    if (parts[1] !== 'share') return false
    try {
      await route(ctx, rt, req, res, parts, url)
    } catch (error) {
      const status = error instanceof ShareError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : error instanceof BadId ? 404 : 500
      if (!res.headersSent) sendJson(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message })
    }
    return true
  }
}

async function route(ctx: FeatureContext, rt: Runtime, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
  const method = req.method ?? 'GET'
  const [, , kind, id, sub, extra] = parts
  if (kind === 'settings' && parts.length === 3) {
    if (method === 'GET') return sendJson(res, 200, { settings: await readSettings(ctx.dataDir), listener: rt.listener.status(), ffmpeg: await hasFfmpeg() })
    if (method === 'PUT') {
      const next = mergeSettings(await readSettings(ctx.dataDir), await readJsonBody(req, 64 * 1024))
      await writeSettings(ctx.dataDir, next)
      await rt.apply(next)
      return sendJson(res, 200, { settings: next, listener: rt.listener.status() })
    }
  }
  if (kind === 'auth' && parts.length === 3) {
    if (method === 'PUT') await writeAuthSettings(ctx.dataDir, mergeAuth(await readAuthSettings(ctx.dataDir), await readJsonBody(req, 64 * 1024)))
    if (method === 'GET' || method === 'PUT') return sendJson(res, 200, { ...publicAuth(await readAuthSettings(ctx.dataDir)), mailReady: await mailIsSetUp(ctx.dataDir) })
  }
  if (kind === 'viewers' && method === 'GET' && parts.length === 3) return sendJson(res, 200, { viewers: (await listSessions(ctx.dataDir, ctx.now())).map(({ saml: _names, ...shown }) => shown) })
  if (kind === 'viewers' && method === 'DELETE') {
    const email = url.searchParams.get('email')
    if (!id && !email) return sendJson(res, 400, { error: 'name a viewer: /api/share/viewers/<ref> or ?email=' })
    return sendJson(res, 200, { signedOut: await revokeSessions(ctx.dataDir, id ? { ref: id } : { email: email! }) })
  }
  if (kind === 'logo' && parts.length === 3) {
    if (method === 'GET') return sendFile(req, res, await logoFile(ctx.dataDir), 'image/png')
    if (method === 'PUT') {
      const chunks: Buffer[] = []
      let size = 0
      for await (const c of req) {
        size += (c as Buffer).length
        if (size > 512 * 1024) throw new ShareError(413, 'the logo is larger than 512 KB')
        chunks.push(c as Buffer)
      }
      await saveLogo(ctx.dataDir, Buffer.concat(chunks))
      const s = await readSettings(ctx.dataDir)
      await writeSettings(ctx.dataDir, { ...s, branding: { ...s.branding, logo: true } })
      return sendJson(res, 200, { logo: true })
    }
    if (method === 'DELETE') {
      const s = await readSettings(ctx.dataDir)
      await writeSettings(ctx.dataDir, { ...s, branding: { ...s.branding, logo: false } })
      return sendJson(res, 200, { logo: false })
    }
  }
  if (kind === 'shares' && parts.length === 3 && method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
    const out: ShareView[] = []
    for (const { recordingId, share } of await listShares(ctx.library)) {
      const rec = await ctx.library.get(recordingId).catch(() => undefined)
      if (!rec) continue
      if (q && !`${rec.title} ${rec.summary} ${share.people.join(' ')}`.toLowerCase().includes(q)) continue
      out.push(await describe(rt, ctx, recordingId, share, rec.title))
    }
    return sendJson(res, 200, { shares: out, listener: rt.listener.status() })
  }
  if (kind !== 'recordings' || !id) return sendJson(res, 404, { error: 'no such route' })
  const rec = await ctx.library.get(id)
  if (!rec) return sendJson(res, 404, { error: `no recording ${id}` })
  if (!sub) {
    if (method === 'GET') {
      const share = await getShare(ctx.library, id)
      return sendJson(res, 200, share ? await describe(rt, ctx, id, share, rec.title) : { recordingId: id, title: rec.title, share: null, links: [], views: 0, expired: false, qualities: [], preparing: { state: 'idle' } })
    }
    if (method === 'PUT') {
      const input = ShareInputSchema.parse(await readJsonBody(req, 64 * 1024))
      const share = await saveShare(ctx.library, id, input, 'person', ctx.now())
      // A poster for link previews, made once when FFmpeg is present; sharing never waits on it failing.
      if (!(await mediaFiles(ctx.library, rec)).poster) await makePoster(ctx.library, rec).catch(() => undefined)
      // The smaller qualities the share page switches between, made in the background (R3-33).
      queueFor(ctx.library).enqueue(id)
      return sendJson(res, 200, await describe(rt, ctx, id, share, rec.title))
    }
    if (method === 'DELETE') {
      const stopped = await stopShare(ctx.library, id)
      if (stopped) await serviceFor(ctx.library).dropRenditions(id).catch(() => undefined)
      return sendJson(res, 200, { stopped })
    }
  }
  if (sub === 'codes' && method === 'GET') {
    const share = await getShare(ctx.library, id)
    return sendJson(res, 200, { codes: share ? rt.access.pending(share.shareId) : [] })
  }
  if (sub === 'make' && method === 'POST') {
    const { what } = MakeBody.parse(await readJsonBody(req, 1024))
    const file = await (what === 'poster' ? makePoster : what === 'gif' ? makeGif : makeMp4)(ctx.library, rec)
    return sendJson(res, 200, { file })
  }
  if (sub === 'file' && extra && method === 'GET') {
    const name = ({ poster: POSTER, gif: GIF, mp4: MP4 } as Record<string, string>)[extra]
    if (!name) return sendJson(res, 404, { error: 'no such file' })
    const file = path.join(ctx.library.folder(id), name)
    if (!(await fsAccess(file).then(() => true, () => false))) return sendJson(res, 404, { error: 'not made yet' })
    if (url.searchParams.get('download') === '1') res.setHeader('Content-Disposition', `attachment; filename="${id}${path.extname(name)}"`)
    return sendFile(req, res, file, mimeOf(name))
  }
  if (sub === 'export' && method === 'POST') {
    const { password } = ExportBody.parse(await readJsonBody(req, 4096))
    const settings = await readSettings(ctx.dataDir)
    const share = (await getShare(ctx.library, id)) ?? draftShare(settings)
    return sendJson(res, 200, await exportPage(ctx.library, ctx.webDir, rec, share, settings, { password }))
  }
  if (sub === 'export.zip' && method === 'GET') {
    const zip = path.join(ctx.dataDir, 'share', 'exports', `${id}.zip`)
    res.setHeader('Content-Disposition', `attachment; filename="${id}-share-page.zip"`)
    return sendFile(req, res, zip, 'application/zip')
  }
  return sendJson(res, 404, { error: 'no such route' })
}

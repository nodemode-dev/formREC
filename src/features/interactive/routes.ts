/**
 * The owner's interactive-demo API on the loopback server (behind the run's token):
 *   GET  /api/interactive/:id               { demo, canBuild, reason?, links, embed } the demo (null until built) and where it opens
 *   PUT  /api/interactive/:id               edits: { title?, steps?: [{ id, title?, text?, hidden?, hotspot? (null removes) }], end? }
 *   POST /api/interactive/:id/build         make the pictures and the demo, or make them again (edits are kept)
 *   POST /api/interactive/:id/export        write the zip; { zip, bytes, files }
 *   GET  /api/interactive/:id/export.zip    the zip, as a download
 *   GET  /api/interactive/:id/insights      what viewers did: views, where they stop, hotspot against Next, call to action, completion
 *   POST /api/interactive/:id/translate/:lang   the demo's words in a language the transcript has a translation for
 *   DELETE /api/interactive/:id/translate/:lang  take that language away
 * The demo's pictures are the recording's files interactive-<n>.webp|png, served by the media route to the owner.
 * Viewers get /i/:shareId and /s-api/:shareId/interactive/<n>.webp|png from the share listener (share/listener.ts).
 */
import path from 'node:path'
import { z } from 'zod'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { sendJson } from '../../server/http.js'
import { readJsonBody, sendFile } from '../../server/files.js'
import { BadId } from '../../store/library.js'
import type { FeatureContext, FeatureRoutes } from '../types.js'
import { ffmpegInfo } from '../edit/media.js'
import { shareLinks } from '../share/origin.js'
import { getShare } from '../share/store.js'
import { runtimeFor } from '../share/index.js'
import type { Runtime } from '../share/runtime.js'
import { LANGUAGE } from '../transcripts/schema.js'
import { readEvents } from '../share/store.js'
import { applyEdits, buildDemo, clickMoments, planWithClicks } from './build.js'
import { exportDemo } from './export.js'
import { demoInsights } from './insights.js'
import { EditsSchema, InteractiveError, type Demo } from './model.js'
import { readDemo, writeDemo } from './store.js'
import { dropTranslation, translateDemo, translationState, type TranslationState } from './translate.js'

export interface DemoState {
  recordingId: string
  demo: Demo | null
  canBuild: boolean
  reason?: string
  /** Demo links on the share servers (empty until the recording is shared): the page, and the embeddable page. */
  links: string[]
  embed: string[]
  /** The languages the transcript has translations for, and what the demo has of each. */
  translation: TranslationState
}

/** Whether a demo can be made from this recording here, and why not. */
export async function buildability(rec: Recording, library?: Library): Promise<{ ok: boolean; reason?: string }> {
  const main = rec.video ?? rec.tracks.find((t) => t.kind === 'screen')?.file
  if (!main) return { ok: false, reason: 'this recording has no picture' }
  const moments = library ? await clickMoments(library, rec).catch(() => []) : []
  if (planWithClicks(rec, moments).length === 0) return { ok: false, reason: 'this recording has no steps or recorded clicks; a walkthrough, a recording with chapters or one with its clicks recorded makes a demo' }
  if (!(await ffmpegInfo()).found) return { ok: false, reason: 'FFmpeg was not found; install it (https://ffmpeg.org/download.html) or set FORMREC_FFMPEG' }
  return { ok: true }
}

/** The demo's links: the share links with /v/ turned into /i/, so each share server (LAN, tunnel, relay) answers them. */
export async function demoLinks(rt: Runtime, library: Library, id: string): Promise<{ links: string[]; embed: string[] }> {
  const share = await getShare(library, id)
  if (!share) return { links: [], embed: [] }
  const links = (await shareLinks(library, id, share, await rt.listenerInfo())).map((l) => l.replace('/v/', '/i/'))
  return { links, embed: links.map((l) => `${l}?embed=1`) }
}

export async function stateOf(rt: Runtime, library: Library, rec: Recording): Promise<DemoState> {
  const can = await buildability(rec, library)
  const demo = (await readDemo(library, rec.id).catch(() => undefined)) ?? null
  return { recordingId: rec.id, demo, canBuild: can.ok, ...(can.reason ? { reason: can.reason } : {}), ...(await demoLinks(rt, library, rec.id)), translation: await translationState(library, rec.id, demo) }
}

/** What viewers did with the demo, for the owner (counts only, shown steps only). */
export async function insightsOf(library: Library, id: string) {
  const demo = await readDemo(library, id)
  if (!demo) throw new InteractiveError(404, 'this recording has no interactive demo yet; build it first')
  return demoInsights(demo, await readEvents(library, id))
}

export async function editDemo(library: Library, id: string, body: unknown): Promise<Demo> {
  const demo = await readDemo(library, id)
  if (!demo) throw new InteractiveError(404, 'this recording has no interactive demo yet; build it first')
  return writeDemo(library, id, applyEdits(demo, EditsSchema.parse(body)))
}

export function interactiveRoutes(ctx: FeatureContext): FeatureRoutes {
  const rt = runtimeFor(ctx)
  return async (req, res, parts) => {
    if (parts[1] !== 'interactive' || !parts[2]) return false
    try {
      await route(ctx, rt, req, res, parts)
    } catch (error) {
      const status = error instanceof InteractiveError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : error instanceof BadId ? 404 : 500
      if (!res.headersSent) sendJson(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message })
    }
    return true
  }
}

async function route(ctx: FeatureContext, rt: Runtime, req: Parameters<FeatureRoutes>[0], res: Parameters<FeatureRoutes>[1], parts: string[]): Promise<void> {
  const id = parts[2]!
  const sub = parts[3]
  const method = req.method ?? 'GET'
  const rec = await ctx.library.get(id)
  if (!rec) return sendJson(res, 404, { error: `no recording ${id}` })
  if (parts.length === 3 && method === 'GET') return sendJson(res, 200, await stateOf(rt, ctx.library, rec))
  if (parts.length === 3 && method === 'PUT') {
    await editDemo(ctx.library, id, await readJsonBody(req, 256 * 1024))
    return sendJson(res, 200, await stateOf(rt, ctx.library, rec))
  }
  if (sub === 'build' && parts.length === 4 && method === 'POST') {
    const can = await buildability(rec, ctx.library)
    if (!can.ok) throw new InteractiveError(409, can.reason ?? 'a demo cannot be made from this recording')
    await buildDemo(ctx.library, rec)
    return sendJson(res, 200, await stateOf(rt, ctx.library, rec))
  }
  if (sub === 'insights' && parts.length === 4 && method === 'GET') return sendJson(res, 200, await insightsOf(ctx.library, id))
  if (sub === 'translate' && parts.length === 5 && (method === 'POST' || method === 'DELETE')) {
    const lang = parts[4]!
    if (!LANGUAGE.test(lang)) throw new InteractiveError(400, 'not a language code')
    if (method === 'POST') await translateDemo(ctx.library, ctx.dataDir, id, lang)
    else await dropTranslation(ctx.library, id, lang)
    return sendJson(res, 200, await stateOf(rt, ctx.library, rec))
  }
  if (sub === 'export' && parts.length === 4 && method === 'POST') return sendJson(res, 200, await exportDemo(ctx.library, ctx.dataDir, ctx.webDir, id))
  if (sub === 'export.zip' && parts.length === 4 && method === 'GET') {
    const made = await exportDemo(ctx.library, ctx.dataDir, ctx.webDir, id)
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(made.zip, '.zip')}-demo.zip"`)
    return sendFile(req, res, made.zip, 'application/zip')
  }
  return sendJson(res, 404, { error: 'no such route' })
}

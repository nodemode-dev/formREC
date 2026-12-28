/**
 * The phone capture routes on the loopback server (behind the run's token), issue #7:
 *   GET    /api/phone/sources                 what can be recorded here: Android devices and emulators (adb),
 *                                             booted iOS Simulators, AirPlay mirror windows, and what is missing
 *   POST   /api/phone/feed/start              { sessionId, source } the phone becomes the take's picture (feed.ts)
 *   POST   /api/phone/feed/begin              { sessionId } the shell started recording the iPhone: its tracks start now
 *   POST   /api/phone/feed/pause | resume     { sessionId }
 *   POST   /api/phone/feed/stop               { sessionId, durationMs? } -> { durationMs, tracks, notes }
 *   GET    /api/phone/feed?sessionId=         the feed's state
 *   POST   /api/phone/files?name=             a phone recording to narrate over (files.ts)
 *   GET    /api/phone/files/:id | DELETE      it, for the stage | gone
 *   POST   /api/phone/recordings/:id/export   { layout } a portrait or framed copy of a phone take (export.ts)
 *   GET    /api/phone/recordings/:id/export/:layout  that copy, as a download
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { stat } from 'node:fs/promises'
import { z } from 'zod'
import { readJsonBody, sendFile } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import type { FeatureContext } from '../types.js'
import { MAX_TAKE_MS } from '../../model/session.js'
import { adbHowTo, findAdb, findPhoneFfmpeg, listAirPlay, listAndroid, listSimulators } from './discover.js'
import { PhoneFeed, PhoneFeedError, PhoneSourceSchema, probeMs } from './feed.js'
import { FILE_ID, PhoneFileError, phoneFilePath, receivePhoneFile, removePhoneFile } from './files.js'
import { SCRCPY_VERSION } from './scrcpy.js'
import { exportFile, exportPhoneTake, ExportError, LAYOUTS } from './export.js'

const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
const SessionSchema = z.object({ sessionId: z.string().regex(SESSION_ID) })
const StartSchema = SessionSchema.extend({ source: PhoneSourceSchema })
const StopSchema = SessionSchema.extend({ durationMs: z.number().min(0).max(MAX_TAKE_MS).optional() })
const ExportSchema = z.object({ layout: z.enum(LAYOUTS) })

let feed: PhoneFeed | undefined

export function feedFor(ctx: FeatureContext): PhoneFeed {
  feed ??= new PhoneFeed({ port: () => ctx.port(), token: ctx.token, pageKey: ctx.pageKey, dataDir: ctx.dataDir })
  return feed
}

export async function stopFeed(): Promise<void> {
  const running = feed
  feed = undefined
  await running?.stopAll()
}

async function json<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await readJsonBody(req))
  if (!parsed.success) throw new PhoneFeedError(400, parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return parsed.data
}

export async function sourcesView(platform: NodeJS.Platform = process.platform) {
  const [adb, ffmpeg] = await Promise.all([findAdb(), findPhoneFfmpeg()])
  const [android, simulators, airplay] = await Promise.all([listAndroid(adb), listSimulators(platform), listAirPlay(platform)])
  return {
    platform,
    adb: { found: Boolean(adb), howTo: adb ? '' : adbHowTo(platform) },
    ffmpeg: Boolean(ffmpeg),
    scrcpy: SCRCPY_VERSION,
    android,
    simulators,
    airplay: airplay.map((w) => ({ id: w.id, owner: w.owner, width: w.crop.width, height: w.crop.height })),
  }
}

async function answer(res: ServerResponse, work: () => Promise<unknown>): Promise<true> {
  try {
    sendJson(res, 200, await work())
  } catch (error) {
    const status = error instanceof PhoneFeedError || error instanceof PhoneFileError || error instanceof ExportError ? error.status : 500
    sendJson(res, status || 502, { error: (error as Error).message })
  }
  return true
}

export function phoneRoutes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'phone' || parts.length < 3) return false
    const method = req.method ?? 'GET'
    const [, , area, a, b, c] = parts
    if (area === 'sources' && parts.length === 3 && method === 'GET') return answer(res, () => sourcesView())
    if (area === 'feed') {
      const running = feedFor(ctx)
      if (parts.length === 3 && method === 'GET') {
        const id = url.searchParams.get('sessionId') ?? ''
        return answer(res, async () => ({ feed: SESSION_ID.test(id) ? running.status(id) ?? null : null, active: running.active() }))
      }
      if (parts.length !== 4 || method !== 'POST') return false
      if (a === 'start') return answer(res, async () => { const i = await json(req, StartSchema); return running.start(i.sessionId, i.source) })
      if (a === 'begin') return answer(res, async () => running.begin((await json(req, SessionSchema)).sessionId))
      if (a === 'pause') return answer(res, async () => running.pause((await json(req, SessionSchema)).sessionId))
      if (a === 'resume') return answer(res, async () => running.resume((await json(req, SessionSchema)).sessionId))
      if (a === 'stop') return answer(res, async () => { const i = await json(req, StopSchema); return running.stop(i.sessionId, { durationMs: i.durationMs }) })
      return false
    }
    if (area === 'files') {
      if (parts.length === 3 && method === 'POST') {
        return answer(res, async () => {
          const name = (url.searchParams.get('name') ?? 'Phone recording').replace(/[\u0000-\u001f]/g, '').slice(0, 200)
          const got = await receivePhoneFile(ctx.dataDir, req)
          const ffmpeg = await findPhoneFfmpeg()
          const durationMs = ffmpeg ? await probeMs(ffmpeg, got.file) : undefined
          return { id: got.id, name, bytes: got.bytes, ...(durationMs !== undefined ? { durationMs } : {}) }
        })
      }
      if (parts.length !== 4 || !a || !FILE_ID.test(a)) return false
      if (method === 'GET') {
        await sendFile(req, res, phoneFilePath(ctx.dataDir, a), 'video/mp4')
        return true
      }
      if (method === 'DELETE') return answer(res, async () => { await removePhoneFile(ctx.dataDir, a); return { removed: a } })
      return false
    }
    if (area === 'recordings' && a && /^[a-z0-9][a-z0-9-]{0,80}$/.test(a) && b === 'export') {
      if (parts.length === 5 && method === 'POST') {
        return answer(res, async () => exportPhoneTake(ctx.library, a, (await json(req, ExportSchema)).layout))
      }
      if (parts.length === 6 && method === 'GET' && c && (LAYOUTS as readonly string[]).includes(c)) {
        const file = exportFile(ctx.library, a, c as (typeof LAYOUTS)[number])
        if (!(await stat(file).catch(() => undefined))) { sendJson(res, 404, { error: 'make the export first' }); return true }
        res.setHeader('Content-Disposition', `attachment; filename="phone-${c}.mp4"`)
        await sendFile(req, res, file, 'video/mp4')
        return true
      }
    }
    return false
  }
}

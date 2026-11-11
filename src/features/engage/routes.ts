/**
 * The engage routes on the loopback server (behind the run's token), always as the owner:
 *   GET|PATCH  /api/engage/settings                       notification settings and the owner's name (R4-88)
 *   GET        /api/engage/people                         the people mentions can name
 *   GET        /api/engage/notifications                  the owner's notifications, newest first, after a scan of the share events
 *   POST       /api/engage/notifications/read             { ids: string[] } or { all: true }
 *   GET        /api/engage/digest?hours=24                the digest of a period (R3-59)
 *   GET        /api/engage/hub?days=90&own=1 | /hub/csv   the insights hub and its CSV (R3-55, R3-56, R4-44, R4-45)
 *   GET        /api/engage/activity?from=&to= | /activity/csv   the activity log (R4-43)
 *   GET        /api/engage/history                        recently watched (R4-20)
 *   GET|POST   /api/engage/requests | DELETE /requests/:id     video requests (R3-63)
 *   *          /api/engage/rec/:recordingId/...           one recording: handlers.ts handleEngage (the same paths the share listener forwards)
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody, sendFile } from '../../server/files.js'
import type { FeatureRoutes } from '../types.js'
import { closeRequest, createRequest, EngageError, handleEngage, ownerViewer, type EngageResult } from './handlers.js'
import { digest, hub, recentlyWatched, scanShareEvents } from './hub.js'
import { activityCsv, hubCsv } from './insights.js'
import { OWNER_ID, type EngageStore } from './store.js'

export async function sendResult(req: IncomingMessage, res: ServerResponse, result: EngageResult): Promise<void> {
  if ('file' in result) return sendFile(req, res, result.file, result.type)
  if ('text' in result) {
    res.writeHead(result.status, {
      'Content-Type': result.type, 'Cache-Control': 'no-store',
      ...(result.filename ? { 'Content-Disposition': `attachment; filename="${result.filename.replace(/[^A-Za-z0-9._-]/g, '-')}"` } : {}),
    }).end(result.text)
    return
  }
  sendJson(res, result.status, result.body)
}

const ReadSchema = z.object({ ids: z.array(z.string().max(41)).max(2000).optional(), all: z.boolean().optional() })

async function body(req: IncomingMessage): Promise<unknown> {
  return readJsonBody(req).catch(() => undefined)
}

export function engageRoutes(store: EngageStore): FeatureRoutes {
  return async (req, res, parts, url) => {
    if (parts[1] !== 'engage') return false
    const method = req.method ?? 'GET'
    const [, , kind, a, ...rest] = parts
    const me = await ownerViewer(store)
    const json = (status: number, value: unknown) => sendJson(res, status, value)
    try {
      if (kind === 'rec' && a) {
        const upload = rest[0] === 'replies' && method === 'POST'
        const result = await handleEngage(store, me, a, {
          method, path: rest, query: url.searchParams,
          body: upload || method === 'GET' || method === 'DELETE' ? undefined : await body(req),
          stream: upload ? req : undefined,
        })
        await sendResult(req, res, result)
        return true
      }
      if (kind === 'settings' && !a && method === 'GET') { json(200, await store.settings()); return true }
      if (kind === 'settings' && !a && method === 'PATCH') {
        try { json(200, await store.setSettings(await body(req))) } catch (error) { json(400, { error: (error as Error).message }) }
        return true
      }
      if (kind === 'people' && method === 'GET') { json(200, await store.people()); return true }
      if (kind === 'notifications' && !a && method === 'GET') {
        await scanShareEvents(store)
        const { items } = await store.notifications()
        const mine = items.filter((n) => n.to === OWNER_ID).reverse()
        json(200, { items: mine.slice(0, 300), unread: mine.filter((n) => !n.read).length })
        return true
      }
      if (kind === 'notifications' && a === 'read' && method === 'POST') {
        const parsed = ReadSchema.safeParse(await body(req))
        if (!parsed.success) { json(400, { error: 'ids or all' }); return true }
        await store.markRead(parsed.data.all ? 'all' : parsed.data.ids ?? [])
        json(200, { ok: true })
        return true
      }
      if (kind === 'digest' && method === 'GET') {
        const hours = Math.min(24 * 31, Math.max(1, Number(url.searchParams.get('hours') ?? 24) || 24))
        json(200, await digest(store, new Date(store.now().getTime() - hours * 3600_000)))
        return true
      }
      if (kind === 'hub' && method === 'GET') {
        const days = Math.min(365, Math.max(7, Number(url.searchParams.get('days') ?? 90) || 90))
        const value = await hub(store, days, url.searchParams.get('own') === '1')
        if (a === 'csv') await sendResult(req, res, { status: 200, text: hubCsv(value), type: 'text/csv; charset=utf-8', filename: 'formrec-engagement.csv' })
        else json(200, value)
        return true
      }
      if (kind === 'activity' && method === 'GET') {
        const day = /^\d{4}-\d{2}-\d{2}$/
        const from = url.searchParams.get('from') ?? undefined
        const to = url.searchParams.get('to') ?? undefined
        if ((from && !day.test(from)) || (to && !day.test(to))) { json(400, { error: 'from and to are YYYY-MM-DD' }); return true }
        const items = await store.activity()
        if (a === 'csv') await sendResult(req, res, { status: 200, text: activityCsv(items, from, to), type: 'text/csv; charset=utf-8', filename: 'formrec-activity.csv' })
        else json(200, items.filter((x) => (!from || x.at.slice(0, 10) >= from) && (!to || x.at.slice(0, 10) <= to)).reverse().slice(0, 500))
        return true
      }
      if (kind === 'history' && method === 'GET') { json(200, await recentlyWatched(store)); return true }
      if (kind === 'requests' && !a && method === 'GET') { json(200, (await store.requests()).slice().reverse()); return true }
      if (kind === 'requests' && !a && method === 'POST') { json(201, await createRequest(store, me, await body(req))); return true }
      if (kind === 'requests' && a && method === 'DELETE') { json(200, await closeRequest(store, me, a)); return true }
      json(404, { error: 'no such engage route' })
      return true
    } catch (error) {
      if (error instanceof EngageError) { json(error.status, { error: error.message }); return true }
      throw error
    }
  }
}

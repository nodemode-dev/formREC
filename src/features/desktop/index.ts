/**
 * The desktop feature: what the FormRec app's Tauri shell (src-tauri) needs from the server, behind the run's token.
 *   GET  /api/desktop/settings                 the desktop app's settings (defaults until saved)
 *   PUT  /api/desktop/settings                 save them (validated; the page then hands them to the shell)
 *   PUT  /api/desktop/recordings/:id/clicks    the take's system-wide click log (desktop-clicks.json), then imported
 *                                              as the annotate feature's click ripples (importClicks), with zoom
 *                                              keyframes on the click areas when the settings' zoomOnClicks is on
 *   GET  /api/desktop/recordings/:id/clicks    read it back
 * formrec:// links are read by the documents feature (GET /api/documents/deeplink?url=), not here.
 * MCP: formrec_desktop_clicks (read only) gives an agent the click log of a recording.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import type { Feature, FeatureContext } from '../types.js'
import { importClicks } from '../annotate/track.js'
import { CLICKS_SIDECAR, ClickLogSchema, DesktopSettingsSchema, defaultSettings } from './schema.js'

const ID = 'desktop'
const RECORDING_ID = /^[a-z0-9][a-z0-9-]{0,80}$/

async function body<T>(req: IncomingMessage, res: ServerResponse, schema: z.ZodType<T>, limit = 256 * 1024): Promise<T | undefined> {
  let raw: unknown
  try {
    raw = await readJsonBody(req, limit)
  } catch (error) {
    sendJson(res, 400, { error: (error as Error).message })
    return undefined
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    sendJson(res, 400, { error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') })
    return undefined
  }
  return parsed.data
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== ID) return false
    const method = req.method ?? 'GET'
    const [, , kind, rid, what] = parts
    if (kind === 'settings' && parts.length === 3) {
      if (method === 'GET') {
        sendJson(res, 200, (await readFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema)) ?? defaultSettings())
        return true
      }
      if (method === 'PUT') {
        const value = await body(req, res, DesktopSettingsSchema)
        if (value) sendJson(res, 200, await writeFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema, value))
        return true
      }
    }
    if (kind === 'recordings' && rid && what === 'clicks' && parts.length === 5) {
      if (!RECORDING_ID.test(rid) || !(await ctx.library.exists(rid))) {
        sendJson(res, 404, { error: `no recording ${rid}` })
        return true
      }
      if (method === 'GET') {
        const log = await readSidecar(ctx.library, rid, CLICKS_SIDECAR, ClickLogSchema)
        sendJson(res, log ? 200 : 404, log ?? { error: 'this recording has no click log' })
        return true
      }
      if (method === 'PUT') {
        const log = await body(req, res, ClickLogSchema, 2 * 1024 * 1024)
        if (!log) return true
        const saved = await writeSidecar(ctx.library, rid, CLICKS_SIDECAR, ClickLogSchema, log)
        // The clicks become ripples on the annotate track (the same import as POST /api/annotate/:id/clicks); the log
        // is kept either way, so a failed import never loses it.
        const prefs = (await readFeatureJson(ctx.dataDir, ID, 'settings', DesktopSettingsSchema)) ?? defaultSettings()
        let annotate: { clicks: number; zooms: number } | { error: string }
        try {
          const done = await importClicks(ctx.library, rid, saved, { zoom: prefs.zoomOnClicks }, ctx.now())
          annotate = { clicks: done.clicks, zooms: done.zooms }
        } catch (error) {
          annotate = { error: (error as Error).message }
        }
        sendJson(res, 200, { ...saved, annotate })
        return true
      }
    }
    sendJson(res, 404, { error: 'no such desktop route' })
    return true
  }
}

export const feature: Feature = {
  id: ID,
  routes,
  mcp(server, deps) {
    server.registerTool('formrec_desktop_clicks', {
      title: 'Clicks of a desktop recording',
      description: 'The clicks the FormRec desktop app saw in any app while a screen take recorded (macOS and Windows): each click\'s time in ms on the recording\'s timeline, its position in pixels of the recorded display, and the button. Use it to find the moments a person clicked, for chapters or zooms. Returns an empty list when the recording has none.',
      inputSchema: { id: z.string().regex(RECORDING_ID).describe('The recording id, from formrec_list') },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async ({ id }) => {
      const log = (await deps.library.exists(id)) ? await readSidecar(deps.library, id, CLICKS_SIDECAR, ClickLogSchema) : undefined
      const value = log ?? { formrec: 1, kind: 'clicks', screen: null, clicks: [] }
      return { content: [{ type: 'text', text: JSON.stringify(value) }] }
    })
  },
}

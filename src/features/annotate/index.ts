/**
 * The annotate feature: drawing while recording, click highlights, confetti, blur, overlays added afterwards and zoom
 * keyframes, all as one timed vector track per recording (annotate.json, see schema.ts), never burnt into the source.
 *
 * Routes (behind the run's token):
 *   GET    /api/annotate/:id                     the track ({ formrec: 1, kind: 'annotate', items: [] } when none)
 *   PUT    /api/annotate/:id                     replace the track (the editor's save, the studio's take)
 *   POST   /api/annotate/:id/items               { items: [...] } add items (an existing id is replaced)
 *   DELETE /api/annotate/:id/items/:itemId       remove one item
 *   POST   /api/annotate/:id/clicks[?zoom=1]     the desktop agent's click log (schema.ts ClickLogSchema)
 *   POST   /api/annotate/:id/auto-zoom           { scale? } zoom keyframes on the click areas
 *   GET    /api/annotate/:id/filter?width&height[&fps]  the FFmpeg filter graph an export would use (text)
 * MCP: formrec_annotations (read), formrec_annotate (add), formrec_annotate_remove, formrec_annotate_auto_zoom.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { BadId } from '../../store/library.js'
import { filterScript } from './render.js'
import { KINDS } from './schema.js'
import { AnnotateError, addAutoZoom, addItems, importClicks, readTrack, removeItems, replaceTrack } from './track.js'

const BODY_LIMIT = 8 * 1024 * 1024
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,40}$/
const ItemsBody = z.object({ items: z.array(z.unknown()).min(1).max(5000) })
const ZoomBody = z.object({ scale: z.number().min(1.2).max(6).optional() }).default({})

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== 'annotate') return false
    const id = parts[2]
    const method = req.method ?? 'GET'
    const lib = ctx.library
    try {
      if (!id) return void sendJson(res, 404, { error: 'which recording?' }), true
      lib.folder(id)
      const sub = parts[3]
      if (!sub && parts.length === 3) {
        if (method === 'GET') return void sendJson(res, 200, await readTrack(lib, id)), true
        if (method === 'PUT') return void sendJson(res, 200, await replaceTrack(lib, id, await readJsonBody(req, BODY_LIMIT), ctx.now())), true
      }
      if (sub === 'items' && parts.length === 4 && method === 'POST') {
        const body = ItemsBody.safeParse(await readJsonBody(req, BODY_LIMIT))
        if (!body.success) throw new AnnotateError('send { items: [...] }')
        const { track, added } = await addItems(lib, id, body.data.items, ctx.now())
        return void sendJson(res, 200, { track, added: added.map((i) => i.id) }), true
      }
      if (sub === 'items' && parts.length === 5 && method === 'DELETE') {
        const item = parts[4]!
        if (!ITEM_ID.test(item)) throw new AnnotateError('not an item id')
        const { track, removed } = await removeItems(lib, id, [item], ctx.now())
        if (removed === 0) throw new AnnotateError(`no item ${item}`, 404)
        return void sendJson(res, 200, track), true
      }
      if (sub === 'clicks' && parts.length === 4 && method === 'POST') {
        const result = await importClicks(lib, id, await readJsonBody(req, BODY_LIMIT), { zoom: url.searchParams.get('zoom') === '1' }, ctx.now())
        return void sendJson(res, 200, result), true
      }
      if (sub === 'auto-zoom' && parts.length === 4 && method === 'POST') {
        const body = ZoomBody.safeParse(await readJsonBody(req, 4096).catch(() => ({})))
        if (!body.success) throw new AnnotateError('scale is 1.2 to 6')
        return void sendJson(res, 200, await addAutoZoom(lib, id, body.data, ctx.now())), true
      }
      if (sub === 'filter' && parts.length === 4 && method === 'GET') {
        const track = await readTrack(lib, id)
        const rec = await lib.get(id)
        const width = Number(url.searchParams.get('width') ?? 1920)
        const height = Number(url.searchParams.get('height') ?? 1080)
        const fps = Number(url.searchParams.get('fps') ?? 30)
        const { script } = filterScript(track, { width, height, fps, durationMs: Math.max(1, rec?.durationMs ?? 1) })
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(script)
        return true
      }
      sendJson(res, 404, { error: 'no such annotate route' })
      return true
    } catch (error) {
      const status = error instanceof AnnotateError ? error.status : error instanceof BadId ? 400 : /must be|between/.test((error as Error).message) ? 400 : 500
      sendJson(res, status, { error: (error as Error).message })
      return true
    }
  }
}

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }
async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await work(), null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

const recId = z.string().describe('recording id from formrec_list')
const at = z.number().min(0).describe('seconds from the start of the recording')
const forS = z.number().min(0.1).max(3600).describe('how many seconds it stays on screen')
const coord = z.number().min(0).max(1)

/** The MCP tools: an agent reads the track and adds a callout, a box, an arrow, a blur area or a zoom at a time. */
export function annotateTools(server: McpServer, deps: FeatureMcpDeps): void {
  const lib = deps.library
  server.registerTool('formrec_annotations', {
    title: 'Read a recording\'s annotations',
    description: 'The annotate track of one recording: every overlay (text, box, arrow, highlight), pen stroke, click ripple, confetti burst, blur area and zoom keyframe, with startMs and endMs and coordinates from 0 to 1 on the screen picture (0,0 is the top left). Read this before adding, to avoid covering an existing callout.',
    inputSchema: { id: recId },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ id }) => reply(async () => {
    const track = await readTrack(lib, id)
    const counts = Object.fromEntries(KINDS.map((k) => [k, track.items.filter((i) => i.kind === k).length]))
    return { id, counts, items: track.items }
  }))

  server.registerTool('formrec_annotate', {
    title: 'Add an annotation to a recording',
    description: 'Add one annotation at a time on the recording\'s timeline, drawn over the picture in the player and in exports, never burnt into the source. kind: "text" (a callout: text, x, y), "box" or "highlight" or "blur" (an area: x, y, w, h; blur hides sensitive information), "arrow" (x, y to x2, y2), "zoom" (zoom to x, y by scale), "confetti" (a burst at x, y). Coordinates are 0 to 1 on the screen picture; at and for are in seconds. Returns the new item id (pass id to replace an item you added before).',
    inputSchema: {
      id: recId,
      kind: z.enum(['text', 'box', 'highlight', 'blur', 'arrow', 'zoom', 'confetti']),
      at,
      for: forS.default(4),
      x: coord.describe('left edge (area, text) or point (arrow tail, zoom centre, confetti)'),
      y: coord.describe('top edge (area, text) or point'),
      w: coord.optional().describe('area width (box, highlight, blur)'),
      h: coord.optional().describe('area height (box, highlight, blur)'),
      x2: coord.optional().describe('arrow head x'),
      y2: coord.optional().describe('arrow head y'),
      text: z.string().max(280).optional().describe('the callout text (kind text)'),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('#rrggbb, default orange'),
      scale: z.number().min(1.2).max(6).optional().describe('zoom factor (kind zoom), default 2'),
      itemId: z.string().regex(ITEM_ID).optional().describe('replace the item with this id'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const startMs = Math.round(input.at * 1000)
    const endMs = startMs + Math.round(input.for * 1000)
    const color = (input.color ?? '#ff6a1a').toLowerCase()
    const base = { ...(input.itemId ? { id: input.itemId } : {}), startMs, endMs }
    const area = { x: input.x, y: input.y, w: input.w ?? 0.2, h: input.h ?? 0.12 }
    const item = ((): Record<string, unknown> => {
      switch (input.kind) {
        case 'text':
          if (!input.text) throw new Error('a text annotation needs text')
          return { ...base, kind: 'text', x: input.x, y: input.y, text: input.text, color: input.color?.toLowerCase() ?? '#ffffff' }
        case 'arrow':
          if (input.x2 === undefined || input.y2 === undefined) throw new Error('an arrow needs x2 and y2 (its head)')
          return { ...base, kind: 'arrow', x1: input.x, y1: input.y, x2: input.x2, y2: input.y2, color }
        case 'zoom':
          return { ...base, kind: 'zoom', x: input.x, y: input.y, scale: input.scale ?? 2 }
        case 'confetti':
          return { ...base, kind: 'confetti', x: input.x, y: input.y, seed: startMs % 100000 }
        case 'highlight':
          return { ...base, kind: 'highlight', ...area, ...(input.color ? { color: input.color.toLowerCase() } : {}) }
        case 'blur':
          return { ...base, kind: 'blur', ...area }
        default:
          return { ...base, kind: 'box', ...area, color }
      }
    })()
    const { added } = await addItems(lib, input.id, [item])
    return { id: input.id, added: added[0] }
  }))

  server.registerTool('formrec_annotate_remove', {
    title: 'Remove annotations',
    description: 'Remove annotations from a recording\'s track by item id (from formrec_annotations). The recording itself is never changed.',
    inputSchema: { id: recId, items: z.array(z.string().regex(ITEM_ID)).min(1).max(500) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ id, items }) => reply(async () => ({ id, removed: (await removeItems(lib, id, items)).removed })))

  server.registerTool('formrec_annotate_auto_zoom', {
    title: 'Zoom on the click areas',
    description: 'Add zoom keyframes where the clicks are (clicks close in time and place become one zoom that eases in before the first and out after the last). Needs click items on the track (from the studio or the desktop agent\'s click log).',
    inputSchema: { id: recId, scale: z.number().min(1.2).max(6).optional().describe('zoom factor, default 2') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ id, scale }) => reply(async () => ({ id, zooms: (await addAutoZoom(lib, id, { scale })).zooms })))
}

export const feature: Feature = {
  id: 'annotate',
  routes,
  mcp: annotateTools,
}

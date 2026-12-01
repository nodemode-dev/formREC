/**
 * The autozoom feature: zoom suggestions from where the action is, applied as zoom operations through edit's service
 * (annotate's zoom items, drawn by the player and by edit's one exporter; there is no second renderer). Sources: a
 * walkthrough's clicks and typing (each chapter's action, time and target box), and a person's clicks (clicks.jsonl
 * from the studio and the extension, the desktop app's click log, the click ripples on the annotate track).
 *
 * Routes (behind the token), under /api/autozoom/:
 *   GET    :id[?fill&minScale&maxScale&easeMs&minHoldMs&mergeGapMs&pointScale]   the suggestions { from, suggestions, covered, options }
 *   POST   :id {ids?, all?, options?}   apply the suggestions with these ids (all of them when none are named)
 *   DELETE :id                          take the automatic zooms off again (the person's own stay)
 *   GET    :id/clicks                   { count } of the take's clicks.jsonl
 *   PUT    :id/clicks {clicks:[{t,x,y,w,h,button?,source?}]}   replace the take's clicks.jsonl (the studio's upload seam)
 * MCP: formrec_auto_zoom.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { BadId } from '../../store/library.js'
import { NotFound } from '../edit/service.js'
import { AnnotateError } from '../annotate/track.js'
import { ClicksBodySchema, ClicksError, readClicks, writeClicks } from './clicks.js'
import { ApplySchema, OptionsSchema, apply, clear, suggest, type Options } from './service.js'

export const FEATURE_ID = 'autozoom'
const BODY_LIMIT = 2 * 1024 * 1024

function status(error: unknown): number {
  if (error instanceof NotFound || error instanceof BadId) return 404
  if (error instanceof ClicksError || error instanceof AnnotateError) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  if ((error as Error).message === 'request body too large') return 413
  return 500
}

const message = (error: unknown): string =>
  error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message

function optionsOf(url: URL): Options {
  const raw: Record<string, number> = {}
  for (const key of ['fill', 'minScale', 'maxScale', 'easeMs', 'minHoldMs', 'mergeGapMs', 'pointScale']) {
    if (url.searchParams.has(key)) raw[key] = Number(url.searchParams.get(key))
  }
  return OptionsSchema.parse(raw)
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== FEATURE_ID) return false
    const [, , id, sub] = parts
    const method = req.method ?? 'GET'
    if (!id) return false
    try {
      ctx.library.folder(id)
      if (!sub && method === 'GET') { sendJson(res, 200, await suggest(ctx.library, id, optionsOf(url))); return true }
      if (!sub && method === 'POST') {
        // No body at all means "every suggestion"; a body that is damaged or too large applies nothing.
        const sent = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0
        const body = ApplySchema.parse(sent ? await readJsonBody(req, 64 * 1024) : {})
        const result = await apply(ctx.library, id, body)
        sendJson(res, 200, { ...result, ...(await suggest(ctx.library, id, body.options)) })
        return true
      }
      if (!sub && method === 'DELETE') { sendJson(res, 200, await clear(ctx.library, id)); return true }
      if (sub === 'clicks' && method === 'GET') {
        if (!(await ctx.library.exists(id))) throw new NotFound(`no recording ${id}`)
        const clicks = await readClicks(ctx.library, id)
        sendJson(res, 200, { count: clicks?.length ?? 0, source: clicks?.[0]?.source ?? null })
        return true
      }
      if (sub === 'clicks' && method === 'PUT') {
        const body = ClicksBodySchema.parse(await readJsonBody(req, BODY_LIMIT))
        sendJson(res, 200, await writeClicks(ctx.library, id, body.clicks))
        return true
      }
      return false
    } catch (error) {
      sendJson(res, status(error), { error: message(error) })
      return true
    }
  }
}

async function reply(work: () => Promise<unknown>) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await work(), null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text' as const, text: message(error) }], isError: true }
  }
}

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_auto_zoom', {
    title: 'Zoom to the action automatically',
    description: 'Find where the action is and zoom there. For a walkthrough the places are its clicks and typing (each step\'s target box); for a person\'s recording they are the clicks FormREC recorded. Nearby moments in time and place become one zoom; the scale makes the target fill about half the frame (never above 2.5x, never leaving the picture), eases in and out and holds at least a second. With dryRun the suggestions are only listed. Otherwise they are added as zoom items on the recording\'s annotate track, which the player and exports draw; the recorded files are never changed, and formrec_annotate_remove takes an item off.',
    inputSchema: {
      id: z.string().describe('recording id from formrec_list'),
      dryRun: z.boolean().optional().describe('list the suggestions without applying them'),
      fill: z.number().min(0.15).max(0.9).optional().describe('the share of the frame the target should fill, default 0.5'),
      maxScale: z.number().min(1.1).max(2.5).optional().describe('the deepest zoom, at most 2.5'),
      minHoldMs: z.number().min(1000).max(30_000).optional().describe('the least time a zoom holds, default 1200'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => {
    const options: Options = { fill: input.fill, maxScale: input.maxScale, minHoldMs: input.minHoldMs }
    if (input.dryRun) return { dryRun: true, ...(await suggest(deps.library, input.id, options)) }
    const done = await apply(deps.library, input.id, { options })
    const after = await suggest(deps.library, input.id, options)
    return { ...done, suggestions: after.suggestions, covered: after.covered, player: await deps.playerBase().then((b) => (b ? `${b}#/f/${input.id}` : undefined)) }
  }))
}

export const feature: Feature = { id: FEATURE_ID, routes, mcp }

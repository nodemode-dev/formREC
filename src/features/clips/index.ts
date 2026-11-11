/**
 * The clips feature: short clips of a recording. Highlights are picked from the transcript, the chapters and the
 * viewers' heatmap (the AI provider of Settings, AI when one is set up, else a stated heuristic), each is cut at
 * sentence ends to 15 to 60 seconds and made as a 9:16, 1:1 or 16:9 video through edit's exporter with captions burnt
 * in (word timings when the transcript has them): screen above camera for 9:16 when the take has both, a centred crop
 * of the screen otherwise. Each clip is a recording of its own (recording.json `clipOf`) and shares like any recording;
 * the source is never changed. Routes (behind the run's token):
 *   GET    /api/clips/:id                 { clips: [{ id, title, startMs, endMs, durationMs, shape, createdAt, player }], running }
 *   GET    /api/clips/:id/highlights      the picks without making anything: { highlights, method, explain, notes } (query count, minMs, maxMs, picker)
 *   POST   /api/clips/:id                 { count, shapes, quality, captions, picks, picker, minMs, maxMs } -> 201 { clips, picked, notes }
 *   DELETE /api/clips/:id/:clipId         delete one clip (also DELETE /api/clips/:id?clip=<clipId>)
 * MCP: formrec_make_clips, formrec_list_clips.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import { BadId } from '../../store/library.js'
import { READ_ONLY, WRITES, reply } from '../../mcp/reply.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { ClipsError, deleteClip, listClips, makeClips, pickHighlights, progressOf, type ClipsDeps } from './make.js'
import { FEATURE_ID, HighlightSchema, RECORDING_ID, ShapeSchema, type Shape } from './schema.js'

function status(error: unknown): number {
  if (error instanceof ClipsError) return error.status
  if (error instanceof BadId) return 404
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400
  return (error as { status?: number }).status ?? 500
}

function message(error: unknown): string {
  if (error instanceof z.ZodError) return error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
  return (error as Error).message
}

function depsOf(ctx: FeatureContext): ClipsDeps {
  return {
    library: ctx.library, dataDir: ctx.dataDir, now: ctx.now, host: ctx,
    playerBase: async () => { const port = ctx.port(); return port ? `http://127.0.0.1:${port}/` : undefined },
  }
}

const num = (url: URL, key: string): number | undefined => (url.searchParams.has(key) ? Number(url.searchParams.get(key)) : undefined)

function routes(ctx: FeatureContext) {
  const deps = depsOf(ctx)
  return async (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> => {
    if (parts[1] !== FEATURE_ID) return false
    const method = req.method ?? 'GET'
    const [, , id, sub] = parts
    if (!id || parts.length > 4) return false
    try {
      if (!RECORDING_ID.test(id)) throw new BadId(`not a recording id: ${id}`)
      if (!sub && method === 'GET') { sendJson(res, 200, { sourceId: id, clips: await listClips(deps, id), running: progressOf(id) }); return true }
      if (sub === 'highlights' && method === 'GET') {
        const picker = url.searchParams.get('picker') === 'heuristic' ? 'heuristic' : 'auto'
        sendJson(res, 200, await pickHighlights(deps, id, { count: num(url, 'count'), minMs: num(url, 'minMs'), maxMs: num(url, 'maxMs'), picker }))
        return true
      }
      if (!sub && method === 'POST') { sendJson(res, 201, await makeClips(deps, id, (await readJsonBody(req, 64 * 1024).catch(() => ({}))) as object)); return true }
      if (method === 'DELETE') {
        const clip = sub ?? url.searchParams.get('clip') ?? ''
        await deleteClip(deps, id, clip)
        sendJson(res, 200, { deleted: clip })
        return true
      }
      return false
    } catch (error) {
      sendJson(res, status(error), { error: message(error) })
      return true
    }
  }
}

const idInput = { id: z.string().regex(RECORDING_ID).describe('recording id from formrec_list') }

function mcp(server: McpServer, deps: FeatureMcpDeps): void {
  const clipsDeps = (): ClipsDeps => ({ library: deps.library, dataDir: deps.dataDir, playerBase: deps.playerBase, host: deps })
  server.registerTool('formrec_make_clips', {
    title: 'Make short clips of a recording',
    description: 'Pick the best 15 to 60 second highlights of a recording (from its transcript, chapters and viewers: the AI provider of Settings, AI when one is set up, else a stated heuristic) and make each as a 9:16, 1:1 or 16:9 video with burnt-in captions. Each clip is a recording of its own in the library (open it, share it, edit it) that says which recording and span it came from; the source is never changed. Needs a transcript or chapters, and FFmpeg. Give picks (startMs, endMs, title) to make your own spans: they are moved to sentence ends. Waits until done; a minute of clip takes a few seconds to a minute to render.',
    inputSchema: {
      ...idInput,
      count: z.number().int().min(1).max(8).optional().describe('how many highlights to pick (default 3)'),
      shapes: z.array(ShapeSchema).min(1).max(3).optional().describe('9:16 (default), 1:1, 16:9; one clip per highlight and shape'),
      quality: z.enum(['sd', 'hd']).optional().describe('sd: short side 720 (default), hd: 1080'),
      captions: z.boolean().optional().describe('burn captions in (default true)'),
      picks: z.array(HighlightSchema).min(1).max(8).optional().describe('spans of the recording to use instead of picking'),
      picker: z.enum(['auto', 'heuristic']).optional().describe('heuristic never calls an AI provider'),
    },
    // The picker sends the transcript to the Anthropic API when that is the provider in Settings, AI: open world.
    annotations: { ...WRITES, openWorldHint: true },
  }, (input) => reply(async () => {
    const { id, ...rest } = input
    const made = await makeClips(clipsDeps(), id, rest as { shapes?: Shape[] })
    return { method: made.picked.method, explain: made.picked.explain, notes: made.notes, highlights: made.picked.highlights, clips: made.clips }
  }))
  server.registerTool('formrec_list_clips', {
    title: 'List the clips of a recording',
    description: 'The clips made from a recording: id, title, the span of the source (ms), shape (9:16, 1:1, 16:9), length and player link. With highlights true, also the highlights that would be picked now, without making anything.',
    inputSchema: { ...idInput, highlights: z.boolean().optional().describe('also show the picks (heuristic or AI) without making clips') },
    annotations: { ...READ_ONLY, openWorldHint: true },
  }, (input) => reply(async () => ({
    clips: await listClips(clipsDeps(), input.id),
    ...(input.highlights ? { picked: await pickHighlights(clipsDeps(), input.id) } : {}),
  })))
}

export const feature: Feature = {
  id: FEATURE_ID,
  routes,
  mcp,
}

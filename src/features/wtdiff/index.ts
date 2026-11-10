/**
 * The wtdiff feature: walkthroughs that keep themselves current. The work is in src/wtdiff/ (the fingerprints, the
 * check, the re-record, the schedule); this feature adds the ways to reach it.
 *
 * Routes, behind the run's token:
 *   GET  /api/wtdiff/recordings/:id            { baseline, check, schedule, versions, steps }: what the Freshness panel draws
 *   POST /api/wtdiff/recordings/:id/check      replay the walkthrough and compare; answers the report (can take minutes)
 *   POST /api/wtdiff/recordings/:id/rerecord   { steps?: "changed" | "all" | [step ids] }; a new version of the recording
 *   PUT  /api/wtdiff/recordings/:id/schedule   { mode: "off" | "daily" | "head" }
 *   GET  /api/wtdiff/stale                     { stale: { <id>: "stale" | "broken" } }: which recordings are out of date
 * MCP tools: formrec_walkthrough_check, formrec_walkthrough_rerecord.
 * Per recording files: wtdiff-b-<step>.png (as recorded) and wtdiff-c-<step>.png (as the check found it).
 * A timer runs the scheduled checks while the app runs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { allowedRoots } from '../../anchors/codebase.js'
import { reply, OPEN_WORLD, READ_ONLY, UPDATES } from '../../mcp/reply.js'
import { readJsonBody } from '../../server/files.js'
import { BadId } from '../../store/library.js'
import { NoBaseline } from '../../wtdiff/check.js'
import { NothingToRerecord } from '../../wtdiff/rerecord.js'
import { setSchedule, startSchedule } from '../../wtdiff/schedule.js'
import { freshnessMap } from '../../wtdiff/store.js'
import { checkTool, rerecordTool, summaryOf } from '../../wtdiff/tools.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'

const REC = /^[a-z0-9][a-z0-9-]{0,80}$/
const STEP = /^[a-z0-9][a-z0-9-]{0,63}$/

const RerecordBody = z.object({ steps: z.union([z.literal('changed'), z.literal('all'), z.array(z.string().regex(STEP)).min(1).max(200)]).optional() })
const ScheduleBody = z.object({ mode: z.enum(['off', 'daily', 'head']) })

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

function roots(ctx: Pick<FeatureContext, 'codebase'>): string[] {
  return ctx.codebase ? [ctx.codebase.root] : allowedRoots([])
}

function routes(ctx: FeatureContext) {
  const playerBase = async (): Promise<string | undefined> => {
    const port = ctx.port()
    return port ? `http://127.0.0.1:${port}/` : undefined
  }
  const deps = { library: ctx.library, allowedRoots: roots(ctx), playerBase }
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'wtdiff') return false
    const method = req.method ?? 'GET'
    const [, , kind, id, action] = parts
    try {
      if (kind === 'stale' && parts.length === 3 && method === 'GET') {
        send(res, 200, { stale: await freshnessMap(ctx.library) })
        return true
      }
      if (kind !== 'recordings' || !id) return false
      if (!REC.test(id)) throw new BadId(`not a recording id: ${id}`)
      if (!(await ctx.library.get(id).catch(() => undefined))) {
        send(res, 404, { error: 'no such recording' })
        return true
      }
      if (!action && method === 'GET') {
        send(res, 200, await summaryOf(ctx.library, id))
        return true
      }
      if (action === 'check' && method === 'POST') {
        const { text: _text, ...report } = await checkTool(deps, { recording: id })
        send(res, 200, report)
        return true
      }
      if (action === 'rerecord' && method === 'POST') {
        const body = RerecordBody.parse(await readJsonBody(req).catch(() => ({})))
        const done = await rerecordTool(deps, { recording: id, steps: body.steps })
        send(res, 200, { id, version: done.version, steps: done.steps, kept: done.kept, summary: await summaryOf(ctx.library, id) })
        return true
      }
      if (action === 'schedule' && method === 'PUT') {
        const body = ScheduleBody.parse(await readJsonBody(req).catch(() => ({})))
        send(res, 200, { schedule: await setSchedule(ctx.library, id, body.mode) })
        return true
      }
      return false
    } catch (error) {
      const message = (error as Error).message
      const status = error instanceof BadId || error instanceof z.ZodError ? 400 : error instanceof NoBaseline || error instanceof NothingToRerecord ? 409 : 500
      send(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') : message })
      return true
    }
  }
}

const WalkInput = {
  walkthrough: z.record(z.string(), z.unknown()).optional().describe('the walkthrough object'),
  file: z.string().optional().describe('or the path of a walkthrough JSON file'),
}

export function wtdiffTools(server: McpServer, deps: FeatureMcpDeps): void {
  const base = { library: deps.library, playerBase: deps.playerBase }
  server.registerTool('formrec_walkthrough_check', {
    title: 'Check a walkthrough is still current',
    description: 'Replay a walkthrough headless without recording video and compare each step with what its last recording stored (the target\'s role, name, text and structure, and a picture hash): each step is same, changed (text, layout, appearance or page) or broken (target missing, action failed). It ignores anti-aliasing and clocks. Pass the walkthrough, or the id of a recording to use the walkthrough saved with it. The verdict is kept with the recording, which the library then marks out of date. Use formrec_walkthrough_rerecord to fix changed and broken steps.',
    inputSchema: {
      ...WalkInput,
      recording: z.string().regex(REC).optional().describe('the recording whose baseline to compare with (default: the newest one made from this walkthrough)'),
      baseUrl: z.string().optional().describe('check another address than the walkthrough\'s, for example a staging site'),
    },
    annotations: OPEN_WORLD,
  }, (input, extra) => reply(() => checkTool(base, input, { signal: extra.signal })))
  server.registerTool('formrec_walkthrough_rerecord', {
    title: 'Record a walkthrough\'s changed steps again',
    description: 'Make a new version of an agent\'s recording and keep the old one: by default only the steps the last check found changed or broken are recorded again and spliced between the unchanged parts of the video, with chapters and code anchors updated; steps "all" records the whole walkthrough again; or name step ids. The recording keeps its id and share link; a share page then shows "Updated on" the date.',
    inputSchema: {
      recording: z.string().regex(REC).describe('the recording to update (from formrec_list)'),
      steps: z.union([z.literal('changed'), z.literal('all'), z.array(z.string().regex(STEP)).min(1).max(200)]).optional().describe('"changed" (default), "all", or step ids'),
      ...WalkInput,
    },
    annotations: OPEN_WORLD,
  }, (input, extra) => reply(async () => {
    const done = await rerecordTool(base, input, { signal: extra.signal })
    return { id: done.recording.id, version: done.version, rerecorded: done.steps, kept: done.kept, durationMs: done.recording.durationMs, chapters: done.recording.chapters.length, failedSteps: done.recording.chapters.filter((c) => c.error).map((c) => c.stepId), ...(done.player ? { player: done.player } : {}) }
  }))
  server.registerTool('formrec_walkthrough_schedule', {
    title: 'Schedule a walkthrough\'s freshness check',
    description: 'Choose when a recording is checked by itself: "off" (only on demand), "daily", or "head" (when the git HEAD of its codebase changes; for walkthroughs with code anchors). A recording whose last check found it out of date shows a badge in the library.',
    inputSchema: { recording: z.string().regex(REC), mode: z.enum(['off', 'daily', 'head']) },
    annotations: UPDATES,
  }, (input) => reply(async () => ({ id: input.recording, schedule: await setSchedule(deps.library, input.recording, input.mode) })))
  server.registerTool('formrec_walkthrough_freshness', {
    title: 'Which recordings are out of date',
    description: 'The recordings whose last freshness check found changed or broken steps, with the verdict.',
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => reply(async () => ({ stale: await freshnessMap(deps.library) })))
}

let stop: (() => void) | undefined

export const feature: Feature = {
  id: 'wtdiff',
  files: /^wtdiff-[bc]-[a-z0-9-]+\.png$/,
  routes,
  async start(ctx) {
    stop?.()
    stop = startSchedule(ctx.library, { roots: roots(ctx) })
  },
  async stop() {
    stop?.()
    stop = undefined
  },
  mcp: wtdiffTools,
}

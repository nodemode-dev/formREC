/**
 * The variants feature: record one walkthrough many times with different values ({{name}} variables), each a recording
 * of its own linked to its source. The work is in src/variants/ (substitution, value sets, the run); this feature adds
 * the ways to reach it.
 *
 * Routes, behind the run's token:
 *   GET  /api/variants/recordings/:id          { variables, variants, job }: what the Variants panel draws
 *   POST /api/variants/recordings/:id/run      { values: [sets] | "JSON or CSV text" }; starts a run (202 with the job)
 *   GET  /api/variants/jobs/:job               the job: state, how many are done, the step being recorded, results
 *   POST /api/variants/jobs/:job/cancel        stops the recording in progress and skips the rest
 * One run at a time (they are recorded one after another and the recorder is heavy); a second is answered 409.
 * MCP tool: formrec_variants (progress per step, stops when the request is cancelled).
 * Private variables are never in a job's results, a variant's variantOf or the panel.
 */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { allowedRoots } from '../../anchors/codebase.js'
import { OPEN_WORLD, reply } from '../../mcp/reply.js'
import { readJsonBody } from '../../server/files.js'
import { BadId } from '../../store/library.js'
import { checkSets, declared, recordVariants, templateOf, variantsOf, type VariantProgress, type VariantResult } from '../../variants/run.js'
import { VariantError } from '../../variants/substitute.js'
import { variantsTool } from '../../variants/tools.js'
import { valuesFrom } from '../../variants/values.js'
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'

const REC = /^[a-z0-9][a-z0-9-]{0,80}$/
const JOB = /^[a-f0-9]{16}$/

const RunBody = z.object({ values: z.union([z.string().max(1024 * 1024), z.array(z.record(z.string(), z.unknown())).max(50)]) })

interface Job {
  id: string
  source: string
  state: 'running' | 'done' | 'cancelled' | 'failed'
  total: number
  results: VariantResult[]
  current: { index: number; step: number; steps: number; title: string } | null
  error?: string
  abort: AbortController
}

const jobs = new Map<string, Job>()
let stopping = false
/** A run request is being read and checked; a second one meanwhile is refused (the check and the start are not one tick). */
let starting = false

function view(job: Job) {
  const { abort: _abort, ...rest } = job
  return { ...rest, done: job.results.length }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

function roots(ctx: Pick<FeatureContext, 'codebase'>): string[] {
  return ctx.codebase ? [ctx.codebase.root] : allowedRoots([])
}

function track(job: Job, p: VariantProgress): void {
  if (p.state === 'checked') job.total = p.total
  else if (p.state === 'start') job.current = { index: p.index, step: 0, steps: 0, title: p.title }
  else if (p.state === 'step') job.current = { index: p.index, step: p.step + 1, steps: p.steps, title: p.title }
  else {
    job.results = [...job.results, p.result]
    job.current = null
  }
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'variants') return false
    const method = req.method ?? 'GET'
    const [, , kind, id, action] = parts
    try {
      if (kind === 'jobs' && id) {
        const job = JOB.test(id) ? jobs.get(id) : undefined
        if (!job) {
          send(res, 404, { error: 'no such run' })
          return true
        }
        if (!action && method === 'GET') {
          send(res, 200, view(job))
          return true
        }
        if (action === 'cancel' && method === 'POST') {
          job.abort.abort()
          send(res, 200, view(job))
          return true
        }
        return false
      }
      if (kind !== 'recordings' || !id) return false
      if (!REC.test(id)) throw new BadId(`not a recording id: ${id}`)
      if (!(await ctx.library.get(id).catch(() => undefined))) {
        send(res, 404, { error: 'no such recording' })
        return true
      }
      if (!action && method === 'GET') {
        const template = await templateOf(ctx.library, id).catch(() => undefined)
        const running = [...jobs.values()].find((j) => j.source === id && j.state === 'running') ?? [...jobs.values()].filter((j) => j.source === id).at(-1)
        send(res, 200, {
          variables: template ? declared(template) : [],
          variants: await variantsOf(ctx.library, id),
          job: running ? view(running) : null,
        })
        return true
      }
      if (action === 'run' && method === 'POST') {
        if (starting || [...jobs.values()].some((j) => j.state === 'running')) {
          send(res, 409, { error: 'variants are already being recorded; wait or cancel that run' })
          return true
        }
        starting = true
        let job: Job
        try {
          const body = RunBody.parse(await readJsonBody(req).catch(() => ({})))
          const template = await templateOf(ctx.library, id)
          const sets = valuesFrom(body.values)
          checkSets(template, sets)
          job = { id: randomBytes(8).toString('hex'), source: id, state: 'running', total: sets.length, results: [], current: null, abort: new AbortController() }
          jobs.set(job.id, job)
          void startRun(ctx, job, template, sets)
        } finally {
          starting = false
        }
        send(res, 202, view(job))
        return true
      }
      return false
    } catch (error) {
      const status = error instanceof BadId || error instanceof z.ZodError || error instanceof VariantError ? 400 : 500
      send(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') : (error as Error).message })
      return true
    }
  }
}

function startRun(ctx: FeatureContext, job: Job, template: Awaited<ReturnType<typeof templateOf>>, sets: ReturnType<typeof valuesFrom>): void {
  for (const [old, j] of jobs) if (jobs.size > 20 && j.state !== 'running') jobs.delete(old)
  void recordVariants(template, sets, { library: ctx.library, sourceId: job.source, allowedRoots: roots(ctx), signal: job.abort.signal, onProgress: (p) => track(job, p) }).then(
    (done) => {
      job.state = done.cancelled ? 'cancelled' : 'done'
      job.current = null
    },
    (error: Error) => {
      job.state = 'failed'
      job.error = error.message
      job.current = null
    },
  )
}

export function variantsMcp(server: McpServer, deps: FeatureMcpDeps & { allowedRoots?: readonly string[] }): void {
  server.registerTool(
    'formrec_variants',
    {
      title: 'Record variants of a walkthrough',
      description:
        'Record one walkthrough many times with different values: the walkthrough declares "variables": [{"name": "customer", "default": "Ada"}] and uses {{customer}} in titles, words, typed values, goto addresses and target text; pass the value sets (an array of {name: value}, or JSON or CSV text, or a valuesFile) and each becomes a recording of its own, linked to its source and recorded one after another (at most 50 a call). Give the walkthrough as an object or file, or the id of a recording made from it. Every set is checked before the first recording starts. Values are plain text: a variable cannot stand in a secret field, a value cannot hold a line break in a title or address, and a relative address cannot leave the walkthrough\'s site. Sends a progress notification per step, stops when cancelled. Check each result\'s failedSteps and error before reporting.',
      inputSchema: {
        walkthrough: z.record(z.string(), z.unknown()).optional().describe('the walkthrough object, with "variables"'),
        file: z.string().optional().describe('or the path of a walkthrough JSON file'),
        recording: z.string().regex(REC).optional().describe('or the id of a recording made from the walkthrough (the variants link to it)'),
        values: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]).optional().describe('the value sets: [{"customer": "Grace"}, ...] or JSON or CSV text (first row = variable names)'),
        valuesFile: z.string().optional().describe('or a JSON or CSV file inside the allowed folders'),
        headed: z.boolean().optional(),
      },
      annotations: OPEN_WORLD,
    },
    (input, extra) => {
      const token = extra._meta?.progressToken
      const send = (progress: number, total: number, message: string): void => {
        if (token === undefined) return
        void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress, total, message } }).catch(() => undefined)
      }
      let finished = 0
      const onProgress = (p: VariantProgress): void => {
        if (p.state === 'step') send(finished * 1000 + p.step, p.total * 1000, `variant ${p.index + 1} of ${p.total}, step ${p.step + 1} of ${p.steps}: ${p.title}`)
        if (p.state === 'done' || p.state === 'failed') finished += 1
      }
      return reply(() => variantsTool({ library: deps.library, playerBase: deps.playerBase, allowedRoots: deps.allowedRoots }, input, { onProgress, signal: extra.signal }))
    },
  )
}

export const feature: Feature = {
  id: 'variants',
  routes,
  async start() {
    stopping = false
  },
  async stop() {
    stopping = true
    for (const job of jobs.values()) job.abort.abort()
    const until = Date.now() + 15_000
    while (stopping && [...jobs.values()].some((j) => j.state === 'running') && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
    jobs.clear()
  },
  mcp(server, deps) {
    variantsMcp(server, deps)
  },
}

/**
 * Long operations as jobs: formrec_job_start runs any other FormREC tool in the background and answers at once with a
 * job id; formrec_job_status polls it (state, the tool's progress notifications, and its result once done);
 * formrec_job_cancel stops it (the tool's cancellation signal, as an MCP cancel would). Recording a walkthrough,
 * exporting, transcribing, making clips, rendering a voice-over or checking freshness can take minutes; a client with
 * a short request timeout uses these instead of waiting on the tool itself.
 *
 * The started tool runs exactly as it would if called directly (same arguments, checked with its own schema, same
 * answer shape and player links); the consent gate asks once, for formrec_job_start, naming the tool in its summary.
 * Jobs live in this process's memory: an hour after they end they are dropped, and at most MAX_JOBS are kept.
 */
import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { failure, READ_ONLY, reply, type ToolReply } from './reply.js'

export const JOB_TOOLS = ['formrec_job_start', 'formrec_job_status', 'formrec_job_cancel'] as const
const MAX_JOBS = 100
const KEEP_MS = 60 * 60 * 1000

/** What a job needs from the tool it runs: its own argument check and its handler (with the server's link fixing). */
export interface JobTarget {
  check(args: unknown): { ok: true; value: unknown } | { ok: false; error: string }
  run(args: unknown, extra: Record<string, unknown>): Promise<ToolReply>
}

interface Job {
  id: string
  tool: string
  state: 'running' | 'done' | 'failed' | 'cancelled'
  startedAt: string
  endedAt?: string
  progress?: { progress: number; total?: number; message?: string }
  reply?: ToolReply
  abort: AbortController
  ended?: number
}

// One table per process, so a job started on one MCP session can be polled from another.
const jobs = new Map<string, Job>()

function prune(): void {
  const now = Date.now()
  for (const [id, j] of jobs) if (j.ended !== undefined && now - j.ended > KEEP_MS) jobs.delete(id)
  if (jobs.size < MAX_JOBS) return
  for (const [id, j] of [...jobs].filter(([, j]) => j.ended !== undefined).sort((a, b) => a[1].ended! - b[1].ended!)) {
    if (jobs.size < MAX_JOBS) break
    jobs.delete(id)
  }
}

/** The compact view of a job: the result as the tool gave it (structured when it has one, else its text). */
function view(j: Job, withResult: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { jobId: j.id, tool: j.tool, state: j.state, startedAt: j.startedAt }
  if (j.endedAt) out['endedAt'] = j.endedAt
  if (j.progress) out['progress'] = j.progress
  if (withResult && j.reply) {
    if (j.reply.isError) out['error'] = j.reply.content.map((c) => c.text).join('\n')
    else out['result'] = j.reply.structuredContent ?? j.reply.content.map((c) => c.text).join('\n')
  }
  return out
}

export function registerJobTools(server: McpServer, find: (tool: string) => JobTarget | string): void {
  server.registerTool(
    'formrec_job_start',
    {
      title: 'Start a tool as a background job',
      description:
        'Run any other FormREC tool (for example formrec_record, formrec_export, formrec_edit_export, formrec_transcribe, formrec_make_clips, formrec_voiceover, formrec_walkthrough_rerecord) in the background and answer at once with a jobId. Poll formrec_job_status every few seconds until state is done, failed or cancelled; the result is then exactly what the tool would have answered. Use it for anything that can take more than a few seconds.',
      inputSchema: {
        tool: z.string().min(1).max(80).describe('the tool to run, for example formrec_record'),
        args: z.record(z.string(), z.unknown()).optional().describe('that tool\'s arguments'),
      },
      // It runs any other tool, destructive and open world ones included; consent is asked for that tool (server.ts).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input, extra) => {
      if (input.tool.startsWith('formrec_job_')) return failure(new Error('a job cannot start another job tool'))
      const target = find(input.tool)
      if (typeof target === 'string') return failure(new Error(target))
      const checked = target.check(input.args ?? {})
      if (!checked.ok) return failure(new Error(`${input.tool}: ${checked.error}`))
      prune()
      if ([...jobs.values()].filter((j) => j.state === 'running').length >= 16) return failure(new Error('16 jobs are running already; wait for one to end'))
      const job: Job = { id: `job-${randomUUID().slice(0, 12)}`, tool: input.tool, state: 'running', startedAt: new Date().toISOString(), abort: new AbortController() }
      jobs.set(job.id, job)
      const inner: Record<string, unknown> = {
        signal: job.abort.signal,
        requestId: job.id,
        authInfo: (extra as { authInfo?: unknown }).authInfo,
        _meta: { progressToken: job.id },
        sendNotification: async (n: { method?: string; params?: { progress?: number; total?: number; message?: string } }) => {
          if (n.method === 'notifications/progress' && n.params) job.progress = { progress: n.params.progress ?? 0, total: n.params.total, message: n.params.message }
        },
        sendRequest: async () => { throw new Error('a background job cannot ask the client') },
      }
      void target.run(checked.value, inner).then(
        (r) => { job.reply = r; job.state = job.abort.signal.aborted ? 'cancelled' : r.isError ? 'failed' : 'done' },
        (e: unknown) => { job.reply = failure(e); job.state = job.abort.signal.aborted ? 'cancelled' : 'failed' },
      ).finally(() => { job.ended = Date.now(); job.endedAt = new Date(job.ended).toISOString() })
      return reply(() => ({ jobId: job.id, tool: job.tool, state: job.state, poll: 'formrec_job_status' }))
    },
  )
  server.registerTool(
    'formrec_job_status',
    {
      title: 'Poll a background job',
      description: 'A job\'s state (running, done, failed, cancelled), its latest progress, and once it ended the tool\'s result or error. Without jobId: every job of this server, newest first, without results.',
      inputSchema: { jobId: z.string().max(60).optional().describe('the id formrec_job_start answered') },
      annotations: READ_ONLY,
    },
    (input) => reply(() => {
      if (!input.jobId) return { jobs: [...jobs.values()].reverse().map((j) => view(j, false)) }
      const j = jobs.get(input.jobId)
      if (!j) throw new Error(`no job ${input.jobId} (jobs are kept for an hour after they end)`)
      return view(j, true)
    }),
  )
  server.registerTool(
    'formrec_job_cancel',
    {
      title: 'Cancel a background job',
      description: 'Stop a running job, as cancelling the tool call would (formrec_record saves nothing when cancelled). A job that already ended is left as it is.',
      inputSchema: { jobId: z.string().max(60).describe('the job to stop') },
      // Cancelling work cannot be undone: the job's result is lost.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) => reply(() => {
      const j = jobs.get(input.jobId)
      if (!j) throw new Error(`no job ${input.jobId}`)
      if (j.state === 'running') j.abort.abort()
      return view(j, false)
    }),
  )
}

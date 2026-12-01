/**
 * formrec_analytics_export: an agent reads the analytics schema, sees the destinations and their last runs, runs one
 * (or all that are on) now, or writes a one-time export of every table into a new folder. The engine reads files, so it
 * works with or without the app running; secrets are never returned. Sending to a warehouse needs a destination the
 * person set up in Settings, Analytics export (their credentials stay on this computer).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { reply, UPDATES } from '../../mcp/reply.js'
import { checkDirectory } from '../library/store.js'
import type { FeatureMcpDeps } from '../types.js'
import { destinationView } from './routes.js'
import { exportAll, runDestination, type RunEnv } from './run.js'
import { schemaDoc } from './schema.js'
import { AnalyticsStore } from './store.js'

export const InputShape = {
  action: z.enum(['schema', 'status', 'run', 'export']).describe('schema: the tables and columns; status: the destinations and their last runs; run: send what is new to one destination (or every enabled one); export: write every table to a new folder'),
  destination: z.string().regex(/^an-[a-f0-9]{8}$/).optional().describe('the destination id from status (run); without it, every enabled destination runs'),
  full: z.boolean().optional().describe('run: send everything again instead of only what changed (safe: loads upsert)'),
  folder: z.string().max(1024).optional().describe('export: an existing folder; a formrec-analytics-<time> folder is made inside it'),
  format: z.enum(['csv', 'ndjson']).optional().describe('export: csv (default) or ndjson'),
  tables: z.array(z.string()).max(20).optional().describe('export: only these tables (default all)'),
}

export async function analyticsTool(env: RunEnv, store: AnalyticsStore, input: { action: 'schema' | 'status' | 'run' | 'export'; destination?: string; full?: boolean; folder?: string; format?: 'csv' | 'ndjson'; tables?: string[] }): Promise<Record<string, unknown>> {
  if (input.action === 'schema') return { ...schemaDoc(), note: 'Facts carry updated_at and are exported incrementally; load them with an upsert on the key. Dimensions are whole snapshots.' }
  if (input.action === 'status') return { destinations: await Promise.all((await store.destinations()).map((d) => destinationView(store, d, env.dataDir))) }
  if (input.action === 'export') {
    if (!input.folder) throw new Error('export needs a folder (an existing folder on this computer)')
    return { ...(await exportAll(env, await checkDirectory(input.folder), input.format ?? 'csv', input.tables)) }
  }
  const all = await store.destinations()
  const picked = input.destination ? all.filter((d) => d.id === input.destination) : all.filter((d) => d.enabled)
  if (picked.length === 0) throw new Error(input.destination ? `no destination ${input.destination}` : 'no destination is set up; the person adds one in Settings, Analytics export')
  const results = []
  for (const d of picked) results.push(await runDestination(env, store, d.id, { full: input.full }))
  return { results }
}

export function registerAnalyticsTool(server: McpServer, deps: FeatureMcpDeps, env: (deps: FeatureMcpDeps) => RunEnv): void {
  server.registerTool('formrec_analytics_export', {
    title: 'Export viewing analytics',
    description: 'FormREC\'s engagement data (views with viewer, percent, watch time, speed and quality, CTA clicks, comments, reactions, downloads; recordings, people, spaces, tags and shares) as one documented schema. schema lists the tables; status shows the destinations the person set up (a folder for CSV or NDJSON files, their own PostgreSQL, BigQuery or Snowflake, or the webhook stream) with the last run and any error; run sends only what changed since the last run (full: send everything); export writes every table to a new folder. Data goes only where the person pointed it.',
    inputSchema: InputShape,
    annotations: { ...UPDATES, openWorldHint: true },
  }, (input) => reply(() => analyticsTool(env(deps), new AnalyticsStore(deps.dataDir), input)))
}

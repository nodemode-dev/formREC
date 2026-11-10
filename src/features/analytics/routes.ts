/**
 * The analytics owner API on the loopback server (behind the run's token):
 *   GET    /api/analytics                              { schema: { version, tables: [{ name, kind, rows? }] }, destinations: [...] }
 *   GET    /api/analytics/schema                       the documented schema: every table, its key and columns
 *   GET    /api/analytics/export?table=&format=&since= one table as a CSV or NDJSON download (since: an updated_at, facts only)
 *   POST   /api/analytics/destinations                 { label, schedule, hour?, target: { kind: folder|postgres|bigquery|snowflake|webhook, ... }, secret? }
 *   PATCH  /api/analytics/destinations/:id             { label?, enabled?, schedule?, hour? }
 *   PUT    /api/analytics/destinations/:id/secret      { password? | key? , passphrase? }   write-only
 *   DELETE /api/analytics/destinations/:id
 *   POST   /api/analytics/destinations/:id/run         { full? } runs now and answers with the result and the destination
 * A destination answers with its settings, `secrets` (which of password, key and passphrase are saved, never their
 * values), `last` (the last run: when, ok, rows per table, the error) and `running`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { checkDirectory, LibraryError } from '../library/store.js'
import type { FeatureRoutes } from '../types.js'
import { isRunning, runDestination, tableText, type RunEnv } from './run.js'
import { SCHEMA_VERSION, TABLES, schemaDoc } from './schema.js'
import { AnalyticsStore, SCHEDULES, SecretsSchema, TargetSchema, type Destination } from './store.js'

const Create = z.object({
  label: z.string().trim().min(1).max(80),
  schedule: z.enum(SCHEDULES).default('manual'),
  hour: z.number().int().min(0).max(23).default(3),
  enabled: z.boolean().default(true),
  target: TargetSchema,
  secret: SecretsSchema.optional(),
})
const Patch = z.object({ label: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().optional(), schedule: z.enum(SCHEDULES).optional(), hour: z.number().int().min(0).max(23).optional() }).strict()
const RunBody = z.object({ full: z.boolean().optional() })
const ID = /^an-[a-f0-9]{8}$/

export async function destinationView(store: AnalyticsStore, dest: Destination, dataDir: string) {
  const state = await store.state(dest.id)
  return { ...dest, secrets: await store.hasSecrets(dest.id), last: state.last ?? null, lastOk: state.lastOk ?? null, running: isRunning(dataDir, dest.id) }
}

export async function overview(store: AnalyticsStore, dataDir: string) {
  return {
    schema: { version: SCHEMA_VERSION, tables: TABLES.map((t) => ({ name: t.name, kind: t.kind, key: t.key })) },
    destinations: await Promise.all((await store.destinations()).map((d) => destinationView(store, d, dataDir))),
  }
}

/** A folder target must exist now; the path is stored absolute. */
export async function checkTarget(target: z.infer<typeof TargetSchema>): Promise<z.infer<typeof TargetSchema>> {
  return target.kind === 'folder' ? { ...target, path: await checkDirectory(target.path) } : target
}

export function analyticsRoutes(store: AnalyticsStore, env: () => RunEnv): FeatureRoutes {
  return async (req: IncomingMessage, res: ServerResponse, parts, url) => {
    if (parts[1] !== 'analytics') return false
    const method = req.method ?? 'GET'
    const what = parts[2]
    const id = parts[3]
    const sub = parts[4]
    const dataDir = env().dataDir
    try {
      if (what && what !== 'destinations' && (id || sub)) throw new LibraryError(404, 'no such route')
      if (!what && method === 'GET') return sendJson(res, 200, await overview(store, dataDir)), true
      if (what === 'schema' && method === 'GET') return sendJson(res, 200, schemaDoc()), true
      if (what === 'export' && method === 'GET') {
        const format = url.searchParams.get('format') === 'ndjson' ? 'ndjson' : 'csv'
        const table = url.searchParams.get('table') ?? ''
        const out = await tableText(env(), table, format, url.searchParams.get('since') ?? undefined)
        res.writeHead(200, {
          'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Disposition': `attachment; filename="${table}.${format}"`, 'X-FormRec-Rows': String(out.rows),
        }).end(out.text)
        return true
      }
      if (what === 'destinations' && !id && method === 'POST') {
        const body = Create.parse(await readJsonBody(req, 64 * 1024))
        const target = await checkTarget(body.target)
        const dest = await store.add({ label: body.label, enabled: body.enabled, schedule: body.schedule, hour: body.hour, target }, body.secret)
        return sendJson(res, 201, await destinationView(store, dest, dataDir)), true
      }
      if (what === 'destinations' && id) {
        if (!ID.test(id)) throw new LibraryError(400, `not a destination id: ${id}`)
        if (!sub && method === 'PATCH') return sendJson(res, 200, await destinationView(store, await store.update(id, Patch.parse(await readJsonBody(req, 4096))), dataDir)), true
        if (!sub && method === 'DELETE') {
          await store.remove(id)
          return sendJson(res, 200, { removed: id }), true
        }
        if (sub === 'secret' && method === 'PUT') {
          const dest = await store.destination(id)
          await store.setSecrets(id, SecretsSchema.parse(await readJsonBody(req, 64 * 1024)))
          return sendJson(res, 200, await destinationView(store, dest, dataDir)), true
        }
        if (sub === 'run' && method === 'POST') {
          const body = RunBody.parse(await readJsonBody(req, 1024).catch(() => ({})))
          await store.destination(id)
          const result = await runDestination(env(), store, id, { full: body.full })
          return sendJson(res, 200, { result, destination: await destinationView(store, await store.destination(id), dataDir) }), true
        }
      }
      throw new LibraryError(404, 'no such route')
    } catch (error) {
      const status = error instanceof LibraryError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : /^no (destination|table)/.test((error as Error).message) ? 404 : 500
      const message = error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message
      sendJson(res, status, { error: message })
      return true
    }
  }
}

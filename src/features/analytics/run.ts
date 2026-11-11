/**
 * Runs a destination: reads the tables (facts.ts), takes the fact rows past the destination's cursors and the
 * dimensions that changed since its last run, hands them to the destination's loader, and moves a table's cursor only
 * once the loader finished that table. A run never throws: its result (and the same record in state.json) says what was
 * sent or what went wrong, and Settings shows it. `full` ignores the cursors (a re-send of everything; loads are
 * idempotent, so it is safe). One run per destination at a time.
 *
 * Folder destinations write files: <table>-<time>.csv|ndjson for facts that changed, <table>.csv|ndjson for
 * dimensions, and schema.json (the documented schema). The webhook destination sends the fact rows as `analytics`
 * events through the integrations webhooks that listen to that event (their signing and retries apply).
 */
import { createHash } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite } from '../../store/library.js'
import { advance, since, START } from './cursor.js'
import { toCsv, toNdjson } from './encode.js'
import { collectFacts, type Source } from './facts.js'
import { chunks, type Fetcher, type Loader, type TablePayload } from './load.js'
import { bigqueryLoader } from './load-bigquery.js'
import { postgresLoader } from './load-pg.js'
import { snowflakeLoader } from './load-snowflake.js'
import type { PgConnection, PgOptions } from './pg.js'
import { SCHEMA_VERSION, TABLES, schemaDoc, type Row, type TableSpec } from './schema.js'
import { AnalyticsStore, type Destination, type Target } from './store.js'

export interface RunEnv extends Source {
  fetcher?: Fetcher
  sleep?: (ms: number) => Promise<void>
  pgConnect?: (o: PgOptions) => Promise<PgConnection>
  /** Sends one `analytics` webhook event; the deliveries it made (integrations/webhooks.ts dispatch). */
  dispatch?: (data: Record<string, unknown>) => Promise<{ ok: boolean; webhook: string; detail: string }[]>
}

export interface RunResult {
  destination: string
  ok: boolean
  at: string
  ms: number
  full: boolean
  rows: Record<string, number>
  files?: string[]
  error?: string
}

const running = new Set<string>()
export const WEBHOOK_BATCH = 500

const realFetch: Fetcher = async (url, init) => {
  const res = await fetch(url, { method: init.method ?? 'GET', headers: init.headers, ...(init.body !== undefined ? { body: init.body as BodyInit } : {}), signal: AbortSignal.timeout(120_000) })
  return { status: res.status, text: () => res.text() }
}

const hash = (rows: readonly Row[]): string => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
const stampOf = (d: Date): string => d.toISOString().replace(/[-:.]/g, '')

/** Files into a folder the person picked: written atomically, private, a new file per run for facts. */
export async function writeFiles(folder: string, format: 'csv' | 'ndjson', stamp: string, tables: TablePayload[]): Promise<string[]> {
  const info = await stat(folder).catch(() => undefined)
  if (!info?.isDirectory()) throw new Error(`the folder ${folder} does not exist`)
  const out: string[] = []
  const write = async (name: string, text: string): Promise<void> => {
    const file = path.join(folder, name)
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await atomicWrite(file, text)
    out.push(file)
  }
  for (const { spec, rows } of tables) {
    const body = format === 'csv' ? toCsv(spec, rows, 'sheet') : toNdjson(spec, rows)
    await write(`${spec.name}${spec.kind === 'fact' ? `-${stamp}` : ''}.${format}`, body)
  }
  await write('schema.json', `${JSON.stringify(schemaDoc(), null, 2)}\n`)
  return out
}

function folderLoader(target: Extract<Target, { kind: 'folder' }>, stamp: string, files: string[]): Loader {
  return async (tables, done) => {
    for (const t of tables) {
      files.push(...(await writeFiles(target.path, target.format, stamp, [t])))
      await done(t.spec.name, t.rows.length)
    }
  }
}

function webhookLoader(dispatch: NonNullable<RunEnv['dispatch']>): Loader {
  return async (tables, done) => {
    for (const { spec, rows } of tables) {
      for (const batch of chunks(rows, WEBHOOK_BATCH)) {
        const deliveries = await dispatch({ schema: SCHEMA_VERSION, table: spec.name, key: spec.key, mode: 'upsert', rows: batch.map((r) => Object.fromEntries(spec.columns.map((c) => [c.name, r[c.name] ?? null]))) })
        if (deliveries.length === 0) throw new Error('no webhook listens to the analytics event; add one in Settings, Integrations and tick analytics')
        const bad = deliveries.find((d) => !d.ok)
        if (bad) throw new Error(`webhook ${bad.webhook} did not take the rows: ${bad.detail}`)
      }
      await done(spec.name, rows.length)
    }
  }
}

async function loaderFor(env: RunEnv, store: AnalyticsStore, dest: Destination, stamp: string, files: string[]): Promise<Loader> {
  const t = dest.target
  const fetcher = env.fetcher ?? realFetch
  const secrets = await store.secrets(dest.id)
  switch (t.kind) {
    case 'folder': return folderLoader(t, stamp, files)
    case 'webhook': {
      if (!env.dispatch) throw new Error('webhooks are not available here')
      return webhookLoader(env.dispatch)
    }
    case 'postgres':
      if (!secrets.password) throw new Error('this destination has no password saved')
      return postgresLoader(t, secrets.password, env.pgConnect)
    case 'bigquery':
      if (!secrets.key) throw new Error('this destination has no service account key saved')
      return bigqueryLoader(t, secrets.key, { fetcher, now: env.now, ...(env.sleep ? { sleep: env.sleep } : {}) })
    case 'snowflake':
      if (!secrets.key) throw new Error('this destination has no private key saved')
      return snowflakeLoader(t, secrets.key, secrets.passphrase, { fetcher, now: env.now, ...(env.sleep ? { sleep: env.sleep } : {}) })
  }
}

export const isRunning = (dataDir: string, id: string): boolean => running.has(`${path.resolve(dataDir)}\0${id}`)

export async function runDestination(env: RunEnv, store: AnalyticsStore, id: string, opts: { full?: boolean } = {}): Promise<RunResult> {
  const full = opts.full === true
  const key = `${path.resolve(env.dataDir)}\0${id}`
  const started = env.now()
  const base = { destination: id, at: started.toISOString(), full }
  if (running.has(key)) return { ...base, ok: false, ms: 0, rows: {}, error: 'this destination is already running' }
  running.add(key)
  const rows: Record<string, number> = {}
  const files: string[] = []
  let error: string | undefined
  try {
    const dest = await store.destination(id)
    const state = await store.state(id)
    const facts = await collectFacts(env)
    const specs: readonly TableSpec[] = dest.target.kind === 'webhook' ? TABLES.filter((s) => s.kind === 'fact') : TABLES
    const payloads: TablePayload[] = []
    const hashes: Record<string, string> = {}
    for (const spec of specs) {
      const all = facts[spec.name] ?? []
      if (spec.kind === 'fact') {
        const fresh = since(spec, all, full ? START : state.cursors[spec.name] ?? START)
        if (fresh.length > 0) payloads.push({ spec, rows: fresh })
      } else {
        hashes[spec.name] = hash(all)
        if (full || state.hashes[spec.name] !== hashes[spec.name] || state.last?.ok !== true) payloads.push({ spec, rows: all })
      }
    }
    const byName = new Map(payloads.map((p) => [p.spec.name, p]))
    const loader = await loaderFor(env, store, dest, stampOf(started), files)
    // Nothing new: no connection, no file, no request.
    await (payloads.length === 0 ? Promise.resolve() : loader(payloads, async (name, n) => {
      rows[name] = n
      const p = byName.get(name)
      if (!p) return
      await store.patchState(id, (s) => p.spec.kind === 'fact'
        ? { ...s, cursors: { ...s.cursors, [name]: advance(p.spec, s.cursors[name] ?? START, p.rows) } }
        : { ...s, hashes: { ...s.hashes, [name]: hashes[name]! } })
    }))
  } catch (e) {
    error = (e as Error).message.slice(0, 600)
  } finally {
    running.delete(key)
  }
  const result: RunResult = { ...base, ok: error === undefined, ms: Math.max(0, env.now().getTime() - started.getTime()), rows, ...(files.length ? { files } : {}), ...(error ? { error } : {}) }
  await store.patchState(id, (s) => ({ ...s, last: { at: result.at, ok: result.ok, full, ms: result.ms, rows, ...(error ? { error } : {}) }, ...(result.ok ? { lastOk: result.at } : {}) })).catch(() => undefined)
  return result
}

/** Whether a scheduled destination should run now: stream every tick, hourly after an hour, daily once after its hour. */
export function isDue(dest: Destination, last: string | undefined, now: Date): boolean {
  if (!dest.enabled || dest.schedule === 'manual') return false
  if (dest.schedule === 'stream') return true
  const at = last ? Date.parse(last) : 0
  if (dest.schedule === 'hourly') return now.getTime() - at >= 3_600_000
  const today = new Date(now)
  today.setHours(dest.hour, 0, 0, 0)
  return now.getTime() >= today.getTime() && at < today.getTime()
}

/** Runs every destination that is due; the results. */
export async function runDue(env: RunEnv, store: AnalyticsStore): Promise<RunResult[]> {
  const out: RunResult[] = []
  const states = await store.states()
  for (const dest of await store.destinations()) {
    if (isDue(dest, states[dest.id]?.last?.at, env.now())) out.push(await runDestination(env, store, dest.id))
  }
  return out
}

/** A one-time export of every table, whole, into a new folder inside `folder` (the formrec_analytics_export tool). */
export async function exportAll(env: RunEnv, folder: string, format: 'csv' | 'ndjson', tables?: string[]): Promise<{ folder: string; files: string[]; rows: Record<string, number> }> {
  const facts = await collectFacts(env)
  const picked = TABLES.filter((s) => !tables || tables.includes(s.name))
  const stamp = stampOf(env.now())
  const dir = path.join(folder, `formrec-analytics-${stamp}`)
  await mkdir(dir, { recursive: false, mode: 0o700 })
  const payloads = picked.map((spec) => ({ spec, rows: spec.kind === 'fact' ? since(spec, facts[spec.name] ?? [], START) : facts[spec.name] ?? [] }))
  const files = await writeFiles(dir, format, stamp, payloads)
  return { folder: dir, files, rows: Object.fromEntries(payloads.map((p) => [p.spec.name, p.rows.length])) }
}

/** One table as text, for the download route; `after` is an updated_at cursor for a fact table. */
export async function tableText(env: RunEnv, name: string, format: 'csv' | 'ndjson', after?: string): Promise<{ text: string; rows: number }> {
  const spec = TABLES.find((t) => t.name === name)
  if (!spec) throw new Error(`no table ${name}; the tables are ${TABLES.map((t) => t.name).join(', ')}`)
  const facts = await collectFacts(env)
  const rows = spec.kind === 'fact' ? since(spec, facts[name] ?? [], after ? { after, ids: [] } : START) : facts[name] ?? []
  return { text: format === 'csv' ? toCsv(spec, rows, 'sheet') : toNdjson(spec, rows), rows: rows.length }
}

/**
 * The BigQuery load, over the REST API with a service account and no client library.
 *
 * Auth: the service account's JSON key signs an RS256 JWT (iss the account's email, scope
 * https://www.googleapis.com/auth/bigquery, aud the key's token_uri, exp at most an hour after iat) that is posted to
 * the token endpoint with grant_type urn:ietf:params:oauth:grant-type:jwt-bearer
 * (https://developers.google.com/identity/protocols/oauth2/service-account).
 *
 * Load: a load job with the rows as NEWLINE_DELIMITED_JSON in a multipart/related upload
 * (jobs.insert media upload, uploadType=multipart: https://docs.cloud.google.com/bigquery/docs/reference/api-uploads
 * and .../rest/v2/jobs/insert), polled with jobs.get until its status.state is DONE (errorResult says why not). Facts
 * load into a staging table (WRITE_TRUNCATE) and a query job runs a script that creates the target when missing and
 * MERGEs the staging rows on the primary key; dimensions load straight into their table (WRITE_TRUNCATE).
 *
 * Why load jobs and not tabledata.insertAll: insertAll streams rows one request at a time and needs billing enabled,
 * cannot upsert (a changed view would be a second row), and its rows sit in a streaming buffer that DML cannot touch
 * for a while. Load jobs are free of charge, atomic per table, and the MERGE keeps one row per key.
 */
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { isLoopback, nonKey, targetName, type Fetcher, type Loader } from './load.js'
import { signJwt } from './jwt.js'
import { toNdjson } from './encode.js'
import type { ColumnType, Row, TableSpec } from './schema.js'
import type { Target } from './store.js'

export const KeySchema = z.object({
  type: z.literal('service_account').optional(),
  client_email: z.string().email(),
  private_key: z.string().min(100),
  private_key_id: z.string().optional(),
  token_uri: z.string().url().default('https://oauth2.googleapis.com/token'),
})
export type ServiceAccountKey = z.infer<typeof KeySchema>

export const SCOPE = 'https://www.googleapis.com/auth/bigquery'
const LOAD_TYPES: Record<ColumnType, string> = { text: 'STRING', integer: 'INTEGER', float: 'FLOAT', boolean: 'BOOLEAN', timestamp: 'TIMESTAMP' }
const SQL_TYPES: Record<ColumnType, string> = { text: 'STRING', integer: 'INT64', float: 'FLOAT64', boolean: 'BOOL', timestamp: 'TIMESTAMP' }

export function parseKey(json: string): ServiceAccountKey {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new Error('the service account key is not JSON; paste the whole file Google gave you')
  }
  const parsed = KeySchema.safeParse(raw)
  if (!parsed.success) throw new Error('the service account key needs client_email and private_key (download the JSON key from Google Cloud, IAM, Service accounts)')
  const uri = new URL(parsed.data.token_uri)
  if (uri.protocol !== 'https:' && !(uri.protocol === 'http:' && isLoopback(uri.hostname))) throw new Error('the key\'s token_uri must be https')
  return parsed.data
}

export function scriptSql(spec: TableSpec, fqTable: string, fqStage: string): string {
  const cols = spec.columns.map((c) => `\`${c.name}\``)
  const on = spec.key.map((k) => `T.\`${k}\` = S.\`${k}\``).join(' AND ')
  const set = nonKey(spec).map((c) => `T.\`${c.name}\` = S.\`${c.name}\``).join(', ')
  return [
    `CREATE TABLE IF NOT EXISTS \`${fqTable}\` (${spec.columns.map((c) => `\`${c.name}\` ${SQL_TYPES[c.type]}`).join(', ')});`,
    `MERGE \`${fqTable}\` T USING \`${fqStage}\` S ON ${on} WHEN MATCHED THEN UPDATE SET ${set} WHEN NOT MATCHED THEN INSERT (${cols.join(', ')}) VALUES (${cols.map((c) => `S.${c}`).join(', ')});`,
    `DROP TABLE IF EXISTS \`${fqStage}\`;`,
  ].join('\n')
}

export interface BigQueryOptions {
  fetcher: Fetcher
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}

export function bigqueryLoader(target: Extract<Target, { kind: 'bigquery' }>, keyJson: string, opts: BigQueryOptions): Loader {
  const now = opts.now ?? (() => new Date())
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const base = (target.baseUrl ?? 'https://bigquery.googleapis.com').replace(/\/+$/, '')
  const p = encodeURIComponent(target.project)
  const location = target.location

  return async (tables, done) => {
    const key = parseKey(keyJson)
    const iat = Math.floor(now().getTime() / 1000)
    const assertion = signJwt({ iss: key.client_email, scope: SCOPE, aud: key.token_uri, iat, exp: iat + 3600 }, key.private_key, undefined, key.private_key_id ? { kid: key.private_key_id } : {})
    const tokenReply = await opts.fetcher(key.token_uri, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    })
    const tokenText = await tokenReply.text()
    const token = tokenReply.status === 200 ? (JSON.parse(tokenText) as { access_token?: string }).access_token : undefined
    if (!token) throw new Error(`Google refused the service account (${tokenReply.status}): ${tokenText.slice(0, 200)}`)
    const auth = { Authorization: `Bearer ${token}` }

    const call = async (method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> => {
      const r = await opts.fetcher(url, { method, headers: { ...auth, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
      const text = await r.text()
      let json: any = {}
      try { json = text ? JSON.parse(text) : {} } catch { json = { error: { message: text.slice(0, 200) } } }
      return { status: r.status, json }
    }
    const fail = (what: string, r: { status: number; json: any }): Error => new Error(`BigQuery ${what} failed (${r.status}): ${r.json?.error?.message ?? 'no message'}`)

    const waitFor = async (jobId: string): Promise<void> => {
      for (let i = 0; i < 300; i++) {
        const r = await call('GET', `${base}/bigquery/v2/projects/${p}/jobs/${jobId}${location ? `?location=${encodeURIComponent(location)}` : ''}`)
        if (r.status !== 200) throw fail('job status', r)
        if (r.json?.status?.state === 'DONE') {
          const e = r.json.status.errorResult
          if (e) throw new Error(`BigQuery job failed: ${e.message ?? e.reason ?? 'unknown error'}`)
          return
        }
        await sleep(1000)
      }
      throw new Error('BigQuery job did not finish in five minutes')
    }
    const newJob = (): { projectId: string; jobId: string; location?: string } => ({ projectId: target.project, jobId: `formrec_${randomBytes(8).toString('hex')}`, ...(location ? { location } : {}) })

    const load = async (spec: TableSpec, tableId: string, rows: Row[]): Promise<void> => {
      const jobReference = newJob()
      const meta = {
        jobReference,
        configuration: { load: {
          destinationTable: { projectId: target.project, datasetId: target.dataset, tableId },
          sourceFormat: 'NEWLINE_DELIMITED_JSON', writeDisposition: 'WRITE_TRUNCATE', createDisposition: 'CREATE_IF_NEEDED',
          schema: { fields: spec.columns.map((c) => ({ name: c.name, type: LOAD_TYPES[c.type], mode: 'NULLABLE' })) },
        } },
      }
      const boundary = `formrec_${randomBytes(12).toString('hex')}`
      const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${toNdjson(spec, rows)}\r\n--${boundary}--`
      const r = await opts.fetcher(`${base}/upload/bigquery/v2/projects/${p}/jobs?uploadType=multipart`, {
        method: 'POST', headers: { ...auth, 'Content-Type': `multipart/related; boundary=${boundary}` }, body: Buffer.from(body, 'utf8'),
      })
      const text = await r.text()
      if (r.status !== 200) throw new Error(`BigQuery load of ${tableId} failed (${r.status}): ${text.slice(0, 200)}`)
      await waitFor(jobReference.jobId)
    }

    const dataset = await call('GET', `${base}/bigquery/v2/projects/${p}/datasets/${encodeURIComponent(target.dataset)}`)
    if (dataset.status === 404) {
      const made = await call('POST', `${base}/bigquery/v2/projects/${p}/datasets`, { datasetReference: { projectId: target.project, datasetId: target.dataset }, ...(location ? { location } : {}) })
      if (made.status !== 200) throw fail('dataset creation', made)
    } else if (dataset.status !== 200) throw fail('dataset lookup', dataset)

    for (const { spec, rows } of tables) {
      const name = targetName(target.prefix, spec.name)
      if (spec.kind === 'dimension') {
        await load(spec, name, rows)
      } else {
        const stage = `${name}__stage`
        await load(spec, stage, rows)
        const jobReference = newJob()
        const fq = (t: string): string => `${target.project}.${target.dataset}.${t}`
        const r = await call('POST', `${base}/bigquery/v2/projects/${p}/jobs`, {
          jobReference, configuration: { query: { query: scriptSql(spec, fq(name), fq(stage)), useLegacySql: false } },
        })
        if (r.status !== 200) throw fail('merge', r)
        await waitFor(jobReference.jobId)
      }
      await done(spec.name, rows.length)
    }
  }
}

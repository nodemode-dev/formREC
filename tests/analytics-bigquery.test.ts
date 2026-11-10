/**
 * The BigQuery load against a local server that checks what Google documents: the service account's RS256 assertion
 * (claims and signature) posted with the jwt-bearer grant, the bearer token on every call, datasets.get and insert, the
 * media upload of a load job (multipart/related, JSON metadata then NEWLINE_DELIMITED_JSON data), the MERGE query job
 * and jobs.get polling. The rows are real ones from the share listener and engage.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runDestination, type RunEnv } from '../src/features/analytics/run.js'
import { AnalyticsStore } from '../src/features/analytics/store.js'
import { tableSpec } from '../src/features/analytics/schema.js'
import { rsaKeys, serviceAccountKey, startFakeBigQuery, type FakeBigQuery } from './analytics-warehouse-fakes.js'
import { startWorld, type World } from './analytics-world.js'

let w: World
let store: AnalyticsStore
let env: RunEnv
let fake: FakeBigQuery | undefined
const REC = 'bq-2026-11-10-aaaaaa'

beforeAll(async () => {
  w = await startWorld()
  const shareId = await w.recording(REC, 'BigQuery tour')
  await w.visit(shareId, 'visit-bqbq-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'complete', atMs: 20_000, percent: 100 }])
  await w.visit(shareId, 'visit-bqbq-0002', [{ type: 'view', atMs: 0 }, { type: 'cta', atMs: 3000, label: 'Book' }])
  store = new AnalyticsStore(w.dataDir)
  env = { library: w.app.features.library, dataDir: w.dataDir, now: () => new Date(), sleep: () => Promise.resolve() }
}, 60_000)
afterEach(async () => { await fake?.stop(); fake = undefined })
afterAll(async () => w?.close())

async function destination(location?: string, key?: (f: FakeBigQuery) => string): Promise<string> {
  fake = await startFakeBigQuery()
  const d = await store.add({
    label: 'BQ', enabled: true, schedule: 'manual', hour: 3,
    target: { kind: 'bigquery', project: 'my-project-123', dataset: 'formrec', prefix: '', baseUrl: fake.base, ...(location ? { location } : {}) },
  }, { key: (key ?? serviceAccountKey)(fake) })
  return d.id
}

describe('the BigQuery load', () => {
  it('signs the documented assertion, makes the dataset, uploads load jobs as multipart NDJSON and merges facts on their key', async () => {
    const id = await destination('EU')
    const result = await runDestination(env, store, id)
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)

    // Service account auth: grant type, header, claims, a valid RS256 signature, one hour at most.
    expect(fake!.tokenRequests).toHaveLength(1)
    const token = fake!.tokenRequests[0]!
    expect(token.grantType).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    expect(token.jwt.valid).toBe(true)
    expect(token.jwt.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'abc123' })
    expect(token.jwt.claims).toMatchObject({ iss: 'formrec@my-project-123.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/bigquery', aud: `${fake!.base}/token` })
    expect(token.jwt.claims['exp'] - token.jwt.claims['iat']).toBe(3600)
    expect(Math.abs(token.jwt.claims['iat'] - Date.now() / 1000)).toBeLessThan(30)

    // The dataset did not exist: it is made in the location asked.
    expect(fake!.datasetsCreated).toEqual([{ datasetReference: { projectId: 'my-project-123', datasetId: 'formrec' }, location: 'EU' }])

    // A fact table: a staging load (replaced each time), then the merge.
    const upload = fake!.uploads.find((u) => u.meta.configuration.load.destinationTable.tableId === 'fact_views__stage')!
    expect(upload.query.get('uploadType')).toBe('multipart')
    expect(upload.contentType).toMatch(/^multipart\/related; boundary=\S+$/)
    expect(upload.auth).toBe('Bearer ya29.fake-token')
    expect(upload.meta._parts).toBe(2)
    expect(upload.meta._metaHeaders).toBe('Content-Type: application/json; charset=UTF-8')
    expect(upload.meta.jobReference).toMatchObject({ projectId: 'my-project-123', location: 'EU' })
    expect(upload.meta.jobReference.jobId).toMatch(/^formrec_[a-f0-9]{16}$/)
    expect(upload.meta.configuration.load).toMatchObject({
      destinationTable: { projectId: 'my-project-123', datasetId: 'formrec', tableId: 'fact_views__stage' },
      sourceFormat: 'NEWLINE_DELIMITED_JSON', writeDisposition: 'WRITE_TRUNCATE', createDisposition: 'CREATE_IF_NEEDED',
    })
    const fields = upload.meta.configuration.load.schema.fields as { name: string; type: string; mode: string }[]
    expect(fields.map((f) => f.name)).toEqual(tableSpec('fact_views').columns.map((c) => c.name))
    expect(Object.fromEntries(fields.map((f) => [f.name, f.type]))).toMatchObject({ view_id: 'STRING', watched_ms: 'INTEGER', percent: 'FLOAT', completed: 'BOOLEAN', updated_at: 'TIMESTAMP' })
    const rows = upload.data.split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(rows.map((r) => r.view_id).sort()).toEqual(['visit-bqbq-0001', 'visit-bqbq-0002'])
    expect(rows[0].updated_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/)

    const merge = fake!.queries.find((q) => q.body.configuration.query.query.includes('MERGE `my-project-123.formrec.fact_views`'))!
    expect(merge.auth).toBe('Bearer ya29.fake-token')
    expect(merge.body.configuration.query.useLegacySql).toBe(false)
    const sql = merge.body.configuration.query.query as string
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS `my-project-123.formrec.fact_views`')
    expect(sql).toContain('USING `my-project-123.formrec.fact_views__stage` S ON T.`recording_id` = S.`recording_id` AND T.`view_id` = S.`view_id`')
    expect(sql).toContain('WHEN MATCHED THEN UPDATE SET T.`share_id` = S.`share_id`')
    expect(sql).toContain('WHEN NOT MATCHED THEN INSERT (`recording_id`')
    expect(sql).toContain('DROP TABLE IF EXISTS `my-project-123.formrec.fact_views__stage`')

    // A dimension: loaded straight into its table, replacing it.
    const dim = fake!.uploads.find((u) => u.meta.configuration.load.destinationTable.tableId === 'dim_recordings')!
    expect(dim.meta.configuration.load.writeDisposition).toBe('WRITE_TRUNCATE')
    expect(dim.data).toContain('BigQuery tour')
    expect(fake!.queries.some((q) => q.body.configuration.query.query.includes('dim_recordings'))).toBe(false)
    expect(fake!.polls).toBeGreaterThan(fake!.uploads.length)
  }, 30_000)

  it('is incremental: the second run sends nothing, a changed view is merged again, and the key stays out of every reply', async () => {
    const id = await destination()
    expect((await runDestination(env, store, id)).ok).toBe(true)
    const uploads = fake!.uploads.length
    expect(await runDestination(env, store, id)).toMatchObject({ ok: true, rows: {} })
    expect(fake!.uploads.length).toBe(uploads)
    const shareId = (await w.owner(`/api/share/recordings/${REC}`)).body.share.shareId as string
    await w.visit(shareId, 'visit-bqbq-0002', [{ type: 'complete', atMs: 20_000, percent: 100 }])
    const third = await runDestination(env, store, id)
    expect(third.rows).toEqual({ fact_views: 1 })
    const last = fake!.uploads.filter((u) => u.meta.configuration.load.destinationTable.tableId === 'fact_views__stage').at(-1)!
    expect(last.data.split('\n').filter(Boolean)).toHaveLength(1)
    expect(JSON.parse(last.data.split('\n')[0]!)).toMatchObject({ view_id: 'visit-bqbq-0002', completed: true })
    expect(JSON.stringify(await store.destinations())).not.toContain('BEGIN PRIVATE KEY')
  }, 30_000)

  it('reports a job error in Google\'s words and keeps that table\'s cursor where it was', async () => {
    const id = await destination()
    fake!.failJob = { query: true, message: 'Access Denied: Table my-project-123:formrec.fact_views: Permission bigquery.tables.updateData denied' }
    const result = await runDestination(env, store, id)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('BigQuery job failed: Access Denied: Table my-project-123:formrec.fact_views: Permission bigquery.tables.updateData denied')
    expect((await store.state(id)).cursors).toEqual({})
    fake!.failJob = undefined
    const fixed = await runDestination(env, store, id)
    expect(fixed.ok).toBe(true)
    expect(fixed.rows['fact_views']).toBe(2)
  }, 30_000)

  it('says what is wrong with a key that is not a service account key or that Google refuses', async () => {
    const bad = await destination(undefined, () => '{"hello": 1}')
    expect((await runDestination(env, store, bad)).error).toMatch(/needs client_email and private_key/)
    await fake!.stop()
    const refused = await destination(undefined, (f) => JSON.stringify({ ...JSON.parse(serviceAccountKey(f)), private_key: rsaKeys().privatePem }))
    const result = await runDestination(env, store, refused)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/Google refused the service account \(400\).*invalid_grant/)
    await fake!.stop()
    const notJson = await destination(undefined, () => 'not json')
    expect((await runDestination(env, store, notJson)).error).toMatch(/not JSON/)
  }, 30_000)
})

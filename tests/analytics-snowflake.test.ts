/**
 * The Snowflake load against a local SQL API server that checks what Snowflake documents: the key-pair JWT (RS256, iss
 * ACCOUNT.USER.SHA256:fingerprint, sub, exp within an hour, verified against the public key), the KEYPAIR_JWT token
 * type header, the statement body with its context and positional TEXT bindings, a 202 answer polled by statementHandle,
 * a 422 error reported in Snowflake's words. The rows are real ones from the share listener and engage; the chunking is
 * tested with a hundred hand-made rows.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runDestination, type RunEnv } from '../src/features/analytics/run.js'
import { jwtAccount, mergeSql, snowflakeLoader, valuesSelect } from '../src/features/analytics/load-snowflake.js'
import { tableSpec, type Row } from '../src/features/analytics/schema.js'
import { AnalyticsStore } from '../src/features/analytics/store.js'
import { fingerprintOf, startFakeSnowflake, type FakeSnowflake } from './analytics-warehouse-fakes.js'
import { startWorld, type World } from './analytics-world.js'

let w: World
let store: AnalyticsStore
let env: RunEnv
let fake: FakeSnowflake | undefined
const REC = 'sf-2026-11-10-aaaaaa'

beforeAll(async () => {
  w = await startWorld()
  const shareId = await w.recording(REC, 'Snowflake tour')
  await w.visit(shareId, 'visit-sfsf-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'complete', atMs: 20_000, percent: 100 }])
  await w.visit(shareId, 'visit-sfsf-0002', [{ type: 'view', atMs: 0 }, { type: 'cta', atMs: 3000, label: "Book 'now'" }])
  store = new AnalyticsStore(w.dataDir)
  env = { library: w.app.features.library, dataDir: w.dataDir, now: () => new Date(), sleep: () => Promise.resolve() }
}, 60_000)
afterEach(async () => { await fake?.stop(); fake = undefined })
afterAll(async () => w?.close())

async function destination(): Promise<string> {
  fake = await startFakeSnowflake()
  const d = await store.add({
    label: 'SF', enabled: true, schedule: 'manual', hour: 3,
    target: { kind: 'snowflake', account: 'myorg-myaccount', user: 'formrec', role: 'LOADER', warehouse: 'COMPUTE_WH', database: 'ANALYTICS', schema: 'PUBLIC', prefix: 'FORMREC_', baseUrl: fake.base },
  }, { key: fake.keys.privatePem })
  return d.id
}

describe('the Snowflake load', () => {
  it('authenticates with a key-pair JWT, binds values as TEXT, merges facts on their key and replaces dimensions', async () => {
    const id = await destination()
    const result = await runDestination(env, store, id)
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    const reqs = fake!.requests

    // Every request: the documented headers and a JWT that verifies against the public key.
    for (const r of reqs) {
      expect(r.headers['x-snowflake-authorization-token-type']).toBe('KEYPAIR_JWT')
      expect(r.headers['content-type']).toBe('application/json')
      expect(r.headers['accept']).toBe('application/json')
      expect(r.headers['user-agent']).toMatch(/^FormRec/)
      expect(r.query.get('requestId')).toMatch(/^[0-9a-f-]{36}$/)
      expect(r.jwt.valid).toBe(true)
    }
    const { header, claims } = reqs[0]!.jwt
    expect(header).toMatchObject({ alg: 'RS256', typ: 'JWT' })
    expect(claims['iss']).toBe(`MYORG-MYACCOUNT.FORMREC.${fingerprintOf(fake!.keys.publicPem)}`)
    expect(claims['sub']).toBe('MYORG-MYACCOUNT.FORMREC')
    expect(claims['exp'] - claims['iat']).toBeLessThanOrEqual(3600)
    expect(claims['exp']).toBeGreaterThan(claims['iat'])

    // The statement body names its context; the first answer was a 202 and was polled to the end.
    expect(reqs[0]!.body).toMatchObject({ database: 'ANALYTICS', schema: 'PUBLIC', warehouse: 'COMPUTE_WH', role: 'LOADER', timeout: 120 })
    expect(fake!.polled).toEqual(['handle-1'])

    const create = reqs.map((r) => r.body.statement).find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "FORMREC_FACT_VIEWS"'))!
    expect(create).toContain('"VIEW_ID" VARCHAR')
    expect(create).toContain('"PERCENT" FLOAT')
    expect(create).toContain('"WATCHED_MS" NUMBER(38,0)')
    expect(create).toContain('"UPDATED_AT" TIMESTAMP_TZ')
    expect(create).toContain('PRIMARY KEY ("RECORDING_ID", "VIEW_ID")')

    const merge = reqs.find((r) => r.body.statement.startsWith('MERGE INTO "FORMREC_FACT_VIEWS"'))!
    const sql = merge.body.statement
    expect(sql).toContain('ON t."RECORDING_ID" = s."RECORDING_ID" AND t."VIEW_ID" = s."VIEW_ID"')
    expect(sql).toContain('WHEN MATCHED THEN UPDATE SET t."SHARE_ID" = s."SHARE_ID"')
    expect(sql).toContain('WHEN NOT MATCHED THEN INSERT ("RECORDING_ID"')
    expect(sql).toContain('TO_TIMESTAMP_TZ(column')
    expect(sql).toContain('::NUMBER(38,0)')
    expect(sql).toContain('::BOOLEAN')
    // Bindings: positional, TEXT, one per "?"; a null is the literal NULL in the SQL and is never bound.
    const b = merge.body.bindings!
    expect(Object.keys(b)).toEqual(Array.from({ length: Object.keys(b).length }, (_, i) => String(i + 1)))
    expect(Object.keys(b)).toHaveLength((sql.match(/\?/g) ?? []).length)
    expect(Object.values(b).every((v) => v.type === 'TEXT' && typeof v.value === 'string')).toBe(true)
    expect(Object.values(b).map((v) => v.value)).toEqual(expect.arrayContaining([REC, 'visit-sfsf-0001', 'visit-sfsf-0002', 'true', 'false', '100']))
    expect(sql).toContain('NULL')

    // A CTA label with a quote travels as a binding, not in the SQL text.
    const cta = reqs.find((r) => r.body.statement.startsWith('MERGE INTO "FORMREC_FACT_CTA_CLICKS"'))!
    expect(cta.body.statement).not.toContain('Book')
    expect(Object.values(cta.body.bindings!).map((v) => v.value)).toContain("Book 'now'")

    // A dimension: emptied, then inserted.
    const statements = reqs.map((r) => r.body.statement)
    const truncate = statements.findIndex((s) => s === 'TRUNCATE TABLE "FORMREC_DIM_RECORDINGS"')
    expect(truncate).toBeGreaterThan(-1)
    expect(statements[truncate + 1]).toMatch(/^INSERT INTO "FORMREC_DIM_RECORDINGS" \("RECORDING_ID"/)
    expect(JSON.stringify(reqs.map((r) => r.body))).not.toContain('PRIVATE KEY')
  }, 30_000)

  it('is incremental, and reports a 422 in Snowflake\'s words without moving that table\'s cursor', async () => {
    const id = await destination()
    fake!.failOn = /^MERGE INTO "FORMREC_FACT_VIEWS"/
    const failed = await runDestination(env, store, id)
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe('Snowflake refused a statement (422): SQL compilation error: Object does not exist or not authorized. [002003]')
    expect((await store.state(id)).cursors).toEqual({})
    fake!.failOn = undefined
    expect((await runDestination(env, store, id)).ok).toBe(true)
    const calls = fake!.requests.length
    expect(await runDestination(env, store, id)).toMatchObject({ ok: true, rows: {} })
    expect(fake!.requests.length).toBe(calls)
  }, 30_000)

  it('refuses a plain http address that is not this computer', async () => {
    expect(() => snowflakeLoader({ kind: 'snowflake', account: 'abc', user: 'u', database: 'D', schema: 'PUBLIC', prefix: '', baseUrl: 'http://example.com' } as never, 'k', undefined, { fetcher: async () => ({ status: 200, text: async () => '{}' }) })).toThrow(/https/)
  })
})

describe('the statements', () => {
  const spec = tableSpec('fact_views')
  const view = (i: number): Row => ({
    recording_id: 'r', view_id: `v${i}`, share_id: null, source: 'share', viewer_id: 'v-x', viewer_name: null, viewer_email: null, is_owner: false, started_at: '2026-11-10T10:00:00.000Z',
    percent: 50.5, watched_ms: 10_000, duration_ms: 20_000, plays: 1, seeks: 0, speed: 1, quality: null, cta_clicks: 0, downloads: 0, completed: false, qualified: true, updated_at: '2026-11-10T10:00:00.000Z',
  })

  it('splits rows so a statement binds at most a thousand values, and sends every row once', async () => {
    const statements: { statement: string; bindings?: Record<string, unknown> }[] = []
    const load = snowflakeLoader({ kind: 'snowflake', account: 'abc', user: 'u', database: 'D', schema: 'PUBLIC', prefix: '', baseUrl: 'http://127.0.0.1:1' } as never, (await import('./analytics-warehouse-fakes.js')).rsaKeys().privatePem, undefined, {
      fetcher: async (_url, init) => { statements.push(JSON.parse(String(init.body))); return { status: 200, text: async () => '{}' } },
    })
    await load([{ spec, rows: Array.from({ length: 120 }, (_, i) => view(i)) }], async () => undefined)
    const merges = statements.filter((s) => s.statement.startsWith('MERGE'))
    expect(merges.length).toBe(3)
    expect(merges.every((m) => Object.keys(m.bindings ?? {}).length <= 1000)).toBe(true)
    const ids = merges.flatMap((m) => Object.values(m.bindings as Record<string, { value: string }>).map((v) => v.value).filter((v) => /^v\d+$/.test(v)))
    expect(ids).toHaveLength(120)
    expect(new Set(ids).size).toBe(120)
  })

  it('builds VALUES with literal NULLs for nulls, and names the account as the JWT wants it', () => {
    const { sql, bindings } = valuesSelect(spec, [view(1)])
    expect(sql).toContain('FROM VALUES (?, ?, NULL, ?')
    expect(Object.keys(bindings)).toHaveLength(spec.columns.length - 4)
    expect(mergeSql(spec, 'T', 'SELECT 1')).toMatch(/^MERGE INTO "T" t USING \(SELECT 1\) s ON /)
    expect(jwtAccount('xy12345.us-east-1.aws')).toBe('XY12345')
    expect(jwtAccount('myorg-myaccount.snowflakecomputing.com')).toBe('MYORG-MYACCOUNT')
  })
})

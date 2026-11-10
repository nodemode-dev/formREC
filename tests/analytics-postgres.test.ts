/**
 * The PostgreSQL load against a local server that speaks the protocol messages the load uses and checks them as the
 * documentation requires (tests/analytics-pg-fake.ts): TLS by SSLRequest, SCRAM-SHA-256 with the proof verified, a
 * transaction per table, CREATE TABLE with the primary key, COPY FROM STDIN in CSV for the rows, an upsert for facts and
 * a truncate for dimensions. The rows are real ones from the share listener and engage. A failing statement rolls back,
 * keeps the cursors of tables that finished, and the next run finishes the rest.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { PgConnection } from '../src/features/analytics/pg.js'
import { runDestination, type RunEnv } from '../src/features/analytics/run.js'
import { TABLES } from '../src/features/analytics/schema.js'
import { AnalyticsStore } from '../src/features/analytics/store.js'
import { startFakePg, type FakePg } from './analytics-pg-fake.js'
import { startWorld, type World } from './analytics-world.js'

let w: World
let store: AnalyticsStore
let env: RunEnv
let fake: FakePg | undefined
const REC = 'pg-2026-11-10-aaaaaa'

beforeAll(async () => {
  w = await startWorld()
  const shareId = await w.recording(REC, 'Postgres tour')
  await w.visit(shareId, 'visit-pgpg-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'download', atMs: 1000 }, { type: 'complete', atMs: 20_000, percent: 100 }])
  await w.visit(shareId, 'visit-pgpg-0002', [{ type: 'view', atMs: 0 }, { type: 'cta', atMs: 3000, label: 'Book' }])
  store = new AnalyticsStore(w.dataDir)
  env = { library: w.app.features.library, dataDir: w.dataDir, now: () => new Date() }
}, 60_000)
afterEach(async () => { await fake?.stop(); fake = undefined })
afterAll(async () => w?.close())

async function destination(over: Record<string, unknown> = {}, password = 's3cret-pass'): Promise<string> {
  fake = await startFakePg()
  const d = await store.add({
    label: 'Warehouse', enabled: true, schedule: 'manual', hour: 3,
    target: { kind: 'postgres', host: '127.0.0.1', port: fake.port, database: 'analytics', user: 'formrec', schema: 'formrec', prefix: '', tls: 'verify', caCert: fake.cert, ...over } as never,
  }, { password })
  return d.id
}

describe('the PostgreSQL load', () => {
  it('connects over TLS, proves the password with SCRAM-SHA-256, and copies every table in a transaction of its own', async () => {
    const id = await destination()
    const result = await runDestination(env, store, id)
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(fake!.sawTls).toBe(true)
    expect(fake!.startup[0]).toMatchObject({ user: 'formrec', database: 'analytics' })
    expect(fake!.authFailures).toBe(0)
    // Every table sent: a transaction, the schema, the table with its primary key, the rows.
    const log = fake!.log
    expect(Object.keys(result.rows).sort()).toEqual(['dim_people', 'dim_recording_spaces', 'dim_recording_tags', 'dim_recordings', 'dim_shares', 'dim_spaces', 'dim_tags', 'fact_activity', 'fact_cta_clicks', 'fact_downloads', 'fact_views'])
    expect(TABLES.length).toBe(13)
    expect(log.filter((s) => s === 'BEGIN')).toHaveLength(Object.keys(result.rows).length)
    expect(log.filter((s) => s === 'COMMIT')).toHaveLength(log.filter((s) => s === 'BEGIN').length)
    expect(log.some((s) => s === 'ROLLBACK')).toBe(false)
    expect(log).toContain('CREATE SCHEMA IF NOT EXISTS "formrec"')
    const create = log.find((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "formrec"."fact_views"'))!
    expect(create).toContain('"view_id" TEXT NOT NULL')
    expect(create).toContain('"percent" DOUBLE PRECISION')
    expect(create).toContain('"completed" BOOLEAN')
    expect(create).toContain('"updated_at" TIMESTAMPTZ')
    expect(create).toContain('PRIMARY KEY ("recording_id", "view_id")')
    // Facts: a temp table, COPY in CSV without a header, then the upsert on the key.
    const views = fake!.copies.find((c) => c.sql.startsWith('COPY "formrec_stage_fact_views"'))!
    expect(views.sql).toMatch(/^COPY "formrec_stage_fact_views" \("recording_id", "view_id", .*"updated_at"\) FROM STDIN WITH \(FORMAT csv\)$/)
    const lines = views.data.split('\r\n').filter(Boolean)
    expect(lines).toHaveLength(2)
    expect(lines.find((l) => l.includes('visit-pgpg-0001'))).toContain(`${REC},visit-pgpg-0001,`)
    expect(log.find((s) => s.startsWith('INSERT INTO "formrec"."fact_views"'))).toMatch(/ON CONFLICT \("recording_id", "view_id"\) DO UPDATE SET "share_id" = EXCLUDED\."share_id"/)
    expect(log.some((s) => s.startsWith('CREATE TEMP TABLE "formrec_stage_fact_views"'))).toBe(true)
    // Dimensions: truncated and copied whole into the table itself.
    expect(log).toContain('TRUNCATE "formrec"."dim_recordings"')
    const dim = fake!.copies.find((c) => c.sql.startsWith('COPY "formrec"."dim_recordings"'))!
    expect(dim.data).toContain(REC)
    expect(dim.data).toContain('Postgres tour')
    expect(fake!.copies.find((c) => c.sql.includes('fact_cta_clicks'))!.data).toContain(',Book,')
    // The password was never written to settings.
    const settings = await store.destinations()
    expect(JSON.stringify(settings)).not.toContain('s3cret-pass')
  }, 30_000)

  it('is incremental: the next run connects to nothing, and a changed view is sent again as an upsert', async () => {
    const id = await destination()
    expect((await runDestination(env, store, id)).ok).toBe(true)
    const connections = fake!.startup.length
    const again = await runDestination(env, store, id)
    expect(again).toMatchObject({ ok: true, rows: {} })
    expect(fake!.startup.length).toBe(connections)
    // The viewer carries on watching: the same visit gains events, its row changes.
    const shareId = (await w.owner(`/api/share/recordings/${REC}`)).body.share.shareId as string
    await w.visit(shareId, 'visit-pgpg-0002', [{ type: 'play', atMs: 3000 }, { type: 'complete', atMs: 20_000, percent: 100 }])
    const third = await runDestination(env, store, id)
    expect(third.rows['fact_views']).toBe(1)
    expect(third.rows['fact_cta_clicks']).toBeUndefined()
    const sent = fake!.copies.filter((c) => c.sql.includes('fact_views')).at(-1)!
    expect(sent.data.split('\r\n').filter(Boolean)).toHaveLength(1)
    expect(sent.data).toContain('visit-pgpg-0002')
    expect(sent.data).toContain(',1,0,true,true,')
  }, 30_000)

  it('a wrong password fails with the server\'s words, moves no cursor, and is recorded as the last run', async () => {
    const id = await destination({}, 'not-the-password')
    const result = await runDestination(env, store, id)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/password authentication failed for user "formrec"/)
    expect(fake!.authFailures).toBe(1)
    const state = await store.state(id)
    expect(state.cursors).toEqual({})
    expect(state.last).toMatchObject({ ok: false })
    expect(state.last?.error).toContain('password authentication failed')
  }, 30_000)

  it('rolls back a failing table, keeps the tables that finished, and the next run does only the rest', async () => {
    const id = await destination()
    fake!.options.failOn = /^INSERT INTO "formrec"\."fact_downloads"/
    const failed = await runDestination(env, store, id)
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain('relation does not exist')
    expect(fake!.log).toContain('ROLLBACK')
    const state = await store.state(id)
    expect(Object.keys(state.cursors)).toContain('fact_views')
    expect(Object.keys(state.cursors)).not.toContain('fact_downloads')
    fake!.options.failOn = undefined
    const copiesBefore = fake!.copies.length
    const fixed = await runDestination(env, store, id)
    expect(fixed.ok).toBe(true)
    expect(fixed.rows['fact_downloads']).toBeGreaterThan(0)
    expect(fixed.rows['fact_views']).toBeUndefined()
    expect(fake!.copies.length).toBeGreaterThan(copiesBefore)
  }, 30_000)

  it('refuses a certificate it cannot verify, a server without TLS, and TLS off for a remote host', async () => {
    const id = await destination({ caCert: undefined })
    const untrusted = await runDestination(env, store, id)
    expect(untrusted.ok).toBe(false)
    expect(untrusted.error).toMatch(/self.signed|certificate|unable to verify/i)
    await fake!.stop()
    fake = await startFakePg({ refuseTls: true })
    const d = await store.add({ label: 'No TLS', enabled: true, schedule: 'manual', hour: 3, target: { kind: 'postgres', host: '127.0.0.1', port: fake.port, database: 'analytics', user: 'formrec', schema: 'formrec', prefix: '', tls: 'verify' } as never }, { password: 's3cret-pass' })
    expect((await runDestination(env, store, d.id)).error).toMatch(/does not accept TLS/)
    const remote = await store.add({ label: 'Remote', enabled: true, schedule: 'manual', hour: 3, target: { kind: 'postgres', host: 'db.example.com', port: 5432, database: 'a', user: 'u', schema: 'formrec', prefix: '', tls: 'off' } as never }, { password: 'x' })
    expect((await runDestination(env, store, remote.id)).error).toMatch(/only for a database on this computer/)
  }, 30_000)

  it('can run with encryption on and the certificate unchecked, and a plain connection to this computer', async () => {
    const id = await destination({ tls: 'encrypt', caCert: undefined })
    expect((await runDestination(env, store, id)).ok).toBe(true)
    expect(fake!.sawTls).toBe(true)
    await fake!.stop()
    fake = await startFakePg({ refuseTls: true })
    const d = await store.add({ label: 'Plain', enabled: true, schedule: 'manual', hour: 3, target: { kind: 'postgres', host: '127.0.0.1', port: fake.port, database: 'analytics', user: 'formrec', schema: 'formrec', prefix: 'fr_', tls: 'off' } as never }, { password: 's3cret-pass' })
    const out = await runDestination(env, store, d.id)
    expect(out.ok).toBe(true)
    expect(fake.sawTls).toBe(false)
    expect(fake.log).toContain('TRUNCATE "formrec"."fr_dim_recordings"')
  }, 30_000)

  it('keeps credentials private: secrets.json is 0600 in a 0700 folder and settings.json holds none', async () => {
    const id = await destination()
    const dir = path.join(w.dataDir, 'analytics')
    expect((await stat(path.join(dir, 'secrets.json'))).mode & 0o777).toBe(0o600)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(dir, 'settings.json'))).mode & 0o777).toBe(0o600)
    expect(await store.hasSecrets(id)).toEqual({ password: true, key: false, passphrase: false })
  })
})

describe('PgConnection', () => {
  it('is closed by Terminate and reports an unreachable server as an error', async () => {
    fake = await startFakePg()
    const db = await PgConnection.connect({ host: '127.0.0.1', port: fake.port, user: 'formrec', password: 's3cret-pass', database: 'analytics', tls: 'encrypt' })
    expect(await db.query('BEGIN')).toEqual(['BEGIN'])
    expect(await db.copyIn('COPY t FROM STDIN', ['a,b\n', Buffer.from('c,d\n')])).toBe('COPY 2')
    db.close()
    await expect(PgConnection.connect({ host: '127.0.0.1', port: 1, user: 'u', password: 'p', database: 'd', tls: 'off', timeoutMs: 2000 })).rejects.toThrow()
  })
})

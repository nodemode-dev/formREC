/**
 * The API, the folder exports and the incremental cursors, end to end on real share and engage data: a destination made
 * over HTTP, run, and its files read back (CSV and NDJSON shapes, 0600 files, schema.json), the second run writing
 * nothing, a viewer who keeps watching producing a new file with only the changed row, the on-demand download with
 * `since`, schedules, and credentials that never come back from any route.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdir, readFile, stat, rm } from 'node:fs/promises'
import path from 'node:path'
import { isDue } from '../src/features/analytics/run.js'
import { tableSpec } from '../src/features/analytics/schema.js'
import type { Destination } from '../src/features/analytics/store.js'
import { tempDir } from './helpers.js'
import { startWorld, type World } from './analytics-world.js'

let w: World
let shareId: string
const REC = 'fo-2026-11-10-aaaaaa'

beforeAll(async () => {
  w = await startWorld()
  shareId = await w.recording(REC, 'Folder, "tour"')
  await w.visit(shareId, 'visit-fofo-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'progress', atMs: 10_000, percent: 50 }])
  await w.visit(shareId, 'visit-fofo-0002', [{ type: 'view', atMs: 0 }, { type: 'cta', atMs: 2000, label: 'Book' }, { type: 'download', atMs: 2500 }])
}, 60_000)
afterAll(async () => w?.close())

const files = async (dir: string) => (await readdir(dir)).sort()

async function make(folder: string, format: 'csv' | 'ndjson'): Promise<{ id: string; run(full?: boolean): Promise<any> }> {
  const made = await w.owner('/api/analytics/destinations', 'POST', { label: `Files ${format}`, schedule: 'daily', hour: 4, target: { kind: 'folder', path: folder, format } })
  expect(made.status).toBe(201)
  return { id: made.body.id, run: async (full = false) => (await w.owner(`/api/analytics/destinations/${made.body.id}/run`, 'POST', { full })).body }
}

describe('folder destinations', () => {
  it('writes CSV files: one per changed fact table, every dimension, and the schema', async () => {
    const dir = await tempDir('formrec-an-csv-')
    const d = await make(dir, 'csv')
    const out = await d.run()
    expect(out.result.ok).toBe(true)
    const names = await files(dir)
    expect(names.filter((n) => n.startsWith('fact_views-') && n.endsWith('.csv'))).toHaveLength(1)
    expect(names).toEqual(expect.arrayContaining(['dim_recordings.csv', 'dim_people.csv', 'dim_shares.csv', 'dim_tags.csv', 'dim_spaces.csv', 'schema.json']))
    expect(names.some((n) => n.startsWith('fact_comments'))).toBe(false)
    const viewsFile = names.find((n) => n.startsWith('fact_views-'))!
    const text = await readFile(path.join(dir, viewsFile), 'utf8')
    const lines = text.split('\r\n')
    expect(lines[0]).toBe(tableSpec('fact_views').columns.map((c) => c.name).join(','))
    expect(lines.filter(Boolean)).toHaveLength(3)
    // A share id is random and can begin with '-', which a spreadsheet file defuses with a leading apostrophe.
    const sheetId = /^[=+\-@]/.test(shareId) ? `'${shareId}` : shareId
    expect(text).toContain(`${REC},visit-fofo-0001,${sheetId},share,`)
    const recs = await readFile(path.join(dir, 'dim_recordings.csv'), 'utf8')
    expect(recs).toContain('"Folder, ""tour"""')
    expect((await stat(path.join(dir, viewsFile))).mode & 0o777).toBe(0o600)
    const schema = JSON.parse(await readFile(path.join(dir, 'schema.json'), 'utf8'))
    expect(schema.version).toBe(1)
    expect(schema.tables.map((t: { name: string }) => t.name)).toContain('fact_views')
    expect(out.destination.last).toMatchObject({ ok: true })
    expect(out.destination.last.rows['fact_views']).toBe(2)
  })

  it('writes NDJSON, and the second run writes nothing while a changed view comes in a new file with only that row', async () => {
    const dir = await tempDir('formrec-an-nd-')
    const d = await make(dir, 'ndjson')
    expect((await d.run()).result.ok).toBe(true)
    const first = await files(dir)
    const viewsFile = first.find((n) => n.startsWith('fact_views-') && n.endsWith('.ndjson'))!
    const rows = (await readFile(path.join(dir, viewsFile), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(rows).toHaveLength(2)
    expect(Object.keys(rows[0])).toEqual(tableSpec('fact_views').columns.map((c) => c.name))
    expect(rows.find((r) => r.view_id === 'visit-fofo-0002')).toMatchObject({ cta_clicks: 1, downloads: 1, quality: null, completed: false, share_id: shareId })
    const again = await d.run()
    expect(again.result).toMatchObject({ ok: true, rows: {} })
    expect(await files(dir)).toEqual(first)
    // Visitor 1 finishes the recording: that view changes.
    await new Promise((r) => setTimeout(r, 15))
    await w.visit(shareId, 'visit-fofo-0001', [{ type: 'complete', atMs: 20_000, percent: 100 }])
    const third = await d.run()
    expect(third.result.rows).toEqual({ fact_views: 1 })
    const added = (await files(dir)).filter((n) => n.startsWith('fact_views-'))
    expect(added).toHaveLength(2)
    const newest = added.find((n) => n !== viewsFile)!
    const changed = (await readFile(path.join(dir, newest), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(changed).toHaveLength(1)
    expect(changed[0]).toMatchObject({ view_id: 'visit-fofo-0001', completed: true, percent: 100 })
    // A full run sends everything again.
    const full = await d.run(true)
    expect(full.result.rows['fact_views']).toBe(2)
  })

  it('refuses a folder that does not exist and one removed after the destination was made, in plain words', async () => {
    const missing = await w.owner('/api/analytics/destinations', 'POST', { label: 'Nowhere', target: { kind: 'folder', path: '/no/such/folder/here', format: 'csv' } })
    expect(missing.status).toBe(404)
    expect(missing.body.error).toContain('not a folder')
    const dir = await tempDir('formrec-an-gone-')
    const d = await make(dir, 'csv')
    await rm(dir, { recursive: true })
    const out = await d.run()
    expect(out.result.ok).toBe(false)
    expect(out.result.error).toContain('does not exist')
    expect(out.destination.last).toMatchObject({ ok: false })
    expect(out.destination.lastOk).toBeNull()
  })
})

describe('the routes', () => {
  it('serves the documented schema and one table as a download with a since cursor', async () => {
    const schema = await w.owner('/api/analytics/schema')
    expect(schema.body.version).toBe(1)
    expect(schema.body.tables.find((t: { name: string }) => t.name === 'fact_downloads').key).toEqual(['event_id'])
    const csv = await fetch(`${w.base}/api/analytics/export?table=fact_cta_clicks&format=csv`, { headers: { Authorization: 'Bearer ' + 'a'.repeat(40) } })
    expect(csv.status).toBe(200)
    expect(csv.headers.get('content-type')).toContain('text/csv')
    expect(csv.headers.get('content-disposition')).toBe('attachment; filename="fact_cta_clicks.csv"')
    expect(csv.headers.get('x-formrec-rows')).toBe('1')
    expect(await csv.text()).toContain(',Book,2000,')
    const nd = await fetch(`${w.base}/api/analytics/export?table=fact_views&format=ndjson&since=2999-01-01T00:00:00.000Z`, { headers: { Authorization: 'Bearer ' + 'a'.repeat(40) } })
    expect(nd.headers.get('content-type')).toContain('application/x-ndjson')
    expect(await nd.text()).toBe('')
    expect((await w.owner('/api/analytics/export?table=nope')).status).toBe(404)
    expect((await fetch(`${w.base}/api/analytics`)).status).toBe(401)
  })

  it('keeps credentials write-only: they are accepted, saved 0600, and never returned', async () => {
    const made = await w.owner('/api/analytics/destinations', 'POST', {
      label: 'DB', target: { kind: 'postgres', host: 'db.example.com', database: 'a', user: 'u' }, secret: { password: 'hunter2-hunter2' },
    })
    expect(made.status).toBe(201)
    expect(made.body.secrets).toEqual({ password: true, key: false, passphrase: false })
    expect(made.body.target).toMatchObject({ kind: 'postgres', port: 5432, schema: 'formrec', tls: 'verify' })
    const all = await w.owner('/api/analytics')
    expect(JSON.stringify(all.body)).not.toContain('hunter2')
    const rotated = await w.owner(`/api/analytics/destinations/${made.body.id}/secret`, 'PUT', { password: 'another-secret-pw' })
    expect(rotated.status).toBe(200)
    expect(JSON.stringify(rotated.body)).not.toContain('another-secret-pw')
    const raw = await readFile(path.join(w.dataDir, 'analytics', 'secrets.json'), 'utf8')
    expect(raw).toContain('another-secret-pw')
    expect((await stat(path.join(w.dataDir, 'analytics', 'secrets.json'))).mode & 0o777).toBe(0o600)
    expect(await readFile(path.join(w.dataDir, 'analytics', 'settings.json'), 'utf8')).not.toContain('another-secret-pw')
    const bad = await w.owner('/api/analytics/destinations', 'POST', { label: 'Bad', target: { kind: 'postgres', host: 'bad host!', database: 'a', user: 'u' } })
    expect(bad.status).toBe(400)
    const patched = await w.owner(`/api/analytics/destinations/${made.body.id}`, 'PATCH', { schedule: 'hourly', enabled: false })
    expect(patched.body).toMatchObject({ schedule: 'hourly', enabled: false })
    expect((await w.owner(`/api/analytics/destinations/${made.body.id}`, 'DELETE')).body).toEqual({ removed: made.body.id })
    expect(await readFile(path.join(w.dataDir, 'analytics', 'secrets.json'), 'utf8')).not.toContain('another-secret-pw')
    expect((await w.owner(`/api/analytics/destinations/${made.body.id}/run`, 'POST', {})).status).toBe(404)
  })
})

describe('schedules', () => {
  const dest = (over: Partial<Destination>): Destination => ({ id: 'an-00000000', label: 'x', enabled: true, schedule: 'hourly', hour: 4, target: { kind: 'webhook' }, created: '2026-11-01T00:00:00.000Z', ...over })
  const at = (h: number, m = 0) => new Date(2026, 10, 10, h, m)

  it('manual never runs, stream always, hourly after an hour, daily once after its hour', () => {
    expect(isDue(dest({ schedule: 'manual' }), undefined, at(5))).toBe(false)
    expect(isDue(dest({ enabled: false, schedule: 'stream' }), undefined, at(5))).toBe(false)
    expect(isDue(dest({ schedule: 'stream' }), at(5).toISOString(), at(5, 1))).toBe(true)
    expect(isDue(dest({ schedule: 'hourly' }), at(5).toISOString(), at(5, 59))).toBe(false)
    expect(isDue(dest({ schedule: 'hourly' }), at(5).toISOString(), at(6))).toBe(true)
    expect(isDue(dest({ schedule: 'hourly' }), undefined, at(6))).toBe(true)
    expect(isDue(dest({ schedule: 'daily', hour: 4 }), undefined, at(3, 59))).toBe(false)
    expect(isDue(dest({ schedule: 'daily', hour: 4 }), undefined, at(4))).toBe(true)
    expect(isDue(dest({ schedule: 'daily', hour: 4 }), at(4, 10).toISOString(), at(23))).toBe(false)
    expect(isDue(dest({ schedule: 'daily', hour: 4 }), new Date(2026, 10, 9, 4, 10).toISOString(), at(4, 1))).toBe(true)
  })
})

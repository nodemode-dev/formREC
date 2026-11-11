/**
 * formrec_analytics_export as an agent sees it: a title, honest annotations, the schema, the destinations with their
 * last runs (never a secret), a run that sends what changed, and a one-time export of every table to a new folder.
 * It runs against the files of a real app's data folder, with the app's own process apart, as the MCP server does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Library } from '../src/store/library.js'
import { registerAnalyticsTool } from '../src/features/analytics/mcp.js'
import { FEATURES } from '../src/features/index.js'
import { tempDir } from './helpers.js'
import { startWorld, type World } from './analytics-world.js'

type Reply = { content: { type: string; text: string }[]; isError?: boolean }
let w: World
let client: Client
const REC = 'mc-2026-11-10-aaaaaa'

beforeAll(async () => {
  w = await startWorld()
  const shareId = await w.recording(REC, 'MCP tour')
  await w.visit(shareId, 'visit-mcmc-0001', [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'complete', atMs: 20_000, percent: 100 }])
  const server = new McpServer({ name: 'test', version: '1' })
  registerAnalyticsTool(server, { library: new Library(w.dataDir), dataDir: w.dataDir, playerBase: async () => undefined }, (d) => ({ library: d.library, dataDir: d.dataDir, now: () => new Date() }))
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
}, 60_000)
afterAll(async () => w?.close())

const call = async (args: Record<string, unknown>): Promise<{ text: string; json: any; isError?: boolean }> => {
  const r = (await client.callTool({ name: 'formrec_analytics_export', arguments: args })) as Reply
  const text = r.content[0]!.text
  let json: any
  try { json = JSON.parse(text) } catch { json = undefined }
  return { text, json, isError: r.isError }
}

describe('formrec_analytics_export', () => {
  it('is a feature tool with a title and annotations that say it writes where the person pointed it', async () => {
    expect(FEATURES.some((f) => f.id === 'analytics' && f.mcp)).toBe(true)
    const tool = (await client.listTools()).tools.find((t) => t.name === 'formrec_analytics_export')!
    expect(tool.title).toBe('Export viewing analytics')
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
    expect(tool.description).toContain('CSV or NDJSON')
  })

  it('answers the schema, the status without secrets, and runs a folder destination incrementally', async () => {
    const schema = await call({ action: 'schema' })
    expect(schema.json.version).toBe(1)
    expect(schema.json.tables.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['fact_views', 'dim_people']))
    const empty = await call({ action: 'run' })
    expect(empty.isError).toBe(true)
    expect(empty.text).toContain('no destination is set up')
    const dir = await tempDir('formrec-an-mcp-')
    const made = await w.owner('/api/analytics/destinations', 'POST', { label: 'Mcp files', target: { kind: 'folder', path: dir, format: 'csv' } })
    await w.owner('/api/analytics/destinations', 'POST', { label: 'DB', target: { kind: 'postgres', host: 'db.example.com', database: 'a', user: 'u' }, secret: { password: 'mcp-secret-pw' } })
    const status = await call({ action: 'status' })
    expect(status.json.destinations).toHaveLength(2)
    expect(status.text).not.toContain('mcp-secret-pw')
    const run = await call({ action: 'run', destination: made.body.id })
    expect(run.json.results[0]).toMatchObject({ ok: true, destination: made.body.id })
    expect(run.json.results[0].rows['fact_views']).toBe(1)
    expect((await readdir(dir)).some((n) => n.startsWith('fact_views-'))).toBe(true)
    const again = await call({ action: 'run', destination: made.body.id })
    expect(again.json.results[0]).toMatchObject({ ok: true, rows: {} })
    expect((await call({ action: 'run', destination: 'an-deadbeef' })).text).toContain('no destination an-deadbeef')
  })

  it('exports every table whole to a new folder inside the one given, as CSV or NDJSON', async () => {
    const dir = await tempDir('formrec-an-export-')
    const out = await call({ action: 'export', folder: dir, format: 'ndjson', tables: ['fact_views', 'dim_recordings'] })
    expect(out.isError).toBeUndefined()
    expect(path.dirname(out.json.folder)).toBe(dir)
    expect(path.basename(out.json.folder)).toMatch(/^formrec-analytics-\d{8}T\d{9}Z$/)
    const names = (await readdir(out.json.folder)).sort()
    expect(names).toHaveLength(3)
    expect(names[0]).toBe('dim_recordings.ndjson')
    expect(names[1]).toMatch(/^fact_views-\d{8}T\d{9}Z\.ndjson$/)
    expect(names[2]).toBe('schema.json')
    expect(out.json.rows).toEqual({ fact_views: 1, dim_recordings: 1 })
    const line = (await readFile(out.json.files.find((f: string) => f.includes('fact_views')), 'utf8')).trim()
    expect(JSON.parse(line)).toMatchObject({ recording_id: REC, view_id: 'visit-mcmc-0001', completed: true })
    expect((await call({ action: 'export' })).text).toContain('needs a folder')
    expect((await call({ action: 'export', folder: '/no/such/folder' })).isError).toBe(true)
  })
})

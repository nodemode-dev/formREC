/**
 * Search inside recordings across features and surfaces: a transcript saved by the transcripts feature is indexed by
 * the ai feature and answered with a citation at the right time (the real app, real routes, a real data folder); the
 * same answer through the MCP tools with timestamps; and the Anthropic provider getting the top chunks and its [n]
 * citations written as links that open the player at that time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { AiEngine, linkCitations } from '../src/features/ai/engine.js'
import { aiTools } from '../src/features/ai/index.js'
import { parseDeepLink } from '../src/features/documents/deeplink.js'
import { tempDir } from './helpers.js'

const TOKEN = 's'.repeat(40)
let app: App
let base: string
let dataDir: string

const VTT = [
  'WEBVTT', '',
  '00:00:03.000 --> 00:00:08.000', '<v Kim>Welcome to the weekly planning call.', '',
  '00:01:12.000 --> 00:01:19.000', '<v Kim>The release is planned for Friday afternoon if the tests stay green.', '',
  '00:02:05.000 --> 00:02:11.000', '<v Lee>Someone has to rotate the signing certificate before it expires.', '',
  '00:03:30.000 --> 00:03:36.000', '<v Lee>Lunch is on the second floor, soup and bread today.', '',
].join('\n')

beforeAll(async () => {
  dataDir = await tempDir('formrec-cross-')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await app.features.library.save({ formrec: 1, id: 'weekly', title: 'Weekly planning', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', durationMs: 300_000, chapters: [], tracks: [], pauses: [] } as never)
})
afterAll(async () => {
  await app?.close()
})

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => null) }
}

describe('a transcript saved by transcripts, asked about through ai', () => {
  it('is indexed and answered with a citation at the right time', async () => {
    expect((await call('/api/transcripts/weekly/import', 'POST', { text: VTT })).status).toBe(200)
    const answer = await call('/api/ai/ask', 'POST', { question: 'When are we shipping the new version?' })
    expect(answer.status).toBe(200)
    expect(answer.json.provider).toBe('local')
    expect(answer.json.mode).toBe('hybrid')
    expect(answer.json.citations[0]).toMatchObject({ n: 1, recordingId: 'weekly', atMs: 72_000, time: '1:12', label: 'Weekly planning, 1:12', speaker: 'Kim', link: 'formrec://f/weekly?t=72' })
    expect(parseDeepLink(answer.json.citations[0].link)).toMatchObject({ action: 'route', target: 'recording', id: 'weekly', atMs: 72_000 })
    expect(answer.json.answer).toContain('[1]')
    expect(answer.json.markdown).toContain('[Weekly planning, 1:12](formrec://f/weekly?t=72)')
    const files = await readdir(path.join(dataDir, 'ai', 'index'))
    expect(files.sort()).toEqual(['weekly.f32', 'weekly.json'])
  })

  it('serves the index status, a rebuild, search with filters, and refuses bad filters', async () => {
    const status = await call('/api/ai/index')
    expect(status.json).toMatchObject({ model: 'builtin:hash-512-v1', recordings: 1, pending: 0 })
    expect(status.json.chunks).toBe(status.json.embedded)
    const rebuilt = await call('/api/ai/index', 'POST', { rebuild: true })
    expect(rebuilt.json).toMatchObject({ recordings: 1, pending: 0 })
    const semantic = await call('/api/ai/semantic?q=who%20renews%20the%20security%20certificate&person=lee&from=2026-11-01&to=2026-11-30')
    expect(semantic.json).toMatchObject({ mode: 'hybrid', indexed: 1 })
    expect(semantic.json.hits[0]).toMatchObject({ recordingId: 'weekly', atMs: 125_000, endMs: expect.any(Number) })
    const kim = (await call('/api/ai/semantic?q=certificate&person=kim')).json.hits as { kind: string; speaker?: string }[]
    expect(kim.filter((h) => h.kind === 'transcript').every((h) => h.speaker === 'Kim')).toBe(true)
    expect((await call('/api/ai/search?q=soup&id=weekly')).json[0]).toMatchObject({ atMs: 210_000 })
    expect((await call('/api/ai/semantic?q=x&from=yesterday')).status).toBe(400)
    expect((await call('/api/ai/semantic?q=x&id=../../etc')).status).toBe(400)
    expect((await call('/api/ai/search?q=x&id=nope')).status).toBe(404)
  })

  it('stores the embedding settings and rejects an Ollama URL that is not on this computer', async () => {
    const bad = await call('/api/ai/settings', 'PUT', { embeddings: { provider: 'ollama', model: 'all-minilm', url: 'http://10.0.0.5:11434' } })
    expect(bad.status).toBe(400)
    const ok = await call('/api/ai/settings', 'PUT', { embeddings: { provider: 'openai', url: 'http://127.0.0.1:1', model: 'x' } })
    expect(ok.json.embeddings).toEqual({ provider: 'openai', url: 'http://127.0.0.1:1', model: 'x' })
    // The server named there is not running: search still answers, by keywords, and says why.
    const found = await call('/api/ai/semantic?q=soup%20and%20bread')
    expect(found.json.mode).toBe('keyword')
    expect(found.json.hits[0]).toMatchObject({ atMs: 210_000 })
    expect(found.json.warning).toMatch(/could not be reached|off for now/)
    await call('/api/ai/settings', 'PUT', { embeddings: { provider: 'builtin' } })
  })
})

describe('the MCP tools', () => {
  it('search and ask answer with timestamps and links, and take filters', async () => {
    const lib = new Library(dataDir)
    const server = new McpServer({ name: 't', version: '1' })
    aiTools(server, { library: lib, dataDir, playerBase: async () => undefined })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text
    const hits = JSON.parse(text(await client.callTool({ name: 'formrec_search', arguments: { query: 'rotate the signing certificate', person: 'Lee' } })))
    expect(hits[0]).toMatchObject({ recordingId: 'weekly', atMs: 125_000, time: '2:05', link: 'formrec://f/weekly?t=125', speaker: 'Lee' })
    const none = JSON.parse(text(await client.callTool({ name: 'formrec_search', arguments: { query: 'rotate the signing certificate', tag: 'nothing-has-this' } })))
    expect(none).toEqual([])
    const ask = JSON.parse(text(await client.callTool({ name: 'formrec_ask', arguments: { question: 'when does the release ship', id: 'weekly' } })))
    expect(ask.citations[0]).toMatchObject({ recordingId: 'weekly', atMs: 72_000, time: '1:12' })
    expect(ask.markdown).toContain('(formrec://f/weekly?t=72)')
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['formrec_search', 'formrec_ask']))
  })
})

describe('the Anthropic provider answers from the top chunks', () => {
  it('sends the chunks with their times and writes the [n] it cites as links to the moment', async () => {
    const lib = new Library(dataDir)
    const sent: string[] = []
    const fake = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'The release is planned for Friday afternoon [1].' }] }))
    }) as unknown as typeof fetch
    const engine = new AiEngine({ library: lib, dataDir, fetcher: fake })
    await engine.setSettings({ provider: 'anthropic', key: 'sk-ant-secret-0001' })
    const answer = await engine.ask('When are we shipping the new version?')
    expect(answer.provider).toBe('anthropic')
    expect(answer.citations.length).toBeGreaterThan(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('[1] Weekly planning at 1:12 (Kim): The release is planned for Friday afternoon')
    expect(answer.markdown).toBe('The release is planned for Friday afternoon [Weekly planning, 1:12](formrec://f/weekly?t=72).')
    expect(linkCitations('see [9]', answer.citations)).toBe('see [9]')
  })
})

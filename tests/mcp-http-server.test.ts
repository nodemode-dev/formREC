/**
 * `formrec mcp --http` (src/mcp/http.ts serveMcpHttp): the SDK's own StreamableHTTPClientTransport connects over a real
 * socket, lists the same tools as the stdio/in-memory server, calls a core tool and a feature tool on a real temp
 * library, and the session lifecycle (Mcp-Session-Id, SSE stream, DELETE, expiry) and the guards (401, 403, 421, 413)
 * hold. The tool-set builder (buildServer's ToolSet) is checked here too: it is what the relay will pass.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { stat, readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildServer, CORE_TOOLS } from '../src/mcp/server.js'
import { createMcpHttp, serveMcpHttp, type McpHttpServer } from '../src/mcp/http.js'
import { mcpToken, rotateMcpToken, mcpTokenFile } from '../src/mcp/token.js'
import { writeConsent } from '../src/mcp/consent.js'
import { remoteCaller } from '../src/window/bridge.js'
import { Library } from '../src/store/library.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const rec: Recording = {
  formrec: 1, id: 'tour-1', title: 'Tour', summary: 'First', source: 'agent', createdAt: '2026-11-09T00:00:00.000Z', mode: 'walkthrough',
  video: 'video.webm', tracks: [], pauses: [], durationMs: 2000,
  chapters: [{ stepId: 'one', title: 'One', say: 'Hi', startMs: 0, endMs: 2000, code: [] }],
}

type Text = { content: { type: string; text: string }[]; isError?: boolean }

async function stdioToolNames(library: Library): Promise<string[]> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  // As serveMcp builds it: stdio reaches the running app's window (window/bridge.ts remoteCaller).
  await buildServer({ library, window: remoteCaller(library.dataDir) }, '0.5.0').connect(a)
  const client = new Client({ name: 'stdio-side', version: '1' })
  await client.connect(b)
  const names = (await client.listTools()).tools.map((t) => t.name)
  await client.close()
  return names
}

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }
const ACCEPT = 'application/json, text/event-stream'

describe('formrec mcp --http', () => {
  let dataDir: string
  let library: Library
  let s: McpHttpServer
  let token: string
  let base: string

  beforeAll(async () => {
    dataDir = await tempDir()
    library = new Library(dataDir)
    await library.save(rec)
    s = await serveMcpHttp({ deps: { library, playerBase: async () => 'http://127.0.0.1:1/?token=t' }, version: '0.5.0', dataDir, port: 0 })
    token = s.token
    base = s.url
  })
  afterAll(async () => {
    await s.close()
  })

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(base, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${token}`, ...headers } })

  const connect = async (authorization = `Bearer ${token}`): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> => {
    const transport = new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { Authorization: authorization } } })
    const client = new Client({ name: 'http-side', version: '1' })
    await client.connect(transport)
    return { client, transport }
  }

  it('listens on loopback at /mcp and keeps its token private in the data folder', async () => {
    expect(new URL(base).hostname).toBe('127.0.0.1')
    expect(new URL(base).pathname).toBe('/mcp')
    const file = mcpTokenFile(dataDir)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    expect((await readFile(file, 'utf8')).trim()).toBe(token)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('serves exactly the tools stdio serves, in the same order, core tools first', async () => {
    const { client } = await connect()
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toEqual(await stdioToolNames(library))
    expect(names.slice(0, CORE_TOOLS.length)).toEqual([...CORE_TOOLS])
    expect(names.length).toBeGreaterThan(CORE_TOOLS.length)
    await client.close()
  })

  it('calls a core tool and a feature tool on the real library', async () => {
    const { client } = await connect()
    const list = (await client.callTool({ name: 'formrec_list', arguments: {} })) as Text & { structuredContent?: { total: number; recordings: { id: string }[] } }
    expect(list.isError).toBeFalsy()
    expect(list.structuredContent).toMatchObject({ total: 1, recordings: [{ id: 'tour-1' }] })
    const asked = (await client.callTool({ name: 'formrec_comment_add', arguments: { recordingId: 'tour-1', text: 'Hello over HTTP', atMs: 500 } })) as Text
    expect(asked.isError).toBe(true)
    expect(asked.content[0]!.text).toContain('no FormREC window is open to ask')
    await writeConsent(dataDir, { policy: 'allowed', agents: [] })
    const added = (await client.callTool({ name: 'formrec_comment_add', arguments: { recordingId: 'tour-1', text: 'Hello over HTTP', atMs: 500 } })) as Text
    expect(added.isError).toBeFalsy()
    const seen = (await client.callTool({ name: 'formrec_engagement', arguments: { recordingId: 'tour-1' } })) as Text
    expect(JSON.parse(seen.content[0]!.text)).toMatchObject({ comments: [{ text: 'Hello over HTTP' }] })
    await client.close()
  })

  it('has a session id, ends it with DELETE, and refuses the ended session', async () => {
    const { client, transport } = await connect()
    const id = transport.sessionId
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(s.mcp.sessions()).toBeGreaterThan(0)
    await client.listTools()
    await transport.terminateSession()
    const again = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'Mcp-Session-Id': id! })
    expect(again.status).toBe(404)
    await client.close()
  })

  it('opens the GET stream as SSE for server messages, once per session', async () => {
    const init = await post(INIT)
    expect(init.status).toBe(200)
    expect(init.headers.get('content-type')).toContain('text/event-stream')
    const id = init.headers.get('mcp-session-id')!
    expect(await init.text()).toContain('"serverInfo"')
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': id, 'mcp-protocol-version': '2025-03-26' })
    const abort = new AbortController()
    const stream = await fetch(base, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}`, 'Mcp-Session-Id': id, 'mcp-protocol-version': '2025-03-26' }, signal: abort.signal })
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const second = await fetch(base, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}`, 'Mcp-Session-Id': id, 'mcp-protocol-version': '2025-03-26' } })
    expect(second.status).toBe(409)
    abort.abort()
    const del = await fetch(base, { method: 'DELETE', headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': id, 'mcp-protocol-version': '2025-03-26' } })
    expect(del.status).toBe(200)
  })

  it('answers with one JSON body in JSON response mode', async () => {
    const json = await serveMcpHttp({ deps: { library }, version: '0.5.0', dataDir, port: 0, jsonResponse: true })
    try {
      const r = await fetch(json.url, { method: 'POST', body: JSON.stringify(INIT), headers: { 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${json.token}` } })
      expect(r.headers.get('content-type')).toContain('application/json')
      expect(((await r.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('formrec')
      const transport = new StreamableHTTPClientTransport(new URL(json.url), { requestInit: { headers: { Authorization: `Bearer ${json.token}` } } })
      const client = new Client({ name: 'json', version: '1' })
      await client.connect(transport)
      expect((await client.listTools()).tools.length).toBeGreaterThan(CORE_TOOLS.length)
      await client.close()
    } finally {
      await json.close()
    }
  })

  it('refuses a request with no token or a wrong one (401) and never reads one from the query', async () => {
    const none = await fetch(base, { method: 'POST', body: JSON.stringify(INIT), headers: { 'Content-Type': 'application/json', Accept: ACCEPT } })
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toContain('Bearer')
    expect((await post(INIT, { Authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await post(INIT, { Authorization: `Basic ${token}` })).status).toBe(401)
    const query = await fetch(`${base}?token=${token}`, { method: 'POST', body: JSON.stringify(INIT), headers: { 'Content-Type': 'application/json', Accept: ACCEPT } })
    expect(query.status).toBe(401)
    await expect(connect('Bearer nope')).rejects.toThrow()
  })

  it('refuses a browser origin (403), even with the right token', async () => {
    const r = await post(INIT, { Origin: 'https://evil.example' })
    expect(r.status).toBe(403)
    expect((await post(INIT, { Origin: 'http://127.0.0.1:8770' })).status).toBe(403)
    expect((await post(INIT, { Origin: 'null' })).status).toBe(403)
  })

  it('checks the Host header against loopback names (421)', async () => {
    const url = new URL(base)
    const raw = (host: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: url.port, path: '/mcp', method: 'POST', headers: { Host: host, 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${token}` } }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end(JSON.stringify(INIT))
      })
    expect(await raw('evil.example')).toBe(421)
    expect(await raw(`attacker.example:${url.port}`)).toBe(421)
    expect(await raw(`localhost:${url.port}`)).toBe(200)
    expect(await raw(`127.0.0.1:${url.port}`)).toBe(200)
  })

  it('answers /mcp only, and only GET, POST and DELETE', async () => {
    const other = await fetch(base.replace('/mcp', '/api/recordings'), { headers: { Authorization: `Bearer ${token}` } })
    expect(other.status).toBe(404)
    const put = await fetch(base, { method: 'PUT', headers: { Authorization: `Bearer ${token}` } })
    expect(put.status).toBe(405)
  })

  it('needs initialize first and refuses an unknown session id', async () => {
    expect((await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' })).status).toBe(400)
    expect((await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'Mcp-Session-Id': 'no-such-session' })).status).toBe(404)
    const bad = await fetch(base, { method: 'POST', body: '{not json', headers: { 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${token}` } })
    expect(bad.status).toBe(400)
  })

  it('caps the body size', async () => {
    const big = await fetch(base, { method: 'POST', body: JSON.stringify({ ...INIT, pad: 'x'.repeat(5 * 1024 * 1024) }), headers: { 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${token}` } })
    expect(big.status).toBe(413)
  })

  it('stops using a rotated token at once and accepts the new one', async () => {
    const { client } = await connect()
    const fresh = await rotateMcpToken(dataDir)
    expect(fresh).not.toBe(token)
    expect(await mcpToken(dataDir)).toBe(fresh)
    expect((await post({ jsonrpc: '2.0', id: 9, method: 'tools/list' })).status).toBe(401)
    await expect(client.listTools()).rejects.toThrow()
    token = fresh
    const next = await connect(`Bearer ${fresh}`)
    expect((await next.client.listTools()).tools.length).toBeGreaterThan(0)
    await next.client.close()
  })
})

describe('the handler on its own', () => {
  it('times out a body that never arrives (408), caps sessions (503) and expires idle ones', async () => {
    const library = new Library(await tempDir())
    const mcp = createMcpHttp({
      build: () => buildServer({ library }, '0.5.0'),
      tokens: async () => ['t'.repeat(40)],
      allowedOrigins: () => [],
      bodyTimeoutMs: 150,
      maxSessions: 1,
      idleMs: 1000,
    })
    const server = http.createServer((req, res) => void mcp.handle(req, res))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    const headers = { 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${'t'.repeat(40)}` }
    try {
      const stalled = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.write('{"jsonrpc"')
      })
      expect(stalled).toBe(408)
      const first = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers, body: JSON.stringify(INIT) })
      expect(first.status).toBe(200)
      await first.text()
      expect(mcp.sessions()).toBe(1)
      const second = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers, body: JSON.stringify(INIT) })
      expect(second.status).toBe(503)
      await expect.poll(() => mcp.sessions(), { timeout: 6000, interval: 200 }).toBe(0)
    } finally {
      await mcp.close()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('builds a server with a chosen tool set', async () => {
    const library = new Library(await tempDir())
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library }, '0.5.0', { core: ['formrec_list', 'formrec_get'], features: ['engage'] }).connect(a)
    const client = new Client({ name: 'subset', version: '1' })
    await client.connect(b)
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names.slice(0, 2)).toEqual(['formrec_list', 'formrec_get'])
    expect(names).toContain('formrec_comment_add')
    expect(names).not.toContain('formrec_record')
    expect(names).not.toContain('formrec_delete')
    expect(names.every((n) => n.startsWith('formrec_'))).toBe(true)
    await client.close()
  })
})

/**
 * /mcp inside the app server (formrec serve, the desktop app): the same endpoint on the main loopback server, with the
 * MCP token (never the run's token, which would skip the person's consent), the app's own origin allowed and every other origin refused, the Host check shared with
 * the rest of the server, and Settings > Agents' API (endpoint, token, Rotate, Connect over HTTP) that crosses into
 * the agents install writers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp, type App } from '../src/app.js'
import { CORE_TOOLS } from '../src/mcp/server.js'
import { WINDOW_HEADER } from '../src/server/window-key.js'
import { NO_WINDOW, tempDir } from './helpers.js'

const RUN = 'r'.repeat(40)
const WINDOW = 'w'.repeat(43)
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }
const ACCEPT = 'application/json, text/event-stream'

describe('/mcp inside the app', () => {
  let app: App
  let base: string
  let home: string
  let dataDir: string

  beforeAll(async () => {
    home = await tempDir()
    process.env.FORMREC_AGENTS_HOME = home
    dataDir = await tempDir()
    app = createApp({ dataDir, token: RUN, windowKey: WINDOW, guestPort: 0 })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    delete process.env.FORMREC_AGENTS_HOME
    await app.close()
  })

  const api = async (p: string, init: RequestInit = {}) =>
    fetch(`${base}${p}`, { ...init, headers: { Authorization: `Bearer ${RUN}`, [WINDOW_HEADER]: WINDOW, 'Content-Type': 'application/json', ...init.headers } })
  const endpoint = async (): Promise<{ url: string; token: string }> => ((await (await api('/api/agents')).json()) as { http: { url: string; token: string } }).http
  const raw = (token: string | undefined, headers: Record<string, string> = {}) =>
    fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify(INIT), headers: { 'Content-Type': 'application/json', Accept: ACCEPT, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } })

  it('connects with the MCP token and lists the core and the feature tools', async () => {
    const { url, token } = await endpoint()
    expect(url).toBe(`${base}/mcp`)
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
    const client = new Client({ name: 'app-http', version: '1' })
    await client.connect(transport)
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names.slice(0, CORE_TOOLS.length)).toEqual([...CORE_TOOLS])
    expect(names).toContain('formrec_comment_add')
    const listed = (await client.callTool({ name: 'formrec_list', arguments: {} })) as { isError?: boolean }
    expect(listed.isError).toBeFalsy()
    await client.close()
  })

  it('refuses the run token, a missing one and a wrong one', async () => {
    expect((await raw(RUN)).status).toBe(401)
    expect((await raw(undefined)).status).toBe(401)
    expect((await raw('x'.repeat(43))).status).toBe(401)
  })

  it('allows the app\'s own origin and refuses every other', async () => {
    const own = base
    const { token } = await endpoint()
    expect((await raw(token, { Origin: own })).status).toBe(200)
    expect((await raw(token, { Origin: own.replace('127.0.0.1', 'localhost') })).status).toBe(200)
    expect((await raw(token, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await raw(token, { Origin: 'http://127.0.0.1:9' })).status).toBe(403)
  })

  it('shares the server\'s loopback Host check', async () => {
    const res = await new Promise<number>((resolve, reject) => {
      import('node:http').then(({ default: http }) => {
        const port = new URL(base).port
        const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: 'rebind.example', 'Content-Type': 'application/json', Accept: ACCEPT, Authorization: `Bearer ${RUN}` } }, (r) => {
          r.resume()
          resolve(r.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end(JSON.stringify(INIT))
      }, reject)
    })
    expect(res).toBe(421)
  })

  it('leaves the API and the client alone', async () => {
    expect((await fetch(`${base}/api/agents`)).status).toBe(401)
    expect((await fetch(`${base}/mcp/extra`, { headers: { Authorization: `Bearer ${RUN}` } })).status).toBe(404)
    expect((await fetch(`${base}/`)).status).toBe(200)
  })

  it('rotates the token from Settings: the old one stops, the new one works', async () => {
    const before = await endpoint()
    const rotated = (await (await api('/api/agents/mcp-token/rotate', { method: 'POST', body: '{}' })).json()) as { http: { token: string } }
    expect(rotated.http.token).not.toBe(before.token)
    expect((await raw(before.token)).status).toBe(401)
    expect((await raw(rotated.http.token)).status).toBe(200)
    expect(readFileSync(path.join(dataDir, 'mcp', 'token'), 'utf8').trim()).toBe(rotated.http.token)
    expect((await fetch(`${base}/api/agents/mcp-token/rotate`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/api/agents/mcp-token/rotate`, { method: 'POST', headers: { Authorization: `Bearer ${RUN}`, [WINDOW_HEADER]: NO_WINDOW } })).status).toBe(403)
  })

  it('Connect over HTTP writes the client\'s config, and that token then works against /mcp', async () => {
    const r = await api('/api/agents/install', { method: 'POST', body: JSON.stringify({ client: 'cursor', transport: 'http' }) })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { said: string[]; clients: { id: string; http?: { state: string } }[] }
    expect(body.said[0]).toContain('Cursor (HTTP)')
    expect(body.clients.find((c) => c.id === 'cursor')?.http?.state).toBe('connected')
    expect(body.clients.find((c) => c.id === 'desktop')?.http).toBeUndefined()
    const written = JSON.parse(readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: { formrec: { url: string; headers: { Authorization: string } } } }
    expect(written.mcpServers.formrec.url).toBe(`${base}/mcp`)
    const transport = new StreamableHTTPClientTransport(new URL(written.mcpServers.formrec.url), { requestInit: { headers: written.mcpServers.formrec.headers } })
    const client = new Client({ name: 'from-config', version: '1' })
    await client.connect(transport)
    expect((await client.listTools()).tools.length).toBeGreaterThan(CORE_TOOLS.length)
    await client.close()
    // A rotation makes the written entry stale: Settings shows it as set to something else.
    await api('/api/agents/mcp-token/rotate', { method: 'POST', body: '{}' })
    const after = (await (await api('/api/agents')).json()) as { clients: { id: string; http?: { state: string } }[] }
    expect(after.clients.find((c) => c.id === 'cursor')?.http?.state).toBe('different')
  })

  it('refuses HTTP for Claude Desktop and writes nothing for it', async () => {
    const r = await api('/api/agents/install', { method: 'POST', body: JSON.stringify({ client: 'desktop', transport: 'http' }) })
    expect(r.status).toBe(400)
    expect(existsSync(path.join(home, '.config', 'Claude'))).toBe(false)
  })
})

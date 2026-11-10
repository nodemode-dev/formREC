/**
 * The agents install writers for the HTTP transport (src/agents/clients.ts, `formrec agents install --http`), crossing
 * into the MCP server: each client's config has the exact shape its own documentation gives, keeps other servers,
 * is backed up, is private, replaces a stdio entry, and the token it holds really opens a live endpoint.
 *   Claude Code https://code.claude.com/docs/en/mcp   Codex https://learn.chatgpt.com/docs/extend/mcp
 *   Cursor https://cursor.com/docs/context/mcp        VS Code https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  codexHttpBlock, codexToml, cursorJson, httpSnippet, httpState, installClient, installHttpClient, runAgents, serverEntry, vscodeConfig,
  clientStatus, type Env, type HttpEndpoint,
} from '../src/agents/index.js'
import { serveMcpHttp, type McpHttpServer } from '../src/mcp/http.js'
import { CORE_TOOLS } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const ep: HttpEndpoint = { url: 'http://127.0.0.1:8775/mcp', token: 'T'.repeat(43) }
const envOf = (home: string): Env => ({ home, platform: 'linux', env: {} })
const modeOf = (file: string): number => statSync(file).mode & 0o777

describe('install over HTTP', () => {
  it('writes Cursor { url, headers } and VS Code { type: http, url, headers }, keeping other servers', async () => {
    const home = await tempDir()
    const e = envOf(home)
    mkdirSync(path.dirname(cursorJson(e)), { recursive: true })
    writeFileSync(cursorJson(e), JSON.stringify({ mcpServers: { other: { command: 'x' }, formrec: { command: 'old', args: [] } } }))
    const said = installHttpClient('cursor', { ep, e })
    expect(said[0]).toBe('Cursor (HTTP):')
    expect(said.some((l) => l.includes('backup'))).toBe(true)
    expect(JSON.parse(readFileSync(cursorJson(e), 'utf8'))).toEqual({
      mcpServers: { other: { command: 'x' }, formrec: { url: ep.url, headers: { Authorization: `Bearer ${ep.token}` } } },
    })
    expect(modeOf(cursorJson(e))).toBe(0o600)
    installHttpClient('vscode', { ep, e })
    expect(JSON.parse(readFileSync(vscodeConfig(home, 'linux', {}), 'utf8'))).toEqual({
      servers: { formrec: { type: 'http', url: ep.url, headers: { Authorization: `Bearer ${ep.token}` } } },
    })
    expect(installHttpClient('cursor', { ep, e })[1]).toContain('already in')
    expect(httpState('cursor', ep, e)).toBe('connected')
    expect(httpState('cursor', { ...ep, token: 'U'.repeat(43) }, e)).toBe('different')
  })

  it('writes Codex [mcp_servers.formrec] url and http_headers, replacing the stdio block and keeping the rest', async () => {
    const home = await tempDir()
    const e = envOf(home)
    const stdio = serverEntry({ root: ROOT, preferDesktop: false, e })
    installClient('codex', { root: ROOT, entry: stdio, e, skills: false })
    const file = codexToml(e)
    writeFileSync(file, `model = "x"\n\n${readFileSync(file, 'utf8')}\n[mcp_servers.other]\ncommand = "y"\n`)
    installHttpClient('codex', { ep, e })
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('model = "x"')
    expect(text).toContain('[mcp_servers.other]\ncommand = "y"')
    expect(text).toContain(`[mcp_servers.formrec]\nurl = "${ep.url}"\nhttp_headers = { "Authorization" = "Bearer ${ep.token}" }`)
    expect(text).not.toContain('args = [')
    expect(text.match(/\[mcp_servers\.formrec\]/g)).toHaveLength(1)
    expect(httpState('codex', ep, e)).toBe('connected')
    expect(installHttpClient('codex', { ep, e })[1]).toContain('already in')
    expect(modeOf(file)).toBe(0o600)
    expect(text).toContain(codexHttpBlock(ep).trim())
  })

  it('runs `claude mcp add --transport http` with the Authorization header, and prints the line when claude is absent', async () => {
    const home = await tempDir()
    const bin = path.join(await tempDir(), 'claude')
    const log = path.join(home, 'calls.log')
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`)
    chmodSync(bin, 0o755)
    const said = installHttpClient('claude', { ep, e: envOf(home), claudeBin: bin })
    expect(said.join('\n')).toContain('--transport http formrec http://127.0.0.1:8775/mcp')
    expect(said.join('\n')).not.toContain(ep.token)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'mcp remove formrec --scope user',
      `mcp add --scope user --transport http formrec ${ep.url} --header Authorization: Bearer ${ep.token}`,
    ])
    const none = installHttpClient('claude', { ep, e: envOf(home), claudeBin: null })
    expect(none.join('\n')).toContain(`claude mcp add --scope user --transport http formrec http://127.0.0.1:8775/mcp --header 'Authorization: Bearer ${ep.token}'`)
    writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { formrec: { type: 'http', url: ep.url, headers: { Authorization: `Bearer ${ep.token}` } } } }))
    expect(httpState('claude', ep, envOf(home))).toBe('connected')
    expect(installHttpClient('claude', { ep, e: envOf(home), claudeBin: bin })[1]).toContain('already set over HTTP')
  })

  it('--dry-run changes nothing, and Claude Desktop is not an HTTP client', async () => {
    const home = await tempDir()
    installHttpClient('cursor', { ep, e: envOf(home), dry: true })
    installHttpClient('codex', { ep, e: envOf(home), dry: true })
    expect(existsSync(path.join(home, '.cursor'))).toBe(false)
    expect(existsSync(path.join(home, '.codex'))).toBe(false)
    const lines: string[] = []
    expect(await runAgents(['install', 'desktop', '--http'], { e: envOf(home), root: ROOT, log: (l) => lines.push(l) })).toBe(2)
    expect(lines[0]).toContain('desktop cannot connect over HTTP')
  })

  it('gives each client the paste text its docs show', () => {
    expect(httpSnippet('cursor', ep)).toContain('"mcpServers"')
    expect(httpSnippet('vscode', ep)).toContain('"type": "http"')
    expect(httpSnippet('codex', ep)).toContain('http_headers')
    expect(httpSnippet('claude', ep, 'win32')).toContain('--header "Authorization: Bearer ')
    const entry = serverEntry({ root: ROOT, preferDesktop: false })
    const rows = clientStatus(entry, envOf('/nonexistent-home'), () => undefined, ep)
    expect(rows.map((r) => [r.id, r.http !== undefined])).toEqual([['claude', true], ['codex', true], ['cursor', true], ['desktop', false], ['vscode', true]])
  })
})

describe('formrec agents install --http against a live endpoint', () => {
  let s: McpHttpServer
  let dataDir: string
  const saved = { data: process.env.FORMREC_DATA }
  beforeAll(async () => {
    dataDir = await tempDir()
    process.env.FORMREC_DATA = dataDir
    s = await serveMcpHttp({ deps: { library: new Library(dataDir) }, version: '0.5.0', dataDir, port: 0 })
  })
  afterAll(async () => {
    if (saved.data === undefined) delete process.env.FORMREC_DATA
    else process.env.FORMREC_DATA = saved.data
    await s.close()
  })

  it('writes the url and the data folder\'s MCP token, which then connect', async () => {
    const home = await tempDir()
    const lines: string[] = []
    const code = await runAgents(['install', 'cursor', 'vscode', '--http', '--url', s.url], { e: envOf(home), root: ROOT, log: (l) => lines.push(l) })
    expect(code).toBe(0)
    expect(readdirSync(path.join(home, '.cursor'))).toContain('mcp.json')
    const entry = (JSON.parse(readFileSync(cursorJson(envOf(home)), 'utf8')) as { mcpServers: { formrec: { url: string; headers: Record<string, string> } } }).mcpServers.formrec
    expect(entry.url).toBe(s.url)
    expect(entry.headers.Authorization).toBe(`Bearer ${s.token}`)
    const transport = new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } })
    const client = new Client({ name: 'from-install', version: '1' })
    await client.connect(transport)
    expect((await client.listTools()).tools.map((t) => t.name).slice(0, CORE_TOOLS.length)).toEqual([...CORE_TOOLS])
    await client.close()
  })
})

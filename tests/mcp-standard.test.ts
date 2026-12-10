/**
 * The MCP hardening standard: the window's key, the agents' key, consent per call and per tool, granted folders for
 * the library's import and export, and the tool contract (four hints, a title, strict arguments). A real app on a temp
 * data folder for the routes, the consent broker and the path helper on their own, and the MCP SDK's client in memory.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp, type App } from '../src/app.js'
import { CONSENT_SECONDS, ConsentBroker, describeArgs, readConsent, writeConsent, type ConsentEvent, type ConsentQuestion } from '../src/mcp/consent.js'
import { checkTool, strictInput, ToolContractError } from '../src/mcp/contract.js'
import { buildServer, INSTRUCTIONS } from '../src/mcp/server.js'
import { mcpToken } from '../src/mcp/token.js'
import { AgentPathError, grantedPath } from '../src/features/library/agent-paths.js'
import { WINDOW_HEADER } from '../src/server/window-key.js'
import type { Recording } from '../src/model/recording.js'
import { Library } from '../src/store/library.js'
import { NO_WINDOW, tempDir } from './helpers.js'

const RUN = 'r'.repeat(40)
const WINDOW = 'w'.repeat(43)
const text = (r: unknown): string => ((r as { content: { text: string }[] }).content[0]?.text ?? '')

describe('the window key and the agents\' key', () => {
  let app: App
  let base: string
  let dataDir: string
  let agentKey: string

  beforeAll(async () => {
    dataDir = await tempDir('formrec-standard-')
    app = createApp({ dataDir, token: RUN, windowKey: WINDOW, guestPort: 0 })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    agentKey = await mcpToken(dataDir)
  })
  afterAll(async () => { await app.close() })

  const send = (p: string, method: string, token: string, window?: string, body?: unknown) =>
    fetch(`${base}${p}`, {
      method,
      // No window argument: a request that is not the window's (NO_WINDOW, tests/setup-window.ts).
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', [WINDOW_HEADER]: window ?? NO_WINDOW },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  it('answers consent and changes the policy only for the window: the run token alone is refused', async () => {
    expect((await send('/api/mcp/consent/policy', 'POST', RUN, undefined, { policy: 'allowed' })).status).toBe(403)
    expect((await send('/api/mcp/consent/policy', 'POST', RUN, 'x'.repeat(43), { policy: 'allowed' })).status).toBe(403)
    expect((await readConsent(dataDir)).policy).toBe('ask')
    expect((await send('/api/mcp/consent/answer', 'POST', RUN, undefined, { id: 'x', choice: 'always' })).status).toBe(403)
    expect((await send('/api/mcp/consent/forget', 'POST', RUN, undefined, {})).status).toBe(403)
    const ok = await send('/api/mcp/consent/policy', 'POST', RUN, WINDOW, { policy: 'blocked' })
    expect(ok.status).toBe(200)
    expect((await readConsent(dataDir)).policy).toBe('blocked')
    await send('/api/mcp/consent/policy', 'POST', RUN, WINDOW, { policy: 'ask' })
  })

  it('keeps the window\'s event stream and command results to the window', async () => {
    expect((await send('/api/window/result', 'POST', RUN, undefined, { id: 'x' })).status).toBe(403)
    expect((await send('/api/window/focus', 'POST', RUN, undefined, { windowId: 'x' })).status).toBe(403)
    const stream = await fetch(`${base}/api/window/stream?token=${RUN}`, { headers: { [WINDOW_HEADER]: NO_WINDOW } })
    expect(stream.status).toBe(403)
    await stream.body?.cancel()
  })

  it('keeps Settings, Agents changes to the window', async () => {
    expect((await send('/api/agents/mcp-token/rotate', 'POST', RUN, undefined, {})).status).toBe(403)
    expect((await send('/api/agents/player-links/rotate', 'POST', RUN, undefined, {})).status).toBe(403)
    expect((await send('/api/agents/mcp-token/rotate', 'POST', RUN, WINDOW, {})).status).toBe(200)
    agentKey = await mcpToken(dataDir)
  })

  it('refuses the run token on /mcp, and takes the agents\' key there', async () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }
    const post = (token: string) => fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify(init), headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` } })
    expect((await post(RUN)).status).toBe(401)
    expect((await post(agentKey)).status).toBe(200)
  })

  it('lets the agents\' key reach only the few REST routes an agent process needs', async () => {
    expect((await send('/api/info', 'GET', agentKey)).status).toBe(200)
    expect((await send('/api/window/commands', 'GET', agentKey)).status).not.toBe(401)
    expect((await send('/api/recordings', 'GET', agentKey)).status).toBe(401)
    expect((await send('/api/agents', 'GET', agentKey)).status).toBe(401)
    expect((await send('/api/mcp/consent/policy', 'POST', agentKey, undefined, { policy: 'allowed' })).status).toBe(401)
  })

  it('asks before an outside agent changes anything, and with no window open the change is refused', async () => {
    const client = new Client({ name: 'outside', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${agentKey}` } } }))
    try {
      expect(client.getInstructions()).toBe(INSTRUCTIONS)
      const refused = await client.callTool({ name: 'formrec_folder_create', arguments: { name: 'From outside' } })
      expect((refused as { isError?: boolean }).isError).toBe(true)
      expect(text(refused)).toContain('no FormREC window is open to ask')
      expect((await client.callTool({ name: 'formrec_list', arguments: {} }) as { isError?: boolean }).isError).toBeFalsy()
    } finally {
      await client.close()
    }
  })

  it('refuses library import and export paths outside the granted folders, and never overwrites', async () => {
    await writeConsent(dataDir, { policy: 'allowed', tools: [] })
    const client = new Client({ name: 'paths', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${agentKey}` } } }))
    try {
      const out = await client.callTool({ name: 'formrec_library_export', arguments: { dest: '/etc' } })
      expect((out as { isError?: boolean }).isError).toBe(true)
      expect(text(out)).toContain('outside them')
      const imp = await client.callTool({ name: 'formrec_library_import', arguments: { path: '/etc/hosts' } })
      expect((imp as { isError?: boolean }).isError).toBe(true)
      const own = await client.callTool({ name: 'formrec_library_export', arguments: { dest: dataDir } })
      expect(text(own)).toContain('data folder')
      await app.features.library.save({
        formrec: 1, id: 'kept', title: 'Kept', summary: '', source: 'agent', createdAt: '2026-12-01T00:00:00.000Z', video: 'video.webm', durationMs: 1000,
        chapters: [{ stepId: 'a', title: 'A', say: '', startMs: 0, endMs: 1000, code: [] }],
      } as Recording)
      const dest = await tempDir('formrec-standard-export-')
      const first = await client.callTool({ name: 'formrec_library_export', arguments: { dest } })
      expect((first as { isError?: boolean }).isError).toBeFalsy()
      const made = await readdir(dest)
      expect(made.length).toBeGreaterThan(0)
      const again = await client.callTool({ name: 'formrec_library_export', arguments: { dest } })
      expect((again as { isError?: boolean }).isError).toBe(true)
      expect(await readdir(dest)).toEqual(made)
    } finally {
      await client.close()
      await writeConsent(dataDir, { policy: 'ask', tools: [] })
    }
  })
})

describe('consent per call and per tool', () => {
  const question = (broker: ConsentBroker): Promise<ConsentQuestion> =>
    new Promise((resolve) => {
      const stop = broker.watch((e: ConsentEvent) => { if (e.type === 'add') { stop(); resolve(e.question) } })
    })

  it('refuses at once with no window open, and waits 90 seconds at most', async () => {
    const broker = new ConsentBroker(await tempDir())
    expect(await broker.gate(async () => true)({ agent: 'x', tool: 'formrec_rename' })).toContain('no FormREC window is open to ask')
    expect(CONSENT_SECONDS).toBe(90)
  })

  it('shows the arguments, and "always" covers that one tool only, whatever name the agent gives', async () => {
    const dataDir = await tempDir()
    const broker = new ConsentBroker(dataDir)
    const keep = broker.watch(() => undefined)
    const gate = broker.gate(async () => true)
    const asked = question(broker)
    const first = gate({ agent: 'Claude Code', tool: 'formrec_rename', args: { id: 'tour', title: 'New name' } })
    const q = await asked
    expect(q.notes).toContain('Arguments the agent sent:')
    expect(q.notes).toContain('title: New name')
    expect(q.offers).toEqual(['deny', 'once', 'always'])
    expect(Math.abs(q.expires - Date.now() - CONSENT_SECONDS * 1000)).toBeLessThan(5000)
    await broker.answer(q.id, 'always')
    expect(await first).toBeUndefined()
    expect((await readConsent(dataDir)).tools).toEqual(['formrec_rename'])
    expect(await gate({ agent: 'Something else', tool: 'formrec_rename' })).toBeUndefined()
    const other = question(broker)
    const second = gate({ agent: 'Claude Code', tool: 'formrec_delete' })
    await broker.answer((await other).id, 'deny')
    expect(await second).toContain('declined')
    keep()
  })

  it('offers no "always" for a window command, and stores nothing when answered', async () => {
    const dataDir = await tempDir()
    const broker = new ConsentBroker(dataDir)
    const keep = broker.watch(() => undefined)
    const asked = question(broker)
    const verdict = broker.ask({ agent: 'x', tool: 'formrec_window_command_run', always: false })
    const q = await asked
    expect(q.offers).toEqual(['deny', 'once'])
    await broker.answer(q.id, 'always')
    expect(await verdict).toBe('allow')
    expect((await readConsent(dataDir)).tools).toEqual([])
    keep()
  })

  it('drops the old per-agent lists, so no self-reported name is trusted', async () => {
    const dataDir = await tempDir()
    await mkdir(path.join(dataDir, 'mcp'), { recursive: true })
    await writeFile(path.join(dataDir, 'mcp', 'consent.json'), JSON.stringify({ policy: 'ask', agents: ['Claude Code'] }))
    expect(await readConsent(dataDir)).toEqual({ policy: 'ask', tools: [] })
  })

  it('asks about a background job as the tool it runs, and an unknown tool as the job tool', async () => {
    const asked: string[] = []
    const [a, b] = InMemoryTransport.createLinkedPair()
    const window = { commands: async () => [], run: async () => ({}), changed: () => undefined }
    await buildServer({ library: new Library(await tempDir()), window }, '0.0.0-test', {}, async (call) => { asked.push(call.tool); return 'declined in the test' }).connect(a)
    const client = new Client({ name: 'jobs', version: '1' })
    await client.connect(b)
    const r = await client.callTool({ name: 'formrec_job_start', arguments: { tool: 'formrec_rename', args: { id: 'x', title: 'y' } } })
    expect((r as { isError?: boolean }).isError).toBe(true)
    await client.callTool({ name: 'formrec_job_start', arguments: { tool: 'not_a_tool' } })
    const read = await client.callTool({ name: 'formrec_job_start', arguments: { tool: 'formrec_list' } })
    expect((read as { isError?: boolean }).isError).toBeFalsy()
    expect(asked).toEqual(['formrec_rename', 'formrec_job_start'])
    await client.close()
  })

  it('cuts long values and keeps the line count bounded', () => {
    const lines = describeArgs({ note: 'a'.repeat(5000), ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])) })
    expect(lines.length).toBeLessThanOrEqual(14)
    expect(lines.join('\n')).toContain('more characters not shown')
  })
})

describe('granted folders', () => {
  it('reaches only the granted roots, by real path, outside the data folder and hidden folders', async () => {
    const root = await tempDir('formrec-granted-')
    const dataDir = path.join(root, 'data')
    await mkdir(path.join(root, 'videos'), { recursive: true })
    await mkdir(path.join(root, '.ssh'), { recursive: true })
    await mkdir(dataDir, { recursive: true })
    expect(await grantedPath(path.join(root, 'videos'), dataDir, [root])).toContain('videos')
    await expect(grantedPath('/etc', dataDir, [root])).rejects.toBeInstanceOf(AgentPathError)
    await expect(grantedPath('videos', dataDir, [root])).rejects.toThrow('absolute path')
    await expect(grantedPath(path.join(root, '.ssh'), dataDir, [root])).rejects.toThrow('hidden')
    await expect(grantedPath(dataDir, dataDir, [root])).rejects.toThrow('data folder')
    await expect(grantedPath(root, dataDir, [root], true)).rejects.toThrow('data folder')
    expect(await grantedPath(root, dataDir, [root], false)).toBeTruthy()
  })
})

describe('the tool contract', () => {
  const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

  it('refuses a tool without a title, without all four hints, or read only and destructive at once', () => {
    expect(() => checkTool('t', { title: 'T', annotations: hints })).not.toThrow()
    expect(() => checkTool('t', { annotations: hints })).toThrow(ToolContractError)
    expect(() => checkTool('t', { title: 'T', annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } })).toThrow('idempotentHint')
    expect(() => checkTool('t', { title: 'T', annotations: { ...hints, destructiveHint: true } })).toThrow(ToolContractError)
  })

  it('makes arguments strict, and an unknown one names what the tool takes', () => {
    const schema = strictInput('formrec_x', { id: z.string(), title: z.string().optional() })!
    const bad = schema.safeParse({ id: 'a', titel: 'b' })
    expect(bad.success).toBe(false)
    expect(JSON.stringify(bad.error?.issues)).toContain('unknown argument titel')
    expect(JSON.stringify(bad.error?.issues)).toContain('id, title')
  })

  it('declares every hint, a title and closed arguments on every tool the server lists', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library: new Library(await tempDir()) }, '0.0.0-test').connect(a)
    const client = new Client({ name: 'contract', version: '1' })
    await client.connect(b)
    const { tools } = await client.listTools()
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy()
      for (const h of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) expect(typeof t.annotations?.[h], `${t.name} ${h}`).toBe('boolean')
      expect(t.inputSchema.additionalProperties, t.name).toBe(false)
    }
    const wrong = await client.callTool({ name: 'formrec_list', arguments: { colour: 'red' } })
    expect((wrong as { isError?: boolean }).isError).toBe(true)
    expect(text(wrong)).toContain('unknown argument colour')
    await client.close()
  })
})

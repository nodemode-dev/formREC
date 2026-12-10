/**
 * formrec_tunnel { action: status | start | stop } as an agent sees it: a title, truthful annotations and an output
 * schema, structured output equal to the text, status from the files when the app is not running, and start and stop
 * through the running app (a published server with the run's token), with the share links changing with it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApp, type App } from '../src/app.js'
import { loadToken } from '../src/server/token.js'
import { publishServer } from '../src/store/server-file.js'
import { Library } from '../src/store/library.js'
import { registerTunnelTool, tunnelTool } from '../src/features/tunnel/mcp.js'
import { writeConsent } from '../src/mcp/consent.js'
import { tempDir } from './helpers.js'
import { writeFakeCloudflared } from './tunnel-fake.js'

type Reply = { content: { type: string; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }
let data: string
let app: App | undefined
let unpublish: (() => void) | undefined

async function connect(dataDir: string): Promise<Client> {
  const server = new McpServer({ name: 'test', version: '1' })
  registerTunnelTool(server, { library: new Library(dataDir), dataDir, playerBase: async () => undefined })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
  return client
}

beforeEach(async () => {
  data = await tempDir('formrec-tunnel-mcp-')
  process.env['FAKE_CF_DIR'] = await tempDir('formrec-tunnel-fake-')
  process.env['FORMREC_TUNNEL_PORT'] = '0'
  await writeFakeCloudflared(path.join(data, 'bin'))
})
afterEach(async () => {
  unpublish?.()
  unpublish = undefined
  await app?.close()
  app = undefined
  delete process.env['FORMREC_TUNNEL_PORT']
})

async function runApp(): Promise<void> {
  const token = await loadToken(data)
  // The owner allowed outside agents (Settings, Agents): no window is open to ask here. Asking is mcp-standard-app's.
  await writeConsent(data, { policy: 'allowed', tools: [] })
  app = createApp({ dataDir: data, token, webDir: path.resolve('dist/web') })
  await new Promise<void>((r) => app!.server.listen(0, '127.0.0.1', r))
  unpublish = await publishServer(data, { port: (app.server.address() as AddressInfo).port, pid: process.pid, desktop: false, version: '0.0.0', started: new Date().toISOString() })
}

describe('formrec_tunnel', () => {
  it('has a title, annotations and an output schema, and answers structured output equal to its text', async () => {
    const client = await connect(data)
    const tool = (await client.listTools()).tools.find((t) => t.name === 'formrec_tunnel')!
    expect(tool.title).toBe('Public link through a tunnel')
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true })
    expect(Object.keys(tool.outputSchema!.properties as object)).toEqual(expect.arrayContaining(['app', 'state', 'provider', 'url', 'linkChanges', 'note']))
    expect((tool.inputSchema.properties as any).action.enum).toEqual(['status', 'start', 'stop'])
    const r = (await client.callTool({ name: 'formrec_tunnel', arguments: { action: 'status' } })) as Reply
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent).toEqual(JSON.parse(r.content[0]!.text))
    expect(r.structuredContent).toMatchObject({ app: false, state: 'off', provider: 'quick', linkChanges: true })
  })

  it('without the app: status reads the files, start and stop say the app must run', async () => {
    expect(await tunnelTool(data, { action: 'start' })).toMatchObject({ app: false, state: 'off', note: expect.stringContaining('not running') })
    expect(await tunnelTool(data, { action: 'stop' })).toMatchObject({ app: false })
  })

  it('with the app: start waits for the address, status repeats it, stop turns it off', async () => {
    await runApp()
    const client = await connect(data)
    const call = async (action: string) => ((await client.callTool({ name: 'formrec_tunnel', arguments: { action } })) as Reply).structuredContent!
    const started = await call('start')
    expect(started).toMatchObject({ app: true, state: 'running', provider: 'quick', url: 'https://fake-1.trycloudflare.com', linkChanges: true })
    expect(String(started['note'])).toContain('new address every time it starts')
    expect(await call('status')).toMatchObject({ url: 'https://fake-1.trycloudflare.com', state: 'running' })
    // What the files say, which is all a process without the app has (and what the share links read).
    const { liveState } = await import('../src/features/tunnel/store.js')
    expect(await liveState(data)).toMatchObject({ url: 'https://fake-1.trycloudflare.com', provider: 'quick' })
    const stopped = await call('stop')
    expect(stopped).toMatchObject({ app: true, state: 'off' })
    expect(stopped['url']).toBeUndefined()
  })

  it('says why it did not start, with the way out', async () => {
    await runApp()
    const { writeSettings } = await import('../src/features/tunnel/store.js')
    const { SettingsSchema } = await import('../src/features/tunnel/model.js')
    await writeSettings(data, SettingsSchema.parse({ provider: 'named' }))
    const r = await tunnelTool(data, { action: 'start' })
    expect(r).toMatchObject({ app: true, state: 'error' })
    expect(String(r['error'])).toMatch(/host name/)
    expect(String(r['note'])).toContain('Settings, Public link')
  })
})

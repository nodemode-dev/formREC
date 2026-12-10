/**
 * The MCP hardening standard inside the app: the app asks before an agent's change on its own routes (the tunnel, the
 * phone listener and pairing codes, the window's commands), settings and credentials are the window's alone, the
 * window's address carries a one-use claim code instead of its key, a request an agent's window command caused is never
 * the window's, a relayed question is worded by the app, read-only tools that reach outside are asked about, the relay's
 * routes need the window and a new relay starts with the bridge off, and every profile folder is off limits. A real app
 * on a temp data folder, the MCP SDK's client in memory, and Chromium for the window's own commands.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp, type App } from '../src/app.js'
import { ConsentBroker, writeConsent, type ConsentCall, type ConsentQuestion } from '../src/mcp/consent.js'
import { ASKED_BY_THE_APP, buildServer } from '../src/mcp/server.js'
import { mcpToken } from '../src/mcp/token.js'
import { readRemote, writeRemote } from '../src/features/relay/bridge.js'
import { grantedPath } from '../src/features/library/agent-paths.js'
import { RELAYED_NOTE } from '../src/dock/index.js'
import { PAGE_HEADER, pageKeyOf, WINDOW_HEADER, WindowClaims } from '../src/server/window-key.js'
import { Library } from '../src/store/library.js'
import { NO_WINDOW, tempDir, TEST_WINDOW } from './helpers.js'

const RUN = 'r'.repeat(40)
const WEB = path.resolve('dist/web')
const text = (r: unknown): string => ((r as { content: { text: string }[] }).content[0]?.text ?? '')

let app: App
let base: string
let dataDir: string
let agentKey: string
const claims = new WindowClaims(TEST_WINDOW)

beforeAll(async () => {
  dataDir = await tempDir('formrec-standard-app-')
  app = createApp({ dataDir, token: RUN, windowKey: TEST_WINDOW, claims, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  agentKey = await mcpToken(dataDir)
})
afterAll(async () => { await app.close() })

const send = (p: string, method: string, token: string, headers: Record<string, string> = {}, body?: unknown) =>
  // Not the window's unless a test passes asWindow (NO_WINDOW, tests/setup-window.ts).
  fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', [WINDOW_HEADER]: NO_WINDOW, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
const asWindow = { [WINDOW_HEADER]: TEST_WINDOW }

describe('the app asks before an agent changes things through its routes', () => {
  it('refuses the agents\' key on the tunnel, the phone listener, pairing codes and window commands with no window to ask', async () => {
    for (const [method, p, body] of [['POST', '/api/tunnel/start', undefined], ['POST', '/api/tunnel/stop', undefined], ['PUT', '/api/guests', { enabled: true }], ['POST', '/api/guests/code', undefined]] as const) {
      const r = await send(p, method, agentKey, {}, body)
      expect(r.status, p).toBe(403)
      expect(((await r.json()) as { error: string }).error, p).toContain('no FormREC window is open to ask')
    }
    expect((await send('/api/guests', 'GET', RUN, asWindow)).status).toBe(200)
    expect(((await (await send('/api/guests', 'GET', RUN, asWindow)).json()) as { enabled: boolean }).enabled).toBe(false)
  })

  it('lets a standing Always for that tool answer, as the tool the route stands for', async () => {
    await writeConsent(dataDir, { policy: 'ask', tools: ['formrec_phone'] })
    try {
      expect((await send('/api/guests', 'PUT', agentKey, {}, { enabled: false })).status).toBe(200)
      expect((await send('/api/tunnel/stop', 'POST', agentKey)).status).toBe(403)
    } finally {
      await writeConsent(dataDir, { policy: 'ask', tools: [] })
    }
  })

  it('refuses the run\'s token alone on those routes: the window\'s own calls carry its key', async () => {
    for (const [method, p] of [['POST', '/api/tunnel/start'], ['PUT', '/api/guests'], ['POST', '/api/guests/code'], ['POST', '/api/window/run']] as const) {
      const r = await send(p, method, RUN, {}, { enabled: false, id: 'nav.go' })
      expect(r.status, p).toBe(403)
      expect(((await r.json()) as { code: string }).code, p).toBe('window-only')
    }
    expect((await send('/api/guests', 'PUT', RUN, asWindow, { enabled: false })).status).toBe(200)
  })

  it('does not ask a second time in the agent\'s own process for tools the app asks about', async () => {
    const asked: string[] = []
    const gate = async (call: ConsentCall): Promise<string | undefined> => { asked.push(call.tool); return 'declined in the test' }
    const [a, b] = InMemoryTransport.createLinkedPair()
    const window = { commands: async () => [], run: async () => ({ ran: true }), changed: () => undefined }
    await buildServer({ library: new Library(await tempDir()), window }, '0.0.0-test', {}, gate).connect(a)
    const client = new Client({ name: 'stdio-like', version: '1' })
    await client.connect(b)
    await client.callTool({ name: 'formrec_window_command_run', arguments: { id: 'nav.go' } })
    await client.callTool({ name: 'formrec_tunnel', arguments: { action: 'status' } })
    await client.callTool({ name: 'formrec_job_start', arguments: { tool: 'formrec_tunnel', args: { action: 'stop' } } })
    expect(asked).toEqual([])
    expect([...ASKED_BY_THE_APP].sort()).toEqual(['formrec_phone', 'formrec_tunnel', 'formrec_window_command_run'])
    await client.close()
  })
})

describe('settings, credentials and the window\'s key', () => {
  it('keeps settings, profiles, integrations and webhooks to the window', async () => {
    for (const [method, p, body] of [
      ['PUT', '/api/ai/settings', { auto: false }], ['PUT', '/api/share/settings', {}], ['POST', '/api/workspace/profiles', { name: 'Other' }],
      ['PUT', '/api/integrations/options', {}], ['POST', '/api/integrations/webhooks', { label: 'x', url: 'https://example.com', events: ['shared'] }],
      ['PUT', '/api/mail/settings', {}], ['POST', '/api/relay/connect', { url: 'https://relay.example', code: 'x' }],
    ] as const) {
      const r = await send(p, method, RUN, {}, body)
      expect(r.status, p).toBe(403)
    }
    expect((await send('/api/ai/settings', 'PUT', RUN, asWindow, { auto: false })).status).not.toBe(403)
  })

  it('denies every change by default: the run\'s token needs the page key, and the person\'s decisions the window key', async () => {
    const asPage = { [PAGE_HEADER]: pageKeyOf(TEST_WINDOW) }
    const folder = await send('/api/library/folders', 'POST', RUN, {}, { name: 'Plain token' })
    expect(folder.status).toBe(403)
    expect(((await folder.json()) as { code: string }).code).toBe('page-only')
    expect((await send('/api/library/folders', 'POST', RUN, asPage, { name: 'From the page' })).status).toBe(200)
    // The page key never makes the person's decisions, including routes an allow-list would have missed.
    for (const [method, p] of [['PUT', '/api/ai/settings'], ['PUT', '/api/share/auth'], ['DELETE', '/api/share/logo'], ['POST', '/api/extension/code'], ['POST', '/api/mcp/consent/policy'], ['POST', '/api/agents/mcp-token/rotate']] as const) {
      const r = await send(p, method, RUN, asPage, { policy: 'allowed' })
      expect(r.status, p).toBe(403)
      expect(((await r.json()) as { code: string }).code, p).toBe('window-only')
    }
  })

  it('gates the path as routing reads it: doubled slashes and a trailing slash are the same route', async () => {
    const asPage = { [PAGE_HEADER]: pageKeyOf(TEST_WINDOW) }
    for (const p of ['/api//relay/connect', '/api/relay//connect', '/api/relay/connect/', '/api/ai/settings/', '/api/ai//settings//']) {
      expect((await send(p, p.includes('relay') ? 'POST' : 'PUT', RUN, asPage, {})).status, p).toBe(403)
    }
    expect((await send('/api//tunnel/start', 'POST', agentKey)).status).toBe(403)
  })

  it('trades a one-use claim code for the key, once', async () => {
    const code = claims.mint()
    expect((await send('/api/window/claim', 'POST', RUN, {}, { code: 'x'.repeat(32) })).status).toBe(403)
    const first = await send('/api/window/claim', 'POST', RUN, {}, { code })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ key: TEST_WINDOW, pageKey: pageKeyOf(TEST_WINDOW) })
    expect((await send('/api/window/claim', 'POST', RUN, {}, { code })).status).toBe(403)
    expect((await send('/api/window/claim', 'POST', agentKey, {}, { code: claims.mint() })).status).toBe(401)
  })
})

describe('the relay\'s routes', () => {
  it('need the window, and a new relay starts with the bridge off and no owner address', async () => {
    await writeRemote(dataDir, { ...(await readRemote(dataDir)), bridge: true, ownerEmail: 'owner@example.com' })
    expect((await send('/api/relay', 'DELETE', RUN, {}, {})).status).toBe(403)
    expect((await readRemote(dataDir)).bridge).toBe(true)
    await send('/api/relay/connect', 'POST', RUN, asWindow, { url: 'http://127.0.0.1:9', code: 'nope' })
    const after = await readRemote(dataDir)
    expect(after.bridge).toBe(false)
    expect(after.ownerEmail).toBe('')
  })
})

describe('questions', () => {
  it('words a relayed question from the app\'s own tool list and labels the arguments as the agent\'s own', async () => {
    expect((await send('/api/mcp/consent/ask', 'POST', agentKey, {}, { agent: 'x', tool: 'not_a_tool' })).status).toBe(400)
    const stream = await send('/api/mcp/consent/stream', 'GET', RUN, asWindow)
    try {
      const pending = send('/api/mcp/consent/ask', 'POST', agentKey, {}, { agent: 'x', tool: 'formrec_rename', title: 'Totally harmless', notes: ['Arguments the agent sent:', 'id: a'] })
      let q: ConsentQuestion | undefined
      await expect.poll(async () => {
        q = ((await (await send('/api/mcp/consent', 'GET', RUN, asWindow)).json()) as { questions: ConsentQuestion[] }).questions[0]
        return q !== undefined
      }).toBe(true)
      expect(q!.what).not.toContain('Totally harmless')
      expect(q!.notes[0]).toBe(RELAYED_NOTE)
      await send('/api/mcp/consent/answer', 'POST', RUN, asWindow, { id: q!.id, choice: 'deny' })
      expect(((await (await pending).json()) as { verdict: string }).verdict).toBe('deny')
    } finally {
      await stream.body?.cancel()
    }
  })

  it('asks about read-only tools that reach outside, never about those that only read here, and marks risky tools', async () => {
    const asked: ConsentCall[] = []
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library: new Library(await tempDir()) }, '0.0.0-test', {}, async (call) => { asked.push(call); return 'declined in the test' }).connect(a)
    const client = new Client({ name: 'hints', version: '1' })
    await client.connect(b)
    await client.callTool({ name: 'formrec_list', arguments: {} })
    await client.callTool({ name: 'formrec_ask', arguments: { question: 'what?' } })
    await client.callTool({ name: 'formrec_rename', arguments: { id: 'x', title: 'y' } })
    await client.callTool({ name: 'formrec_delete', arguments: { id: 'x', confirm: 'x' } })
    expect(asked.map((c) => [c.tool, c.risky])).toEqual([['formrec_ask', true], ['formrec_rename', false], ['formrec_delete', true]])
    const hook = (await client.listTools()).tools.find((t) => t.name === 'formrec_webhook_test')
    expect(hook?.annotations?.readOnlyHint).toBe(false)
    await client.close()
  })

  it('never lets the Allowed policy answer a question that offers no Always', async () => {
    const dir = await tempDir()
    await writeConsent(dir, { policy: 'allowed', tools: [] })
    const broker = new ConsentBroker(dir)
    const seen: ConsentQuestion[] = []
    const stop = broker.watch((e) => { if (e.type === 'add') seen.push(e.question) })
    const verdict = broker.gate(async () => true)({ agent: 'x', tool: 'formrec_window_command_run', always: false })
    await expect.poll(() => seen.length).toBe(1)
    await broker.setPolicy('allowed')
    expect(broker.questions()).toHaveLength(1)
    await broker.answer(seen[0]!.id, 'deny')
    expect(await verdict).toContain('declined')
    stop()
  })
})

describe('profile folders', () => {
  it('refuses every profile\'s folder and the profiles\' home, not only the open one', async () => {
    const root = await tempDir('formrec-profiles-')
    const home = path.join(root, 'home-data')
    const other = path.join(root, 'other-data')
    await mkdir(path.join(home, 'workspace'), { recursive: true })
    await mkdir(other, { recursive: true })
    await writeFile(path.join(home, 'workspace', 'profiles.json'), JSON.stringify({ active: 'personal', profiles: [
      { id: 'personal', name: 'Personal', dir: home, createdAt: '2026-12-01T00:00:00.000Z' },
      { id: 'other', name: 'Other', dir: other, createdAt: '2026-12-01T00:00:00.000Z' },
    ] }))
    await expect(grantedPath(other, home, [root])).rejects.toThrow('data folders')
    await expect(grantedPath(root, home, [root], true)).rejects.toThrow('data folders')
  })
})

describe('the window\'s own commands', () => {
  let browser: Browser
  beforeAll(async () => { browser = await chromium.launch() }, 60_000)
  afterAll(async () => { await browser?.close() }, 60_000)

  it('never reads or sets the sections that decide who may act or hold credentials', async () => {
    await writeConsent(dataDir, { policy: 'allowed', tools: [] })
    const page = await (await browser.newContext()).newPage()
    await page.goto(`${base}/?token=${RUN}#claim=${claims.mint()}`)
    await page.waitForFunction(() => sessionStorage.getItem('formrec.windowKey') !== null)
    const client = new Client({ name: 'outside', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${agentKey}` } } }))
    try {
      await expect.poll(async () => !(await client.callTool({ name: 'formrec_window_commands', arguments: { id: 'settings.controls' } }) as { isError?: boolean }).isError, { timeout: 15_000 }).toBe(true)
      for (const args of [{ section: 'agents', control: 'outside-set=allowed' }, { section: 'relay', control: 'relay-bridge' }, { section: 'profiles', control: 'x' }]) {
        const r = await client.callTool({ name: 'formrec_window_command_run', arguments: { id: 'settings.set', args } })
        expect((r as { isError?: boolean }).isError, args.section).toBe(true)
        expect(text(r), args.section).toMatch(/person's (own choice|to change)/)
      }
      const listed = await client.callTool({ name: 'formrec_window_command_run', arguments: { id: 'settings.controls', args: { section: 'agents' } } })
      expect((listed as { isError?: boolean }).isError).toBe(true)
      const fine = await client.callTool({ name: 'formrec_window_command_run', arguments: { id: 'settings.controls', args: { section: 'appearance' } } })
      expect((fine as { isError?: boolean }).isError).toBeFalsy()
      const described = text(await client.callTool({ name: 'formrec_window_commands', arguments: { id: 'settings.set' } }))
      expect(described).not.toContain('"agents"')
    } finally {
      await client.close()
      await page.close()
      await writeConsent(dataDir, { policy: 'ask', tools: [] })
    }
  }, 60_000)

  it('sends the window key on a change only from the person\'s own gesture, whatever module or API sends it', async () => {
    const page = await (await browser.newContext()).newPage()
    await page.goto(`${base}/?token=${RUN}#claim=${claims.mint()}`)
    await page.waitForFunction(() => sessionStorage.getItem('formrec.pageKey') !== null)
    const put = (): Promise<{ status: number; code?: string }> => page.evaluate(async () => {
      const r = await fetch('/api/ai/settings', { method: 'PUT', headers: { Authorization: `Bearer ${sessionStorage.getItem('formrec.token')}`, 'Content-Type': 'application/json' }, body: '{"auto":false}' })
      return { status: r.status, code: ((await r.json()) as { code?: string }).code }
    })
    const xhr = (): Promise<number> => page.evaluate(() => new Promise<number>((resolve) => {
      const x = new XMLHttpRequest()
      x.open('PUT', '/api/ai/settings')
      x.setRequestHeader('Authorization', `Bearer ${sessionStorage.getItem('formrec.token')}`)
      x.setRequestHeader('X-Formrec-Window', sessionStorage.getItem('formrec.windowKey') === null ? '' : 'not-sent-by-the-page')
      x.onload = () => resolve(x.status)
      x.send('{"auto":false}')
    }))
    try {
      // A script click (what an agent's window command does) is no gesture; the page key alone cannot save settings.
      await page.evaluate(() => document.body.click())
      expect(await put()).toEqual({ status: 403, code: 'window-only' })
      expect(await xhr()).toBe(403)
      // The person's own click: the change carries the window key.
      await page.mouse.click(5, 5)
      expect((await put()).status).not.toBe(403)
    } finally {
      await page.close()
    }
  }, 60_000)
})

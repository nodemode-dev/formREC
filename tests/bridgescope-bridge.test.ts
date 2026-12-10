/**
 * What the owner's bridge offers a remote agent (Settings, Agents): everything (the default), no destructive tools, or
 * read only tools, less a deny list. A real relay, a real app connected to it, and the MCP SDK's client signed in as the
 * owner: the list and the calls follow the owner's choice, from each tool's annotations (a tool with none counts as
 * destructive), a change reaches a session that is already open, and a denied call answers with a clear tool error and
 * changes nothing on disk. Crosses mcp (buildServer, refusalFor), relay and the app's routes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildServer, refusalFor, toolReport } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { writeConsent } from '../src/mcp/consent.js'
import { tempDir } from './helpers.js'
import { OWNER_EMAIL, REC_LINK, remoteWorld, tokensFor, type RemoteWorld } from './remotemcp-kit.js'

let w: RemoteWorld
let bridge = ''
let client: Client

const text = (r: unknown): string => ((r as { content: { text: string }[] }).content[0]?.text ?? '')
const put = (body: Record<string, unknown>) => w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: true, ownerEmail: OWNER_EMAIL, ...body })
const names = async (): Promise<string[]> => (await client.listTools()).tools.map((t) => t.name)

beforeAll(async () => {
  w = await remoteWorld()
  bridge = `${w.relay.base}/mcp/bridge`
  expect((await put({})).status).toBe(200)
  const token = (await tokensFor(w, OWNER_EMAIL, { resource: bridge })).access
  client = new Client({ name: 'scope-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
}, 180_000)

afterAll(async () => {
  await client?.close().catch(() => undefined)
  await w?.close()
})

describe('the rule', () => {
  it('reads annotations the way the MCP specification does: no annotations is destructive and not read only', () => {
    expect(refusalFor('t', undefined, 'all')).toBeUndefined()
    expect(refusalFor('t', undefined, 'no-destructive')).toContain('no destructive tools')
    expect(refusalFor('t', {}, 'no-destructive')).toContain('no destructive tools')
    expect(refusalFor('t', { readOnlyHint: false }, 'no-destructive')).toContain('no destructive tools')
    expect(refusalFor('t', { readOnlyHint: false, destructiveHint: true }, 'no-destructive')).toContain('may remove')
    expect(refusalFor('t', { readOnlyHint: false, destructiveHint: false }, 'no-destructive')).toBeUndefined()
    expect(refusalFor('t', { readOnlyHint: true }, 'no-destructive')).toBeUndefined()
    expect(refusalFor('t', undefined, 'read-only')).toContain('read only')
    expect(refusalFor('t', { readOnlyHint: false, destructiveHint: false }, 'read-only')).toContain('read only')
    expect(refusalFor('t', { readOnlyHint: true }, 'read-only')).toBeUndefined()
    expect(refusalFor('t', { readOnlyHint: true }, 'all', ['t'])).toContain('deny list')
  })

  it('refuses at the server: a built server lists only what the choice allows and says why for the rest', async () => {
    const library = new Library(await tempDir('formrec-scope-unit-'))
    const all = buildServer({ library, playerBase: async () => undefined }, '0.0.0-test')
    const everything = toolReport(all).names
    expect(toolReport(all).refused.size).toBe(0)
    const ro = buildServer({ library, playerBase: async () => undefined }, '0.0.0-test', { scope: 'read-only' })
    const refused = toolReport(ro).refused
    expect(toolReport(ro).names).toEqual(everything)
    expect(refused.has('formrec_delete')).toBe(true)
    expect(refused.has('formrec_list')).toBe(false)
    expect(refused.size).toBeGreaterThan(5)
    await all.close()
    await ro.close()
  })
})

describe('through the bridge', () => {
  it('offers everything by default', async () => {
    const list = await names()
    for (const n of ['formrec_delete', 'formrec_rename', 'formrec_list', 'formrec_folder_delete']) expect(list, n).toContain(n)
    const status = (await w.app.owner('/api/relay/remote')).body
    expect(status.settings).toMatchObject({ scope: 'all', deny: [] })
    expect(status.unknownDeny).toEqual([])
  })

  it('no destructive tools: the destructive ones are not listed and a call answers with the reason, in a session already open', async () => {
    const saved = await put({ scope: 'no-destructive' })
    expect(saved.status).toBe(200)
    expect(saved.body.settings.scope).toBe('no-destructive')
    const list = await names()
    for (const n of ['formrec_delete', 'formrec_folder_delete', 'formrec_redact_apply', 'formrec_live_destinations']) expect(list, n).not.toContain(n)
    for (const n of ['formrec_list', 'formrec_get', 'formrec_rename', 'formrec_record']) expect(list, n).toContain(n)

    const denied = await client.callTool({ name: 'formrec_delete', arguments: { id: REC_LINK, confirm: REC_LINK } })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('the owner chose no destructive tools')
    expect(await w.app.app.features.library.get(REC_LINK)).toBeDefined()

    const renamed = await client.callTool({ name: 'formrec_rename', arguments: { id: REC_LINK, title: 'Allowed under no destructive' } })
    expect(renamed.isError).not.toBe(true)
    expect((await w.app.app.features.library.get(REC_LINK))?.title).toBe('Allowed under no destructive')
  })

  it('read only: only tools that say readOnlyHint are listed, and a write is refused and changes nothing', async () => {
    expect((await put({ scope: 'read-only' })).status).toBe(200)
    const { tools } = await client.listTools()
    expect(tools.length).toBeGreaterThan(5)
    for (const t of tools) expect(t.annotations?.readOnlyHint, t.name).toBe(true)
    expect(tools.map((t) => t.name)).toContain('formrec_list')
    expect(tools.map((t) => t.name)).not.toContain('formrec_rename')

    const denied = await client.callTool({ name: 'formrec_rename', arguments: { id: REC_LINK, title: 'Should not happen' } })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('the owner chose read only tools')
    expect((await w.app.app.features.library.get(REC_LINK))?.title).toBe('Allowed under no destructive')
    const read = await client.callTool({ name: 'formrec_list', arguments: {} })
    expect(read.isError).not.toBe(true)
  })

  it('a tool that is not there at all still answers like any unknown tool', async () => {
    const out = await client.callTool({ name: 'formrec_no_such_tool', arguments: {} }).catch((e: Error) => e)
    expect(out instanceof Error ? out.message : text(out)).toContain('formrec_no_such_tool')
  })

  it('the deny list removes a tool under any choice, names an unknown one, and refuses a malformed one', async () => {
    const saved = await put({ scope: 'all', deny: ['formrec_list', 'formrec_not_a_tool'] })
    expect(saved.status).toBe(200)
    expect(saved.body.settings.deny).toEqual(['formrec_list', 'formrec_not_a_tool'])
    expect(saved.body.unknownDeny).toEqual(['formrec_not_a_tool'])
    expect(await names()).not.toContain('formrec_list')
    expect(await names()).toContain('formrec_get')
    const denied = await client.callTool({ name: 'formrec_list', arguments: {} })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('deny list')
    expect((await client.callTool({ name: 'formrec_get', arguments: { id: REC_LINK } })).isError).not.toBe(true)

    expect((await put({ deny: ['Bad Name'] })).status).toBe(400)
    expect((await put({ scope: 'everything' })).status).toBe(400)
    expect((await w.app.owner('/api/relay/remote')).body.settings.deny).toEqual(['formrec_list', 'formrec_not_a_tool'])
  })

  it('a change that leaves scope or deny out keeps them; choosing everything and an empty list restores the full set', async () => {
    const kept = await put({ scope: 'read-only' })
    expect(kept.body.settings.deny).toEqual(['formrec_list', 'formrec_not_a_tool'])
    const reset = await put({ scope: 'all', deny: [] })
    expect(reset.body.settings).toMatchObject({ scope: 'all', deny: [] })
    const list = await names()
    for (const n of ['formrec_delete', 'formrec_list', 'formrec_rename']) expect(list, n).toContain(n)
    expect((await client.callTool({ name: 'formrec_list', arguments: {} })).isError).not.toBe(true)
  })
})

describe('consent on the bridge', () => {
  it('asks the person before a remote agent changes anything: with no window open the change is refused and nothing moves', async () => {
    expect((await put({ scope: 'all', deny: [] })).status).toBe(200)
    await writeConsent(w.app.dataDir, { policy: 'ask', tools: [] })
    try {
      const before = (await w.app.app.features.library.get(REC_LINK))?.title
      const refused = await client.callTool({ name: 'formrec_rename', arguments: { id: REC_LINK, title: 'Without asking' } })
      expect((refused as { isError?: boolean }).isError).toBe(true)
      expect(text(refused)).toContain('no FormREC window is open to ask')
      expect((await w.app.app.features.library.get(REC_LINK))?.title).toBe(before)
      const read = await client.callTool({ name: 'formrec_list', arguments: {} })
      expect((read as { isError?: boolean }).isError).toBeFalsy()
    } finally {
      await writeConsent(w.app.dataDir, { policy: 'allowed', tools: [] })
    }
  })
})

/**
 * Audit of the bridge scope: a remote agent under read only or no destructive tools never learns the owner's token
 * (the player link the tools return would let a walkthrough drive the app's own Settings and widen the scope), every
 * tool the scope refuses is refused by name in a session opened before the change, and a tool whose annotations say it
 * cannot overwrite or write really does not (formrec_transcribe with replace overwrites a corrected transcript;
 * formrec_profiles on a fresh folder wrote profiles.json). Real relay, real app, the MCP client signed in as the owner.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdir } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildServer, refusalFor, toolReport } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import { profilesTool } from '../src/features/workspace/mcp.js'
import { OWNER_EMAIL, REC_LINK, remoteWorld, tokensFor, type RemoteWorld } from './remotemcp-kit.js'

let w: RemoteWorld
let client: Client
const text = (r: unknown): string => ((r as { content: { text: string }[] }).content[0]?.text ?? '')
const put = (body: Record<string, unknown>) => w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: true, ownerEmail: OWNER_EMAIL, ...body })

beforeAll(async () => {
  w = await remoteWorld()
  const bridge = `${w.relay.base}/mcp/bridge`
  expect((await put({})).status).toBe(200)
  const token = (await tokensFor(w, OWNER_EMAIL, { resource: bridge })).access
  client = new Client({ name: 'scope-audit', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
}, 180_000)

afterAll(async () => {
  await client?.close().catch(() => undefined)
  await w?.close()
})

describe('through the bridge', () => {
  it('no tool answer carries the owner token, so a remote agent cannot drive the app with it', async () => {
    const got = text(await client.callTool({ name: 'formrec_get', arguments: { id: REC_LINK } }))
    const opened = text(await client.callTool({ name: 'formrec_open', arguments: { id: REC_LINK } }))
    for (const answer of [got, opened]) expect(answer).not.toMatch(/token=/)
  })

  it('every refused tool is refused by name in a session that was open before the change, whatever the arguments', async () => {
    const before = (await client.listTools()).tools.map((t) => t.name)
    expect((await put({ scope: 'read-only' })).status).toBe(200)
    const allowed = new Set((await client.listTools()).tools.map((t) => t.name))
    const refusedNames = before.filter((n) => !allowed.has(n))
    expect(refusedNames.length).toBeGreaterThan(60)
    for (const name of refusedNames) {
      const out = await client.callTool({ name, arguments: { id: REC_LINK, confirm: REC_LINK } }).catch((e: Error) => e)
      const said = out instanceof Error ? out.message : text(out)
      expect(out instanceof Error ? true : (out as { isError?: boolean }).isError, name).toBe(true)
      expect(said, name).toMatch(/not offered|disabled|deny list/)
    }
    expect((await put({ scope: 'all' })).status).toBe(200)
  }, 120_000)
})

describe('annotations against handlers', () => {
  it('a tool that can replace a hand corrected transcript is not offered under no destructive tools', async () => {
    const library = new Library(await tempDir('formrec-audit-ann-'))
    const server = buildServer({ library, playerBase: async () => undefined }, '0.0.0-test', { scope: 'no-destructive' })
    expect(toolReport(server).refused.has('formrec_transcribe')).toBe(true)
    expect(refusalFor('formrec_transcribe', undefined, 'no-destructive')).toBeDefined()
    await server.close()
  })

  it('formrec_profiles, marked read only, writes nothing on a folder that has no profile list yet', async () => {
    const dir = await tempDir('formrec-audit-prof-')
    await profilesTool(dir)
    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())
    expect(files.map((e) => e.name)).toEqual([])
  })
})

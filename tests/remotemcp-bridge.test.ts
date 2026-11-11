/**
 * The owner's bridge: a real FormRec app connected to a real relay keeps an outbound long poll open (signed with its
 * Ed25519 relay key), the owner's agent signs in at the relay as the owner and calls the full local tool set through
 * /mcp/bridge with the MCP SDK's client, and the app answers with buildServer. Also: only the owner, only while the switch
 * is on, a clear "offline" error when the computer is not connected, the poll needs a signed owner key, and revoking the
 * agent from Settings stops it. Crosses mcp, relay and the app.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { writeBridgeConfig } from '../src/relay/bridge.js'
import { stopTestApp } from './relay-kit.js'
import { authorizeAndExchange, OWNER_EMAIL, REC_ALICE, REC_BOB, REC_LINK, REC_PASS, register, remoteWorld, request, tokensFor, type RemoteWorld } from './remotemcp-kit.js'

let w: RemoteWorld
let base = ''
let bridge = ''

beforeAll(async () => {
  w = await remoteWorld()
  base = w.relay.base
  bridge = `${base}/mcp/bridge`
}, 180_000)

afterAll(async () => {
  await w?.relay.relay.close()
})

async function open(token: string, url = bridge): Promise<Client> {
  const client = new Client({ name: 'bridge-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return client
}

const raw = (token: string, body: unknown, session?: string) =>
  fetch(bridge, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...(session ? { 'Mcp-Session-Id': session } : {}) }, body: JSON.stringify(body) })

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }

async function ownerToken(): Promise<string> {
  return (await tokensFor(w, OWNER_EMAIL, { resource: bridge })).access
}

describe('offline', () => {
  it('says so clearly when the owner\'s computer is not connected', async () => {
    // The relay's switch is on and the owner has said who they are, but this computer is not polling.
    await writeBridgeConfig(w.relay.dataDir, { enabled: true, ownerEmail: OWNER_EMAIL })
    const res = await raw(await ownerToken(), INIT)
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.error.message).toContain('offline')
    expect(body.error.message).toContain('not running or not connected to this relay')
    expect(body.id).toBe(1)
    expect(res.headers.get('retry-after')).toBeTruthy()
    await expect(open(await ownerToken())).rejects.toThrow()
    await writeBridgeConfig(w.relay.dataDir, { enabled: false, ownerEmail: '' })
  })
})

describe('the switch and the owner', () => {
  it('refuses the approval while the bridge is off, and to anyone but the owner', async () => {
    const { clientId } = await register(base)
    const off = await authorizeAndExchange(base, await w.session(OWNER_EMAIL), { clientId, resource: bridge })
    expect(off.tokens).toBeUndefined()
    expect(off.reply.status).toBe(403)
    expect(off.reply.text).toContain('has not turned the bridge on')

    const on = await w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: true, ownerEmail: OWNER_EMAIL })
    expect(on.status).toBe(200)
    expect(on.body.settings).toEqual({ bridge: true, ownerEmail: OWNER_EMAIL, scope: 'all', deny: [] })
    const stranger = await authorizeAndExchange(base, await w.session('alice@example.com'), { clientId, resource: bridge })
    expect(stranger.tokens).toBeUndefined()
    expect(stranger.reply.status).toBe(403)
    expect(stranger.reply.text).toContain('Only the owner')
  })

  it('needs an address to turn on, and a /mcp token does not open the bridge', async () => {
    const empty = await w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: true, ownerEmail: '' })
    expect(empty.status).toBe(400)
    const pageToken = (await tokensFor(w, OWNER_EMAIL)).access
    const res = await raw(pageToken, INIT)
    expect(res.status).toBe(401)
  })

  it('the poll and the answers are signed, owner key only', async () => {
    expect((await request(`${base}/relay-api/bridge/poll`, 'POST', {})).status).toBe(401)
    expect((await request(`${base}/relay-api/bridge/reply`, 'POST', { id: 'x' })).status).toBe(401)
    expect((await request(`${base}/relay-api/grants`)).status).toBe(401)
  })
})

describe('the full local tool set through the relay', () => {
  it('the owner\'s agent lists and calls the same tools as the app\'s own MCP, and the computer answers', async () => {
    expect((await w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: true, ownerEmail: OWNER_EMAIL })).status).toBe(200)
    const client = await open(await ownerToken())
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    // Core tools and the features' tools, which the relay's own /mcp does not have.
    for (const n of ['formrec_guide', 'formrec_record', 'formrec_list', 'formrec_get', 'formrec_rename', 'formrec_delete', 'formrec_relay_status']) expect(names, n).toContain(n)
    expect(names).not.toContain('formrec_relay_list')
    expect(names.length).toBeGreaterThan(40)
    expect(client.getServerVersion()?.name).toBe('formrec')

    const listed = await client.callTool({ name: 'formrec_list', arguments: {} })
    expect(listed.isError).not.toBe(true)
    const ids = (JSON.parse((listed.content as { text: string }[])[0]!.text).recordings as { id: string }[]).map((r) => r.id).sort()
    expect(ids).toEqual([REC_ALICE, REC_BOB, REC_LINK, REC_PASS].sort())

    const renamed = await client.callTool({ name: 'formrec_rename', arguments: { id: REC_LINK, title: 'Renamed from the bridge' } })
    expect(renamed.isError).not.toBe(true)
    expect((await w.app.app.features.library.get(REC_LINK))?.title).toBe('Renamed from the bridge')
    const bad = await client.callTool({ name: 'formrec_get', arguments: { id: 'no-such-recording-1' } })
    expect(bad.isError).toBe(true)
    await client.close()

    const status = await w.app.owner('/api/relay/remote')
    expect(status.body.bridge).toMatchObject({ running: true, online: true })
    expect(status.body.bridge.lastCallAt).toBeTruthy()
    expect(status.body.mcpUrl).toBe(`${base}/mcp`)
    expect(status.body.bridgeUrl).toBe(bridge)
  })

  it('sessions are the grant\'s own: another person\'s session id is unknown, and notifications are accepted', async () => {
    const owner = await ownerToken()
    const first = await raw(owner, INIT)
    expect(first.status).toBe(200)
    const session = first.headers.get('mcp-session-id')!
    expect(session).toBeTruthy()
    expect((await raw(owner, { jsonrpc: '2.0', method: 'notifications/initialized' }, session)).status).toBe(202)
    const ping = await raw(owner, { jsonrpc: '2.0', id: 2, method: 'ping' }, session)
    expect(ping.status).toBe(200)
    expect((await ping.json()).result).toEqual({})
    const otherOwnerGrant = await ownerToken()
    expect((await raw(otherOwnerGrant, { jsonrpc: '2.0', id: 3, method: 'ping' }, session)).status).toBe(404)
    expect((await raw(owner, { jsonrpc: '2.0', id: 4, method: 'ping' }, 'not-a-session')).status).toBe(404)
    expect((await raw(owner, [{ not: 'jsonrpc' }])).status).toBe(400)
    const closed = await fetch(bridge, { method: 'DELETE', headers: { Authorization: `Bearer ${owner}`, 'Mcp-Session-Id': session } })
    expect(closed.status).toBe(200)
    expect((await raw(owner, { jsonrpc: '2.0', id: 5, method: 'ping' }, session)).status).toBe(404)
  })

  it('GET (a server stream) is not offered', async () => {
    const res = await fetch(bridge, { headers: { Authorization: `Bearer ${await ownerToken()}`, Accept: 'text/event-stream' } })
    expect(res.status).toBe(405)
  })
})

describe('turning it off, revoking and going offline', () => {
  it('revoking the agent from Settings stops it at once', async () => {
    const token = await ownerToken()
    const client = await open(token)
    expect((await client.callTool({ name: 'formrec_list', arguments: {} })).isError).not.toBe(true)
    const agents = (await w.app.owner('/api/relay/remote')).body.agents as { grantId: string; scope: string[]; email: string }[]
    const mine = agents.filter((a) => a.email === OWNER_EMAIL && a.scope.includes('formrec.bridge'))
    expect(mine.length).toBeGreaterThan(0)
    for (const a of mine) expect((await w.app.owner(`/api/relay/remote/clients/${a.grantId}`, 'DELETE')).status).toBe(200)
    await expect(client.callTool({ name: 'formrec_list', arguments: {} })).rejects.toThrow()
    await client.close().catch(() => undefined)
    expect((await raw(token, INIT)).status).toBe(401)
  })

  it('the switch off ends the use of a live session at the next call', async () => {
    const client = await open(await ownerToken())
    expect((await client.callTool({ name: 'formrec_list', arguments: {} })).isError).not.toBe(true)
    expect((await w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: false })).status).toBe(200)
    await expect(client.callTool({ name: 'formrec_list', arguments: {} })).rejects.toThrow()
    await client.close().catch(() => undefined)
    expect((await w.app.owner('/api/relay/remote')).body.settings.bridge).toBe(false)
  })

  it('when the computer goes away the agent gets the offline error, not a hang', async () => {
    expect((await w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: true, ownerEmail: OWNER_EMAIL })).status).toBe(200)
    const token = await ownerToken()
    const client = await open(token)
    expect((await client.callTool({ name: 'formrec_list', arguments: {} })).isError).not.toBe(true)
    // The app stops: its poll is cancelled and it never asks again.
    await stopTestApp(w.app)
    const started = Date.now()
    let status = 0
    let message = ''
    while (Date.now() - started < 20_000) {
      const res = await raw(token, INIT)
      status = res.status
      if (status === 503) {
        message = (await res.json()).error.message
        break
      }
      await res.arrayBuffer()
      await new Promise((r) => setTimeout(r, 500))
    }
    expect(status).toBe(503)
    expect(message).toContain('offline')
    await client.close().catch(() => undefined)
  }, 60_000)
})

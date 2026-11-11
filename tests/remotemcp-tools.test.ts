/**
 * The relay's MCP tools for remote agents, through the MCP SDK's own Streamable HTTP client with the OAuth bearer token:
 * tools/list with titles, annotations and output schemas; listing, searching, reading and commenting over what is
 * published on the relay; privacy (a share restricted to one person is invisible to another, a password share needs its
 * password, a link share opens by its id and is never listed); the scope decides which tools exist; the owner's insights;
 * a comment made by an agent reaches the owner's computer on the next sync (mcp, relay and the app together); revocation
 * stops the next call. A last test lets the SDK's OAuth client discover, register and sign in by itself.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { FORM, form, OWNER_EMAIL, PASSWORD, REC_ALICE, REC_BOB, REC_LINK, REC_PASS, REDIRECT, remoteWorld, request, tokensFor, type RemoteWorld } from './remotemcp-kit.js'

let w: RemoteWorld
let base = ''

beforeAll(async () => {
  w = await remoteWorld()
  base = w.relay.base
  // The owner tells the relay the address it signs in with (the bridge switch stays off).
  const saved = await w.app.owner('/api/relay/remote/bridge', 'PUT', { bridge: false, ownerEmail: OWNER_EMAIL })
  expect(saved.status).toBe(200)
}, 180_000)

afterAll(async () => {
  await w?.close()
})

interface Open { client: Client; close(): Promise<void> }

async function open(token: string, url = `${base}/mcp`): Promise<Open> {
  const client = new Client({ name: 'remotemcp-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return { client, close: () => client.close() }
}

async function call<T = any>(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; data: T; text: string }> {
  const r = await c.callTool({ name, arguments: args })
  const text = (r.content as { text: string }[])[0]!.text
  return { ok: r.isError !== true, data: (r.structuredContent ?? {}) as T, text }
}

const id = (rec: string): string => w.shares[rec]!

describe('the tool list', () => {
  it('lists the relay tools with titles, annotations and output schemas', async () => {
    const t = await tokensFor(w, 'alice@example.com')
    const { client, close } = await open(t.access)
    const { tools } = await client.listTools()
    const names = tools.map((x) => x.name).sort()
    expect(names).toEqual(['formrec_relay_comment', 'formrec_relay_comments', 'formrec_relay_get', 'formrec_relay_insights', 'formrec_relay_list', 'formrec_relay_react', 'formrec_relay_search', 'formrec_relay_shared_with_me', 'formrec_relay_transcript'])
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy()
      expect(tool.outputSchema, tool.name).toBeTruthy()
      expect(tool.annotations, tool.name).toBeDefined()
    }
    expect(tools.find((x) => x.name === 'formrec_relay_list')!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
    expect(tools.find((x) => x.name === 'formrec_relay_comment')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false })
    expect(client.getServerVersion()?.name).toBe('formrec-relay')
    expect(client.getInstructions()).toContain('as the person who signed in')
    await close()
  })

  it('the scope decides which tools exist: a read-only grant cannot comment', async () => {
    const t = await tokensFor(w, 'alice@example.com', { scope: 'formrec.read' })
    expect(t.scope).toBe('formrec.read')
    const { client, close } = await open(t.access)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toContain('formrec_relay_list')
    expect(names).not.toContain('formrec_relay_comment')
    expect(names).not.toContain('formrec_relay_react')
    expect((await client.callTool({ name: 'formrec_relay_comment', arguments: { shareId: id(REC_ALICE), text: 'hi' } })).isError).toBe(true)
    await close()
  })
})

describe('privacy: the share and the person decide', () => {
  it('lists, searches and reads only what the person may open', async () => {
    const alice = await open((await tokensFor(w, 'alice@example.com')).access)
    const mine = await call(alice.client, 'formrec_relay_list')
    expect(mine.data.items.map((i: { title: string }) => i.title)).toEqual(['Alice only design review'])
    expect(mine.data.items[0]).toMatchObject({ shareId: id(REC_ALICE), privacy: 'people', link: `${base}/v/${id(REC_ALICE)}` })
    const shared = await call(alice.client, 'formrec_relay_shared_with_me')
    expect(shared.data.items.map((i: { shareId: string }) => i.shareId)).toEqual([id(REC_ALICE)])
    expect(shared.data.items[0].message).toBe('For Alice')
    const found = await call(alice.client, 'formrec_relay_search', { query: 'zebra crossing' })
    expect(found.data.results).toHaveLength(1)
    expect(found.data.results[0].matches[0]).toMatchObject({ atMs: 1000 })
    expect(found.data.results[0].matches[0].text).toContain('zebra crossing')

    const bobRec = await call(alice.client, 'formrec_relay_get', { shareId: id(REC_BOB) })
    expect(bobRec.ok).toBe(false)
    const missing = await call(alice.client, 'formrec_relay_get', { shareId: 'a'.repeat(22) })
    expect(missing.text).toBe(bobRec.text)
    for (const tool of ['formrec_relay_transcript', 'formrec_relay_comments']) expect((await call(alice.client, tool, { shareId: id(REC_BOB) })).ok, tool).toBe(false)
    expect((await call(alice.client, 'formrec_relay_comment', { shareId: id(REC_BOB), text: 'let me in' })).ok).toBe(false)

    const bob = await open((await tokensFor(w, 'bob@example.com')).access)
    expect((await call(bob.client, 'formrec_relay_list')).data.items.map((i: { title: string }) => i.title)).toEqual(['Bob only budget talk'])
    expect((await call(bob.client, 'formrec_relay_get', { shareId: id(REC_ALICE) })).ok).toBe(false)
    expect((await call(bob.client, 'formrec_relay_search', { query: 'zebra' })).data.results.map((r: { title: string }) => r.title)).toEqual(['Bob only budget talk'])
    await alice.close()
    await bob.close()
  })

  it('a link share opens by its id and is not listed; a password share needs its password', async () => {
    const t = await open((await tokensFor(w, 'carol@example.com')).access)
    expect((await call(t.client, 'formrec_relay_list')).data.items).toEqual([])
    const link = await call(t.client, 'formrec_relay_get', { shareId: id(REC_LINK) })
    expect(link.ok).toBe(true)
    expect(link.data.title).toBe('Link share overview')
    expect(link.data.chapters.map((c: { title: string }) => c.title)).toEqual(['Opening', 'The second part'])
    expect(link.data.summary).toBe('About Link share overview')
    const pass = { shareId: id(REC_PASS) }
    expect((await call(t.client, 'formrec_relay_get', pass)).ok).toBe(false)
    expect((await call(t.client, 'formrec_relay_get', { ...pass, password: 'wrong' })).ok).toBe(false)
    expect((await call(t.client, 'formrec_relay_get', { ...pass, password: PASSWORD })).data.title).toBe('Password protected notes')
    const words = await call(t.client, 'formrec_relay_transcript', { shareId: id(REC_LINK) })
    expect(words.data.segments[0]).toMatchObject({ startMs: 1000 })
    expect(words.data.segments[0].text).toContain('zebra crossing')
    await t.close()
  })

  it('an expired share closes for the person it named', async () => {
    const made = await w.app.owner(`/api/share/recordings/${REC_BOB}`, 'PUT', { privacy: 'people', people: ['bob@example.com'], expiresAt: new Date(Date.now() - 1000).toISOString() })
    expect(made.status, made.text).toBe(200)
    expect((await w.app.owner(`/api/relay/recordings/${REC_BOB}`, 'PUT')).status).toBe(200)
    const bob = await open((await tokensFor(w, 'bob@example.com')).access)
    const listed = await call(bob.client, 'formrec_relay_list')
    expect(listed.data.items.map((i: { title: string }) => i.title)).not.toContain('Bob only budget talk')
    await bob.close()
  })
})

describe('writes as the signed-in person', () => {
  it('a comment and a reaction land on the relay as that person and reach the owner on the next sync', async () => {
    const alice = await open((await tokensFor(w, 'alice@example.com')).access)
    const made = await call(alice.client, 'formrec_relay_comment', { shareId: id(REC_ALICE), text: 'Great point about the crossing', atMs: 2500 })
    expect(made.ok).toBe(true)
    expect(made.data).toMatchObject({ author: 'Alice', text: 'Great point about the crossing', atMs: 2500 })
    const reply = await call(alice.client, 'formrec_relay_comment', { shareId: id(REC_ALICE), text: 'And a reply', parentId: made.data.id })
    expect(reply.data.parentId).toBe(made.data.id)
    const react = await call(alice.client, 'formrec_relay_react', { shareId: id(REC_ALICE), kind: 'clap', atMs: 3000 })
    expect(react.data).toMatchObject({ kind: 'clap', atMs: 3000, author: 'Alice' })
    const read = await call(alice.client, 'formrec_relay_comments', { shareId: id(REC_ALICE) })
    expect(read.data.comments.map((c: { text: string }) => c.text)).toEqual(['Great point about the crossing', 'And a reply'])
    expect(read.data.reactions).toHaveLength(1)
    const got = await call(alice.client, 'formrec_relay_get', { shareId: id(REC_ALICE) })
    expect(got.data).toMatchObject({ commentCount: 2, reactionCount: 1 })
    expect((await call(alice.client, 'formrec_relay_react', { shareId: id(REC_ALICE), kind: 'nope', atMs: 1 })).ok).toBe(false)
    expect((await call(alice.client, 'formrec_relay_comment', { shareId: id(REC_ALICE), text: '   ' })).ok).toBe(false)

    const synced = await w.app.owner('/api/relay/sync', 'POST')
    expect(synced.status).toBe(200)
    const local = (await w.app.app.features.library.get(REC_ALICE))!
    expect(local.id).toBe(REC_ALICE)
    const engage = await w.app.owner(`/api/engage/rec/${REC_ALICE}`)
    const texts = (engage.body.comments as { text: string; authorName: string }[]).map((c) => `${c.authorName}: ${c.text}`)
    expect(texts).toContain('Alice: Great point about the crossing')
    expect(texts).toContain('Alice: And a reply')
    await alice.close()
  })

  it('another person sees comments only on what they may open, and writes are rate limited per person', async () => {
    const carol = await open((await tokensFor(w, 'carol@example.com')).access)
    let refused = 0
    for (let i = 0; i < 34; i++) {
      const r = await call(carol.client, 'formrec_relay_react', { shareId: id(REC_LINK), kind: 'like', atMs: i })
      if (!r.ok) refused += 1
    }
    expect(refused).toBeGreaterThanOrEqual(4)
    await carol.close()
  })
})

describe('the owner', () => {
  it('sees insights; anyone else is told it is for the owner', async () => {
    const other = await open((await tokensFor(w, 'alice@example.com')).access)
    const denied = await call(other.client, 'formrec_relay_insights')
    expect(denied.ok).toBe(false)
    expect(denied.text).toContain('only the owner')
    await other.close()

    const owner = await open((await tokensFor(w, OWNER_EMAIL)).access)
    const all = await call(owner.client, 'formrec_relay_list')
    expect(all.data.total).toBe(4)
    const insights = await call(owner.client, 'formrec_relay_insights')
    expect(insights.ok).toBe(true)
    expect(insights.data.recordings).toHaveLength(4)
    const alice = insights.data.recordings.find((r: { shareId: string }) => r.shareId === id(REC_ALICE))
    expect(alice).toMatchObject({ title: 'Alice only design review', comments: 2, reactions: 1 })
    const one = await call(owner.client, 'formrec_relay_insights', { shareId: id(REC_ALICE) })
    expect(one.data.recordings[0].viewers).toBeDefined()
    expect((await call(owner.client, 'formrec_relay_get', { shareId: id(REC_BOB) })).ok).toBe(true)
    await owner.close()
  })
})

describe('revocation from Settings', () => {
  it('revoking a connected agent stops its next call, and the list shows it before', async () => {
    const t = await tokensFor(w, 'dave@example.com')
    const { client, close } = await open(t.access)
    expect((await call(client, 'formrec_relay_list')).ok).toBe(true)
    const status = await w.app.owner('/api/relay/remote')
    expect(status.body.owner).toBe(true)
    const mine = (status.body.agents as { grantId: string; email: string }[]).find((a) => a.email === 'dave@example.com')!
    expect(mine).toBeDefined()
    const revoked = await w.app.owner(`/api/relay/remote/clients/${mine.grantId}`, 'DELETE')
    expect(revoked.status).toBe(200)
    expect((revoked.body.agents as { email: string }[]).some((a) => a.email === 'dave@example.com')).toBe(false)
    await expect(client.callTool({ name: 'formrec_relay_list', arguments: {} })).rejects.toThrow()
    await close().catch(() => undefined)
    const again = await request(`${base}/oauth/token`, 'POST', form({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: 'x' }), FORM)
    expect(again.status).toBe(401)
  })
})

/** The SDK's own OAuth client: it finds the authorization server from the 401, registers itself and exchanges the code. */
class MemoryProvider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined
  saved: OAuthTokens | undefined
  verifier = ''
  authUrl: URL | undefined
  get redirectUrl(): string { return REDIRECT }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'SDK test client', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }
  }
  clientInformation(): OAuthClientInformationMixed | undefined { return this.info }
  saveClientInformation(info: OAuthClientInformationMixed): void { this.info = info }
  tokens(): OAuthTokens | undefined { return this.saved }
  saveTokens(tokens: OAuthTokens): void { this.saved = tokens }
  redirectToAuthorization(url: URL): void { this.authUrl = url }
  saveCodeVerifier(v: string): void { this.verifier = v }
  codeVerifier(): string { return this.verifier }
}

describe('a client that knows nothing but the URL', () => {
  it('the SDK discovers the authorization server, registers, is sent to sign in and ends up calling a tool', async () => {
    const provider = new MemoryProvider()
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider })
    await expect(new Client({ name: 'sdk', version: '1' }).connect(transport)).rejects.toThrow()
    expect(provider.info?.client_id).toMatch(/^frc_/)
    const url = provider.authUrl!
    expect(url.origin + url.pathname).toBe(`${base}/oauth/authorize`)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('resource')).toBe(`${base}/mcp`)
    const session = await w.session('alice@example.com')
    const page = await request(url.toString(), 'GET', undefined, { Cookie: session })
    const pending = page.headers['set-cookie']!.map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_oauth='))!
    const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
    const done = await request(`${base}/oauth/consent`, 'POST', form({ req, decision: 'approve' }), { ...FORM, Cookie: `${session}; ${pending}` })
    const back = new URL(done.headers.location!)
    expect(back.searchParams.get('state')).toBe(url.searchParams.get('state'))
    await transport.finishAuth(back.searchParams.get('code')!)
    expect(provider.saved?.access_token).toMatch(/^frm_at_/)
    const client = new Client({ name: 'sdk', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }))
    const listed = await call(client, 'formrec_relay_list')
    expect(listed.data.items.map((i: { title: string }) => i.title)).toEqual(['Alice only design review'])
    await client.close()
  })
})

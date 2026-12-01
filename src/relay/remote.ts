/**
 * The relay's MCP endpoints for remote agents, behind OAuth (oauth.ts):
 *   /mcp          Streamable HTTP MCP over what is published here, as the person who signed in (mcp-tools.ts). One MCP
 *                 server per grant, so a session never speaks for another person; the SDK's transport (src/mcp/http.ts).
 *   /mcp/bridge   the owner's computer: every JSON-RPC message goes to the FormRec app that keeps a long poll open to
 *                 this relay (bridge.ts) and its answer comes back. Only the owner's address, only while the owner has
 *                 turned the bridge on; an offline computer answers HTTP 503 with a JSON-RPC error saying so.
 * Every request carries Authorization: Bearer <access token> (never in the URL); the token must be live, issued for this
 * exact endpoint (RFC 8707 audience) and not revoked; otherwise 401 with WWW-Authenticate pointing at the protected
 * resource metadata (RFC 9728) or 403 insufficient_scope. Requests with a browser Origin are refused: agents are programs.
 * The signed owner-key routes the app uses are `api` (bridge poll and reply, the bridge switch, the list of grants).
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { createMcpHttp, type McpHttp } from '../mcp/http.js'
import { sendJson } from '../server/http.js'
import { BridgeConfigSchema, BridgeHub, BridgeOffline, BridgeTimeout, POLL_HOLD_MS, readBridgeConfig, writeBridgeConfig } from './bridge.js'
import { OAuthServer, type EndpointPath } from './oauth.js'
import type { Grant, OAuthStore } from './oauth-store.js'
import { registerRelayTools, type RelayToolEnv } from './mcp-tools.js'
import type { RelayKey } from './auth.js'
import { RelayError } from './store.js'

const INSTRUCTIONS = 'FormREC relay: recordings published on this relay, as the person who signed in. Start with formrec_relay_list or formrec_relay_search; a recording is named by its share id. You see only what that person could open themselves.'
const MAX_BODY = 4 * 1024 * 1024
const IDLE_MS = 10 * 60_000
const MAX_INSTANCES = 100

export interface RemoteOptions {
  dataDir: string
  oauth: OAuthServer
  store: OAuthStore
  hub: BridgeHub
  tools: Omit<RelayToolEnv, 'isOwner'>
  version: string
  clientIp(req: IncomingMessage): string
  now(): Date
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, id: unknown = null, headers: Record<string, string> = {}): void {
  if (res.headersSent) return void res.destroy()
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id }))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += (part as Buffer).length
    if (size > MAX_BODY) throw new RelayError(413, 'request body too large')
    chunks.push(part as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new RelayError(400, 'the body is not JSON')
  }
}

const Message = z.object({ jsonrpc: z.literal('2.0'), method: z.string().optional(), id: z.union([z.string(), z.number()]).optional() }).passthrough()

interface Instance { mcp: McpHttp; seen: number }

export class Remote {
  private instances = new Map<string, Instance>()
  private bridgeSessions = new Map<string, { grantId: string; seen: number }>()
  private sweeper: NodeJS.Timeout

  constructor(private readonly o: RemoteOptions) {
    this.sweeper = setInterval(() => void this.sweep(), 60_000)
    this.sweeper.unref()
  }

  private async sweep(): Promise<void> {
    const t = this.o.now().getTime()
    for (const [id, i] of this.instances) if (i.mcp.sessions() === 0 && t - i.seen > IDLE_MS) await this.drop(id)
    for (const [id, s] of this.bridgeSessions) if (t - s.seen > 30 * 60_000) this.bridgeSessions.delete(id)
  }

  private async drop(grantId: string): Promise<void> {
    const i = this.instances.get(grantId)
    this.instances.delete(grantId)
    await i?.mcp.close().catch(() => undefined)
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper)
    this.o.hub.dropAll()
    await Promise.allSettled([...this.instances.keys()].map((id) => this.drop(id)))
  }

  private instance(grant: Grant): McpHttp {
    const have = this.instances.get(grant.grantId)
    if (have) {
      have.seen = this.o.now().getTime()
      return have.mcp
    }
    if (this.instances.size >= MAX_INSTANCES) {
      const oldest = [...this.instances.entries()].sort((a, b) => a[1].seen - b[1].seen)[0]
      if (oldest) void this.drop(oldest[0])
    }
    const env: RelayToolEnv = { ...this.o.tools, isOwner: async (email) => {
      const bridge = await readBridgeConfig(this.o.dataDir)
      return bridge.ownerEmail !== '' && bridge.ownerEmail === email
    } }
    const mcp = createMcpHttp({
      build: () => {
        const server = new McpServer({ name: 'formrec-relay', version: this.o.version }, { instructions: INSTRUCTIONS })
        registerRelayTools(server, env, { email: grant.email, scope: grant.scope })
        return server
      },
      // The relay checked the OAuth token itself; the SDK handler gets the marker it was told to accept.
      tokens: async () => [INTERNAL],
      allowedOrigins: () => [],
      allowedHosts: () => ['*'],
      jsonResponse: true,
    })
    this.instances.set(grant.grantId, { mcp, seen: this.o.now().getTime() })
    return mcp
  }

  /** Answers /mcp and /mcp/bridge; false for any other path. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const endpoint = url.pathname === '/mcp' ? '/mcp' : url.pathname === '/mcp/bridge' ? '/mcp/bridge' : undefined
    if (!endpoint) return false
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      await this.serve(req, res, endpoint)
    } catch (error) {
      if (error instanceof RelayError) rpcError(res, error.status, -32000, error.message)
      else rpcError(res, 500, -32603, 'something went wrong on the relay')
    }
    return true
  }

  private async serve(req: IncomingMessage, res: ServerResponse, endpoint: EndpointPath): Promise<void> {
    const method = req.method ?? 'GET'
    if (method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
      return void res.writeHead(204).end()
    }
    const bearer = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.headers.authorization ?? '')?.[1]
    if (!bearer) return rpcError(res, 401, -32001, 'sign in: send Authorization: Bearer <access token>; see the WWW-Authenticate header', null, { 'WWW-Authenticate': this.o.oauth.challenge(endpoint) })
    const grant = await this.o.store.verify(bearer, this.o.oauth.resource(endpoint))
    if (!grant) return rpcError(res, 401, -32001, 'the access token is not valid for this endpoint, has expired or was revoked', null, { 'WWW-Authenticate': this.o.oauth.challenge(endpoint, 'invalid_token') })
    if (req.headers.origin !== undefined) return rpcError(res, 403, -32000, 'this origin may not use the MCP endpoint')
    const needed = endpoint === '/mcp' ? ['formrec.read', 'formrec.write'] : ['formrec.bridge']
    if (!grant.scope.some((s) => needed.includes(s))) return rpcError(res, 403, -32001, 'the token\'s scope does not allow this endpoint', null, { 'WWW-Authenticate': this.o.oauth.challenge(endpoint, 'insufficient_scope') })
    if (endpoint === '/mcp') {
      req.headers.authorization = `Bearer ${INTERNAL}`
      return this.instance(grant).handle(req, res)
    }
    return this.bridge(req, res, grant)
  }

  // ---- /mcp/bridge --------------------------------------------------------------------------------------------

  private async bridge(req: IncomingMessage, res: ServerResponse, grant: Grant): Promise<void> {
    const method = req.method ?? 'GET'
    if (method !== 'POST' && method !== 'DELETE') return rpcError(res, 405, -32000, 'method not allowed', null, { Allow: 'POST, DELETE' })
    const config = await readBridgeConfig(this.o.dataDir)
    if (!config.enabled) return rpcError(res, 403, -32000, 'the owner has turned the bridge off in FormREC, Settings, Agents')
    if (config.ownerEmail === '' || grant.email !== config.ownerEmail) return rpcError(res, 403, -32000, 'only the owner of this relay may use the bridge')
    const header = req.headers['mcp-session-id']
    const known = (Array.isArray(header) ? header[0] : header) ?? ''
    if (method === 'DELETE') {
      const session = this.bridgeSessions.get(known)
      if (!session || session.grantId !== grant.grantId) return rpcError(res, 404, -32001, 'unknown or expired session: initialize again')
      this.bridgeSessions.delete(known)
      await this.o.hub.call(known, 'close', undefined, 10_000).catch(() => undefined)
      return void res.writeHead(200).end()
    }
    const body = await readJson(req)
    const batch = Array.isArray(body)
    const messages = (batch ? body : [body]).map((m) => Message.safeParse(m))
    if (messages.length === 0 || messages.length > 32 || messages.some((m) => !m.success)) return rpcError(res, 400, -32600, 'send a JSON-RPC 2.0 message')
    const parsed = messages.map((m) => (m as { data: z.infer<typeof Message> }).data)
    const first = parsed[0]!
    let session = known
    if (parsed.some((m) => m.method === 'initialize')) {
      session = randomUUID()
      this.bridgeSessions.set(session, { grantId: grant.grantId, seen: this.o.now().getTime() })
      res.setHeader('Mcp-Session-Id', session)
    } else {
      const have = this.bridgeSessions.get(known)
      if (!have || have.grantId !== grant.grantId) return rpcError(res, 404, -32001, 'unknown or expired session: initialize again', first.id ?? null)
      have.seen = this.o.now().getTime()
    }
    const answers: unknown[] = []
    for (const message of parsed) {
      try {
        const reply = await this.o.hub.call(session, 'rpc', message)
        if (reply.status !== undefined && reply.status >= 400) {
          if (reply.status === 404) this.bridgeSessions.delete(session)
          return rpcError(res, reply.status === 404 ? 404 : 502, -32001, reply.error ?? 'the computer could not answer', message.id ?? null)
        }
        if (reply.response !== undefined) answers.push(reply.response)
      } catch (error) {
        if (error instanceof BridgeOffline) return rpcError(res, 503, -32001, error.message, message.id ?? null, { 'Retry-After': '30' })
        if (error instanceof BridgeTimeout) return rpcError(res, 504, -32001, error.message, message.id ?? null)
        throw error
      }
    }
    if (answers.length === 0) return void res.writeHead(202).end()
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(batch ? answers : answers[0]))
  }

  // ---- the owner's computer: /relay-api/bridge and /relay-api/grants ---------------------------------------------

  /** The owner-key routes (api.ts hands them over after the signature check); false when the path is not one of these. */
  async api(req: IncomingMessage, res: ServerResponse, key: RelayKey, parts: string[], read: <T>(schema: z.ZodType<T>) => Promise<T>): Promise<boolean> {
    const method = req.method ?? 'GET'
    const [, a, b] = parts
    if (a !== 'bridge' && a !== 'grants') return false
    if (!key.owner) throw new RelayError(403, 'only the owner key may do this')
    if (a === 'grants') {
      if (method === 'GET' && !b) {
        const grants = await this.o.store.grants()
        return sendJson(res, 200, { grants: grants.map((g) => ({ grantId: g.grantId, clientName: g.clientName, email: g.email, scope: g.scope, resource: g.resource, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt })) }), true
      }
      if (method === 'DELETE' && b) {
        const ended = await this.o.store.revoke(b)
        if (!ended) throw new RelayError(404, 'no such connection')
        void this.drop(b)
        return sendJson(res, 200, { revoked: b }), true
      }
      return false
    }
    if (!b && method === 'GET') return sendJson(res, 200, { ...(await readBridgeConfig(this.o.dataDir)), online: this.o.hub.online() }), true
    if (!b && method === 'PUT') {
      const saved = await writeBridgeConfig(this.o.dataDir, await read(BridgeConfigSchema))
      if (!saved.enabled) this.o.hub.dropAll()
      return sendJson(res, 200, { ...saved, online: this.o.hub.online() }), true
    }
    if (b === 'poll' && method === 'POST') {
      await read(z.object({}).passthrough())
      const calls = await this.o.hub.poll(POLL_HOLD_MS, (cb) => res.on('close', cb))
      return sendJson(res, 200, { calls }), true
    }
    if (b === 'reply' && method === 'POST') {
      const body = await read(z.object({ id: z.string().max(40), response: z.unknown().optional(), status: z.number().int().min(100).max(599).optional(), error: z.string().max(400).optional() }))
      return sendJson(res, 200, { delivered: this.o.hub.reply(body.id, { response: body.response, status: body.status, error: body.error }) }), true
    }
    return false
  }
}

/** The marker the relay hands the SDK handler after it checked the OAuth token (never leaves the process). */
const INTERNAL = `rl-${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`

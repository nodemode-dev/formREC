/**
 * MCP over Streamable HTTP: the same tools as `formrec mcp` (stdio), for agents that connect by URL. Two homes, one
 * handler:
 *
 *   formrec mcp --http [--port 8775] [--host 127.0.0.1]   `serveMcpHttp`: its own loopback server, answers /mcp only
 *   /mcp on the main server (formrec serve, the desktop app)   `createMcpHttp` mounted by src/server/http.ts
 *
 * The protocol is the SDK's StreamableHTTPServerTransport: POST carries JSON-RPC (answered as an SSE stream, or as one
 * JSON body in `jsonResponse` mode), GET opens the stream for server messages, DELETE ends the session; a session is
 * the `Mcp-Session-Id` header the server returns to `initialize`, and each session has its own McpServer built by
 * `build` (src/mcp/server.ts buildServer), so sessions never share state.
 *
 * Guards, in order, before the SDK sees anything: the Host header must be a loopback name (DNS rebinding) or the
 * address this server was asked to listen on; a browser Origin must be one of the app's own (none for the standalone
 * server); `Authorization: Bearer` must be the MCP token (src/mcp/token.ts) or, inside the app, the run's token;
 * request bodies are capped and must arrive in time; sessions are capped and expire when idle. The query string never
 * carries a credential.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import { remoteGate } from './consent.js'
import { remoteCaller } from '../window/bridge.js'
import { hostAllowed } from '../server/http.js'
import { tokenMatches } from '../server/token.js'
import { buildServer } from './server.js'
import { mcpToken } from './token.js'
import type { ToolDeps } from './tools.js'

export const DEFAULT_MCP_PORT = 8775
export const MCP_PATH = '/mcp'
export const MAX_BODY_BYTES = 4 * 1024 * 1024
export const BODY_TIMEOUT_MS = 30_000
export const SESSION_IDLE_MS = 30 * 60 * 1000
export const MAX_SESSIONS = 16

export interface McpHttpOptions {
  /** One McpServer per session. */
  build(): McpServer
  /** The bearer tokens accepted right now (asked on every request, so a rotation takes effect at once). */
  tokens(): Promise<string[]>
  /** Browser origins allowed (the app's own); a request with any other Origin is refused. */
  allowedOrigins(): string[]
  /** Host header names allowed besides the loopback names ("*": any, for a server bound to every address). */
  allowedHosts?(): string[]
  /** Answer each POST with one JSON body instead of an SSE stream. */
  jsonResponse?: boolean
  maxBodyBytes?: number
  bodyTimeoutMs?: number
  idleMs?: number
  maxSessions?: number
}

export interface McpHttp {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** Open sessions. */
  sessions(): number
  close(): Promise<void>
}

interface Session {
  transport: StreamableHTTPServerTransport
  server: McpServer
  seen: number
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }))
}

function hostName(host: string | undefined): string {
  return (host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
}

class BodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function readBody(req: IncomingMessage, limit: number, timeoutMs: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) throw new BodyError(413, 'request body too large')
  const chunks: Buffer[] = []
  let size = 0
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BodyError(408, 'request body did not arrive in time')), timeoutMs)
  })
  const read = (async () => {
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > limit) throw new BodyError(413, 'request body too large')
      chunks.push(chunk as Buffer)
    }
  })()
  try {
    await Promise.race([read, timeout])
  } finally {
    clearTimeout(timer)
    read.catch(() => undefined)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BodyError(400, 'the body is not JSON')
  }
}

export function createMcpHttp(opts: McpHttpOptions): McpHttp {
  const sessions = new Map<string, Session>()
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS
  const limit = opts.maxBodyBytes ?? MAX_BODY_BYTES
  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs
    for (const [id, s] of sessions) if (s.seen < cutoff) void drop(id)
  }, Math.max(1000, Math.min(idleMs, 60_000)))
  sweep.unref()

  async function drop(id: string): Promise<void> {
    const s = sessions.get(id)
    if (!s) return
    sessions.delete(id)
    await s.transport.close().catch(() => undefined)
    await s.server.close().catch(() => undefined)
  }

  async function open(): Promise<Session> {
    const server = opts.build()
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: opts.jsonResponse === true,
      onsessioninitialized: (id) => {
        sessions.set(id, session)
      },
      onsessionclosed: (id) => {
        void drop(id)
      },
    })
    const session: Session = { transport, server, seen: Date.now() }
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId)
    }
    await server.connect(transport)
    return session
  }

  /** Whether the request may continue; answers it itself when not. */
  async function guard(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const host = hostName(req.headers.host)
    if (!hostAllowed(req.headers.host) && !(opts.allowedHosts?.() ?? []).some((h) => h === '*' || h.toLowerCase() === host)) {
      rpcError(res, 421, -32000, 'formrec answers on loopback names only')
      return false
    }
    const origin = req.headers.origin
    if (origin !== undefined && !opts.allowedOrigins().includes(origin)) {
      rpcError(res, 403, -32000, 'this origin may not use the MCP endpoint')
      return false
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (!(await opts.tokens()).some((t) => tokenMatches(t, bearer))) {
      rpcError(res, 401, -32001, 'missing or wrong token: send Authorization: Bearer <MCP token>', { 'WWW-Authenticate': 'Bearer realm="formrec-mcp"' })
      return false
    }
    return true
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!(await guard(req, res))) return
    const method = req.method ?? 'GET'
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return rpcError(res, 405, -32000, 'method not allowed', { Allow: 'GET, POST, DELETE' })
    }
    const header = req.headers['mcp-session-id']
    const id = Array.isArray(header) ? header[0] : header
    let session = id === undefined ? undefined : sessions.get(id)
    if (id !== undefined && !session) return rpcError(res, 404, -32001, 'unknown or expired session: initialize again')
    const body = method === 'POST' ? await readBody(req, limit, opts.bodyTimeoutMs ?? BODY_TIMEOUT_MS) : undefined
    if (!session) {
      if (method !== 'POST' || !isInitializeRequest(body)) return rpcError(res, 400, -32000, 'send initialize first, with no session id')
      if (sessions.size >= (opts.maxSessions ?? MAX_SESSIONS)) return rpcError(res, 503, -32000, 'too many MCP sessions open')
      session = await open()
    }
    session.seen = Date.now()
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    ;(req as IncomingMessage & { auth?: AuthInfo }).auth = { token: bearer, clientId: 'formrec', scopes: [] }
    await session.transport.handleRequest(req, res, body)
  }

  return {
    async handle(req, res) {
      try {
        await route(req, res)
      } catch (error) {
        if (error instanceof BodyError) rpcError(res, error.status, -32000, error.message)
        else rpcError(res, 500, -32603, (error as Error).message)
      }
    },
    sessions: () => sessions.size,
    async close() {
      clearInterval(sweep)
      await Promise.allSettled([...sessions.keys()].map(drop))
    },
  }
}

export interface McpHttpServerOptions {
  deps: ToolDeps
  version: string
  dataDir: string
  port?: number
  host?: string
  jsonResponse?: boolean
  /** Tokens accepted besides the MCP token (tests). */
  extraTokens?: string[]
}

export interface McpHttpServer {
  server: http.Server
  url: string
  /** The MCP token (also in <data>/mcp/token). */
  token: string
  port: number
  mcp: McpHttp
  close(): Promise<void>
}

/** `formrec mcp --http`: its own server on loopback by default; /mcp is the only path it answers. */
export async function serveMcpHttp(o: McpHttpServerOptions): Promise<McpHttpServer> {
  const host = o.host ?? '127.0.0.1'
  const token = await mcpToken(o.dataDir)
  const wildcard = host === '0.0.0.0' || host === '::'
  const mcp = createMcpHttp({
    // Window commands reach the running app's window over its loopback API (window/bridge.ts remoteCaller).
    build: () => buildServer({ ...o.deps, window: o.deps.window ?? remoteCaller(o.dataDir) }, o.version, {}, remoteGate(o.dataDir)),
    tokens: async () => [await mcpToken(o.dataDir), ...(o.extraTokens ?? [])],
    allowedOrigins: () => [],
    allowedHosts: () => [wildcard ? '*' : host],
    jsonResponse: o.jsonResponse,
  })
  const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname !== MCP_PATH) return rpcError(res, 404, -32000, `the MCP endpoint is ${MCP_PATH}`)
    void mcp.handle(req, res)
  })
  server.headersTimeout = 15_000
  server.requestTimeout = 60_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(o.port ?? DEFAULT_MCP_PORT, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : (o.port ?? DEFAULT_MCP_PORT)
  const shown = host.includes(':') ? `[${host}]` : host
  return {
    server,
    url: `http://${shown}:${port}${MCP_PATH}`,
    token,
    port,
    mcp,
    async close() {
      await mcp.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * The agents feature: Settings > Agents connects Claude Code, Codex, Cursor, Claude Desktop and VS Code to FormRec in
 * one click, with the exact text to paste for each and whether each is connected. Loopback only, behind the run's
 * token like every /api route.
 *
 *   GET  /api/agents           { server, clients: [{ id, name, config, found, state, snippet, http? }], tools: [names],
 *                                http: { url, token } }   http: this server's /mcp endpoint and the MCP token
 *                              relay: { connected, url?, bridgeUrl?, owner?, clients: [{ id, state, snippet }] }   the
 *                                connected relay's MCP endpoint, for agents that sign in with OAuth (no token)
 *   POST /api/agents/install   { client, transport?: "stdio" | "http" | "relay" } -> { said: [lines], clients, relay }
 *                                writes that client's config, with a backup ("relay": the relay's /mcp as formrec-relay)
 *   POST /api/agents/mcp-token/rotate   -> { http, clients }   a new MCP token; the old one stops working at once
 *   POST /api/agents/player-links/rotate   -> { rotated: true }   every player link given so far stops working at once
 *                                (server/player-link.ts); Settings and the window's command call it on demand
 *
 * The logic is src/agents/clients.ts, shared with `formrec agents` (src/cli.ts).
 */
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Feature, FeatureContext } from '../types.js'
import { CLIENT_IDS, clientStatus, currentEnv, findRoot, HTTP_CLIENT_IDS, installClient, installHttpClient, isHttpClient, serverEntry, which, type Env, type HttpEndpoint } from '../../agents/clients.js'
import { locate, locateFound, toolEnv } from '../../dock/programs.js'
import { installRelayClient, relaySnippet, relayState } from '../../agents/relay-clients.js'
import { mcpToken, rotateMcpToken } from '../../mcp/token.js'
import { rotatePlayerLinks } from '../../server/player-link.js'
import { readConnection } from '../relay/state.js'
import { readJsonBody } from '../../server/files.js'
import { version } from '../../version.js'
import type { ServerResponse } from 'node:http'
import { requireWindow } from '../../server/window-key.js'

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

const InstallBody = z.object({ client: z.enum(CLIENT_IDS), transport: z.enum(['stdio', 'http', 'relay']).optional() }).strict()

/** The connected relay's MCP endpoint and, per client, whether it is set up and what to paste. */
async function relayInfo(ctx: FeatureContext) {
  const conn = await readConnection(ctx.dataDir)
  if (!conn) return { connected: false, clients: [] as { id: string; state: string; snippet: string }[] }
  const url = `${conn.url}/mcp`
  const e = currentEnv()
  return {
    connected: true, url, bridgeUrl: `${conn.url}/mcp/bridge`, owner: conn.owner,
    clients: HTTP_CLIENT_IDS.map((id) => ({ id, state: relayState(id, url, e), snippet: relaySnippet(id, url, e.platform) })),
  }
}

/** This server's own MCP endpoint and token, as Settings shows them. */
async function endpoint(ctx: FeatureContext): Promise<HttpEndpoint> {
  return { url: `http://127.0.0.1:${ctx.port() ?? 8770}/mcp`, token: await mcpToken(ctx.dataDir) }
}

let toolNames: Promise<string[]> | undefined

/** The tool names, from an in-process MCP server built the way `formrec mcp` builds it (core first, then features). */
async function listTools(ctx: FeatureContext): Promise<string[]> {
  const { buildServer } = await import('../../mcp/server.js')
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = buildServer({ library: ctx.library }, version())
  await server.connect(a)
  const client = new Client({ name: 'formrec-settings', version: '1' })
  try {
    await client.connect(b)
    return (await client.listTools()).tools.map((t) => t.name)
  } finally {
    await client.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  }
}

interface Located { e: Env; find: (bin: string) => string | undefined; claudeBin: string | null }

/**
 * This account, with claude and codex found the way the dock finds them (src/dock/lookup.ts: the engine's PATH, the
 * known install folders, the login shell's PATH), not by the engine's PATH alone: the desktop app started from the
 * Finder or the Dock has launchd's short PATH. The claude command then runs with that PATH (Env.toolEnv). wait: a
 * Connect press, which may wait for the shell to be asked again when claude is missing; a status read does not.
 */
async function located(wait: boolean): Promise<Located> {
  const e = currentEnv()
  const look = (kind: 'claude' | 'codex'): Promise<string | undefined> => (wait ? locate(kind) : locateFound(kind).then((f) => f.file))
  const [claude, codex] = await Promise.all([look('claude'), look('codex')])
  const files: Record<string, string | undefined> = { claude, codex }
  return {
    e: { ...e, toolEnv: await toolEnv(claude) },
    find: (bin) => (bin in files ? files[bin] : which(bin)),
    claudeBin: claude ?? null,
  }
}

async function state(ep: HttpEndpoint, at?: Located) {
  const { e, find } = at ?? (await located(false))
  const entry = serverEntry({ root: findRoot(), e })
  return { entry, clients: clientStatus(entry, e, find, ep) }
}

export const feature: Feature = {
  id: 'agents',
  routes: (ctx) => async (req, res, parts) => {
    if (parts[1] !== 'agents') return false
    const method = req.method ?? 'GET'
    // Connecting an agent, rotating its token or the player links: the window's choices (src/server/window-key.ts).
    if (method !== 'GET' && !requireWindow(ctx.window, req, res)) return true
    if (parts.length === 2 && method === 'GET') {
      toolNames ??= listTools(ctx).catch(() => [])
      const http = await endpoint(ctx)
      const { entry, clients } = await state(http)
      sendJson(res, 200, { server: entry, clients, tools: await toolNames, http, relay: await relayInfo(ctx) })
      return true
    }
    if (parts.length === 4 && parts[2] === 'mcp-token' && parts[3] === 'rotate' && method === 'POST') {
      await rotateMcpToken(ctx.dataDir)
      const http = await endpoint(ctx)
      sendJson(res, 200, { http, clients: (await state(http)).clients })
      return true
    }
    if (parts.length === 4 && parts[2] === 'player-links' && parts[3] === 'rotate' && method === 'POST') {
      await rotatePlayerLinks(ctx.dataDir)
      sendJson(res, 200, { rotated: true })
      return true
    }
    if (parts.length === 3 && parts[2] === 'install' && method === 'POST') {
      const parsed = InstallBody.safeParse(await readJsonBody(req, 4096).catch(() => undefined))
      if (!parsed.success) {
        sendJson(res, 400, { error: `send { "client": ${CLIENT_IDS.map((c) => `"${c}"`).join(' | ')} }` })
        return true
      }
      const { e, find, claudeBin } = await located(parsed.data.client === 'claude')
      const entry = serverEntry({ root: findRoot(), e })
      const http = await endpoint(ctx)
      try {
        const id = parsed.data.client
        if (parsed.data.transport === 'relay') {
          const relay = await relayInfo(ctx)
          if (!relay.connected || !relay.url) sendJson(res, 409, { error: 'not connected to a relay; connect one in Settings, Relay' })
          else if (!isHttpClient(id)) sendJson(res, 400, { error: `${id} cannot connect to a relay` })
          else {
            const said = installRelayClient(id, { url: relay.url, e, claudeBin })
            sendJson(res, 200, { said, clients: clientStatus(entry, e, find, http), relay: await relayInfo(ctx) })
          }
          return true
        }
        if (parsed.data.transport === 'http' && !isHttpClient(id)) {
          sendJson(res, 400, { error: `${id} cannot connect over HTTP` })
          return true
        }
        const said = parsed.data.transport === 'http' && isHttpClient(id) ? installHttpClient(id, { ep: http, e, claudeBin }) : installClient(id, { root: findRoot(), entry, e, claudeBin })
        sendJson(res, 200, { said, clients: clientStatus(entry, e, find, http) })
      } catch (error) {
        sendJson(res, 500, { error: (error as Error).message })
      }
      return true
    }
    return false
  },
}

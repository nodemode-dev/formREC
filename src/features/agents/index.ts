/**
 * The agents feature: Settings > Agents connects Claude Code, Codex, Cursor, Claude Desktop and VS Code to FormRec in
 * one click, with the exact text to paste for each and whether each is connected. Loopback only, behind the run's
 * token like every /api route.
 *
 *   GET  /api/agents           { server, clients: [{ id, name, config, found, state, snippet }], tools: [names] }
 *   POST /api/agents/install   { client } -> { said: [lines], clients }   writes that client's config, with a backup
 *
 * The logic is src/agents/clients.ts, shared with `formrec agents` (src/cli.ts).
 */
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Feature, FeatureContext } from '../types.js'
import { CLIENT_IDS, clientStatus, currentEnv, findRoot, installClient, serverEntry } from '../../agents/clients.js'
import { readJsonBody } from '../../server/files.js'
import { version } from '../../version.js'
import type { ServerResponse } from 'node:http'

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

const InstallBody = z.object({ client: z.enum(CLIENT_IDS) }).strict()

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

function state() {
  const e = currentEnv()
  const entry = serverEntry({ root: findRoot(), e })
  return { entry, clients: clientStatus(entry, e) }
}

export const feature: Feature = {
  id: 'agents',
  routes: (ctx) => async (req, res, parts) => {
    if (parts[1] !== 'agents') return false
    const method = req.method ?? 'GET'
    if (parts.length === 2 && method === 'GET') {
      toolNames ??= listTools(ctx).catch(() => [])
      const { entry, clients } = state()
      sendJson(res, 200, { server: entry, clients, tools: await toolNames })
      return true
    }
    if (parts.length === 3 && parts[2] === 'install' && method === 'POST') {
      const parsed = InstallBody.safeParse(await readJsonBody(req, 4096).catch(() => undefined))
      if (!parsed.success) {
        sendJson(res, 400, { error: `send { "client": ${CLIENT_IDS.map((c) => `"${c}"`).join(' | ')} }` })
        return true
      }
      const e = currentEnv()
      const entry = serverEntry({ root: findRoot(), e })
      try {
        const said = installClient(parsed.data.client, { root: findRoot(), entry, e })
        sendJson(res, 200, { said, clients: clientStatus(entry, e) })
      } catch (error) {
        sendJson(res, 500, { error: (error as Error).message })
      }
      return true
    }
    return false
  },
}

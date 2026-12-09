/**
 * formrec_tunnel { action: status | start | stop }. The MCP process runs apart from the app, so start and stop ask the
 * running app over its loopback API (like formrec_phone); status also works without the app, from the files the app
 * keeps (settings.json, state.json while a tunnel child lives).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mcpToken } from '../../mcp/token.js'
import { liveServers } from '../../store/server-file.js'
import { UPDATES, reply } from '../../mcp/reply.js'
import type { FeatureMcpDeps } from '../types.js'
import { PROVIDERS } from './model.js'
import { liveState, readSettings } from './store.js'

type Fetch = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<{ status: number; json(): Promise<unknown> }>

export const OutputShape = {
  app: z.boolean().describe('whether FormREC is running (start and stop need it)'),
  state: z.enum(['off', 'starting', 'running', 'restarting', 'error']),
  provider: z.enum(PROVIDERS),
  url: z.string().optional().describe('the public address, https://<host>, while the tunnel runs; share links built on it are /v/<shareId>'),
  startedAt: z.string().optional(),
  linkChanges: z.boolean().describe('true for a quick tunnel: its address changes every time it starts'),
  error: z.string().optional(),
  note: z.string(),
}

export async function tunnelTool(dataDir: string, input: { action: 'status' | 'start' | 'stop' }, fetcher: Fetch = fetch as unknown as Fetch): Promise<Record<string, unknown>> {
  // The MCP token, not the run's: it opens only the routes this tool calls (src/server/http.ts AGENT_ROUTES).
  const token = await mcpToken(dataDir)
  const [server] = await liveServers(dataDir, token)
  const settings = await readSettings(dataDir)
  if (!server) {
    const state = await liveState(dataDir)
    if (input.action !== 'status') {
      return { app: false, state: state ? 'running' : 'off', provider: settings.provider, ...(state ? { url: state.url } : {}), linkChanges: settings.provider === 'quick', note: 'FormREC is not running, so the tunnel cannot be started or stopped. Open the app (or run formrec serve), then ask again.' }
    }
    return { app: false, state: state ? 'running' : 'off', provider: settings.provider, ...(state ? { url: state.url, startedAt: state.startedAt } : {}), linkChanges: settings.provider === 'quick', note: state ? 'The tunnel is running.' : 'FormREC is not running and no tunnel is up.' }
  }
  const call = async (path: string, method: string): Promise<any> => {
    const res = await fetcher(`http://127.0.0.1:${server.port}${path}`, { method, headers: { Authorization: `Bearer ${token}` } })
    const json = (await res.json()) as Record<string, unknown>
    if (res.status >= 400) throw new Error(String(json['error'] ?? `HTTP ${res.status}`))
    return json
  }
  const snap = input.action === 'status' ? await call('/api/tunnel', 'GET') : await call(`/api/tunnel/${input.action}`, 'POST')
  const s = snap.status as { state: string; provider: string; url?: string; startedAt?: string; error?: string; linkChanges: boolean }
  const note = s.state === 'running' || s.url
    ? `Share links now start with ${s.url}.${s.linkChanges ? ' A quick tunnel gets a new address every time it starts, so earlier links stop working; always give the person the current one.' : ''}`
    : s.state === 'error' ? `The tunnel did not start: ${s.error ?? 'unknown error'}. Settings, Public link has the install steps and the provider choice.`
      : 'The tunnel is off. Call with action start to get a public address (the person chooses the provider in Settings, Public link).'
  return { app: true, state: s.state, provider: s.provider, ...(s.url ? { url: s.url } : {}), ...(s.startedAt ? { startedAt: s.startedAt } : {}), linkChanges: s.linkChanges, ...(s.error ? { error: s.error } : {}), note }
}

export function registerTunnelTool(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_tunnel', {
    title: 'Public link through a tunnel',
    description: 'Turn the public-link tunnel on or off, or ask where it stands. While it runs, shared recordings also have a public link (https://[tunnel host]/v/[shareId], listed first by formrec_share) that works from anywhere without a server; the recordings stay on this computer and the link works only while FormREC and the tunnel run. The provider (Cloudflare quick or named tunnel, Tailscale Funnel, ngrok, a custom command) is the person\'s choice in Settings, Public link. start waits for the address. A quick tunnel\'s address changes on every start.',
    inputSchema: { action: z.enum(['status', 'start', 'stop']).describe('status: where it stands; start: turn it on and wait for the address; stop: turn it off (public links stop working)') },
    outputSchema: OutputShape,
    annotations: { ...UPDATES, openWorldHint: true },
  }, (input) => reply(() => tunnelTool(deps.dataDir, input), { structured: true }))
}

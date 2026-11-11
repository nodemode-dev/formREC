/**
 * Settings, Agents, "Through the relay": the relay's MCP address for remote agents, the owner's bridge switch and the
 * agents connected through OAuth, with Revoke. Operations over the relay API (src/relay/remote.ts) with this install's key;
 * the loopback routes (routes.ts, /api/relay/remote) and `formrec agents install --relay` share them.
 */
import { z } from 'zod'
import { clientFor, type RelayEnv } from './publish.js'
import { RelayHttpError } from './client.js'
import { readConnection } from './state.js'
import { TOOL_SCOPES } from '../../mcp/scope.js'
import { DenyListSchema, readRemote, writeRemote, type BridgeRuntime, type RemoteSettings } from './bridge.js'

export interface ConnectedAgent {
  grantId: string
  clientName: string
  email: string
  scope: string[]
  createdAt: string
  lastUsedAt?: string
}

export interface RemoteStatus {
  connected: boolean
  /** Whether this install holds the relay's owner key (the bridge and the list of agents need it). */
  owner: boolean
  mcpUrl?: string
  bridgeUrl?: string
  settings: RemoteSettings
  /** Names in the deny list that no tool has. */
  unknownDeny: string[]
  bridge: { running: boolean; online?: boolean; lastCallAt?: string; lastError?: { at: string; message: string } }
  agents: ConnectedAgent[]
  /** Why the relay could not be asked, when it could not. */
  relayError?: string
}

export const BridgeInput = z.object({
  bridge: z.boolean(),
  ownerEmail: z.string().trim().toLowerCase().max(254).optional(),
  scope: z.enum(TOOL_SCOPES).optional(),
  deny: DenyListSchema.optional(),
})

export async function remoteStatus(env: Pick<RelayEnv, 'dataDir' | 'now' | 'fetch'>, bridge: BridgeRuntime): Promise<RemoteStatus> {
  const conn = await readConnection(env.dataDir)
  const settings = await readRemote(env.dataDir)
  const own = bridge.status()
  if (!conn) return { connected: false, owner: false, settings, unknownDeny: [], bridge: { running: false }, agents: [] }
  const base: RemoteStatus = { connected: true, owner: conn.owner, mcpUrl: `${conn.url}/mcp`, bridgeUrl: `${conn.url}/mcp/bridge`, settings, unknownDeny: await bridge.unknownDeny(settings.deny), bridge: { ...own }, agents: [] }
  if (!conn.owner) return base
  try {
    const { client } = await clientFor(env)
    const [config, grants] = await Promise.all([
      client.json<{ online: boolean }>('GET', '/relay-api/bridge'),
      client.json<{ grants: (ConnectedAgent & { clientName: string })[] }>('GET', '/relay-api/grants'),
    ])
    return { ...base, bridge: { ...own, online: config.online }, agents: grants.grants.map((g) => ({ grantId: g.grantId, clientName: g.clientName, email: g.email, scope: g.scope, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt })) }
  } catch (error) {
    return { ...base, relayError: (error as Error).message.slice(0, 300) }
  }
}

/** Turn the bridge on or off (and set the owner's address): the relay first, then here, then the loop looks again. */
export async function setBridge(env: Pick<RelayEnv, 'dataDir' | 'now' | 'fetch'>, bridge: BridgeRuntime, input: z.infer<typeof BridgeInput>): Promise<RemoteSettings> {
  const conn = await readConnection(env.dataDir)
  if (!conn) throw new RelayHttpError(409, 'not connected to a relay; connect one in Settings, Relay')
  if (!conn.owner) throw new RelayHttpError(403, 'only the computer that owns the relay can use the bridge')
  const old = await readRemote(env.dataDir)
  const ownerEmail = input.ownerEmail ?? old.ownerEmail
  if (input.bridge && ownerEmail === '') throw new RelayHttpError(400, 'give the email address you sign in with on the relay; only that account may reach this computer')
  const { client } = await clientFor(env)
  await client.json('PUT', '/relay-api/bridge', { enabled: input.bridge, ownerEmail })
  const saved = await writeRemote(env.dataDir, { bridge: input.bridge, ownerEmail, scope: input.scope ?? old.scope, deny: input.deny ?? old.deny })
  bridge.poke()
  return saved
}

export async function revokeAgent(env: Pick<RelayEnv, 'dataDir' | 'now' | 'fetch'>, grantId: string): Promise<{ revoked: string }> {
  const { client } = await clientFor(env)
  return client.json('DELETE', `/relay-api/grants/${encodeURIComponent(grantId)}`)
}

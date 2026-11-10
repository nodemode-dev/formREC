/**
 * The relay feature's MCP tools: status, publish, unpublish and sync, for an agent that shares recordings. They work on
 * the same files as the app (<data>/relay/), so they answer the same links. This process has no webhooks or desktop
 * notifications: what a sync merges is picked up by the app's own scans (first views) the next time it runs.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { READ_ONLY, reply, WRITES, DESTRUCTIVE, OPEN_WORLD } from '../../mcp/reply.js'
import { EngageStore } from '../engage/store.js'
import type { FeatureMcpDeps } from '../types.js'
import { publishRecording, unpublishRecording, type RelayEnv } from './publish.js'
import { relayStatus } from './service.js'
import { syncOnce } from './sync.js'

const Published = z.object({ recordingId: z.string(), title: z.string(), shareId: z.string(), link: z.string(), publishedAt: z.string() })
const StatusOut = {
  connected: z.boolean().describe('whether this computer is enrolled at a relay'),
  url: z.string().optional().describe('the relay\'s address'),
  name: z.string().optional().describe('how this computer is named on the relay'),
  keyId: z.string().optional().describe('this install\'s key id on the relay'),
  relayId: z.string().optional(),
  owner: z.boolean().optional().describe('whether this install holds the relay\'s owner key'),
  connectedAt: z.string().optional(),
  lastSync: z.string().optional().describe('when the last sync finished (ISO time)'),
  lastError: z.object({ at: z.string(), message: z.string() }).optional().describe('the last sync error, if the last try failed'),
  syncing: z.boolean(),
  published: z.array(Published).describe('recordings published to the relay, with their public links'),
}
const PublishOut = {
  recordingId: z.string(),
  shareId: z.string(),
  url: z.string().describe('the relay\'s address'),
  link: z.string().describe('the public share link on the relay'),
  sent: z.array(z.string()).describe('files uploaded'),
  skipped: z.array(z.string()).describe('files the relay already had'),
}
const UnpublishOut = { removed: z.boolean().describe('false when the relay no longer had it') }
const SyncOut = {
  at: z.string(),
  republished: z.array(z.string()),
  unpublished: z.array(z.string()),
  workspace: z.boolean().describe('whether the workspace policy, branding or people were pushed'),
  pulled: z.number().describe('changes merged from the relay (views, comments, reactions...)'),
  pushed: z.number().describe('local comments, replies, reactions and follows sent up'),
}

export function relayTools(server: McpServer, deps: FeatureMcpDeps, now: () => Date = () => new Date()): void {
  const env = (): RelayEnv => ({ library: deps.library, dataDir: deps.dataDir, now, engage: new EngageStore(deps.library, deps.dataDir, now) })
  server.registerTool('formrec_relay_status', {
    title: 'Relay status',
    description: 'Whether this computer is connected to a relay (a server that makes share links work on the internet), when it last synced, and the recordings published there with their public links.',
    inputSchema: {},
    outputSchema: StatusOut,
    annotations: READ_ONLY,
  }, () => reply(() => relayStatus(env()), { structured: true }))
  server.registerTool('formrec_relay_publish', {
    title: 'Publish a recording to the relay',
    description: 'Put a shared recording on the relay so its share link works for anyone on the internet (privacy, password and people rules still apply there). The recording must be shared first (formrec_share). Returns the public link. Publishing again sends only what changed.',
    inputSchema: { id: z.string().min(1).max(81).describe('the recording id (formrec_list gives them)') },
    outputSchema: PublishOut,
    annotations: { ...OPEN_WORLD, idempotentHint: true },
  }, ({ id }) => reply(() => publishRecording(env(), id), { structured: true }))
  server.registerTool('formrec_relay_unpublish', {
    title: 'Take a recording off the relay',
    description: 'Remove a recording from the relay: its public link stops working at once. The recording stays on this computer and its local share is unchanged.',
    inputSchema: { id: z.string().min(1).max(81).describe('the recording id') },
    outputSchema: UnpublishOut,
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
  }, ({ id }) => reply(() => unpublishRecording(env(), id), { structured: true }))
  server.registerTool('formrec_relay_sync', {
    title: 'Sync with the relay',
    description: 'Republish what changed, push the workspace policy, then bring home what happened on the relay (views, comments, reactions, replies, follows, CTA clicks) and send up this computer\'s comments and replies.',
    inputSchema: {},
    outputSchema: SyncOut,
    annotations: { ...WRITES, openWorldHint: true, idempotentHint: true },
  }, () => reply(() => syncOnce(env()), { structured: true }))
}

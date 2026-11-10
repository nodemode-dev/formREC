/**
 * The relay feature's loopback routes (behind the run's token), for Settings, Relay and the Share dialog:
 *   GET    /api/relay                          status: the connection, last sync, errors and the published list
 *   POST   /api/relay/connect                  { url, code, name? } enroll this install at a relay
 *   DELETE /api/relay                          { unpublish? } forget the relay here
 *   POST   /api/relay/sync                     sync now
 *   GET    /api/relay/keys                     the relay's enrolled keys (owner key)
 *   DELETE /api/relay/keys/:keyId              revoke one (owner key)
 *   GET    /api/relay/recordings/:id           { published, link, codes } for the Share dialog
 *   PUT    /api/relay/recordings/:id           publish (or republish) now
 *   DELETE /api/relay/recordings/:id           unpublish
 *   PUT    /api/relay/apps/:appId              { config } push an integration app's fields to the relay (owner key)
 *   GET    /api/relay/remote                   the relay's MCP address, the bridge switch and its state, the connected agents
 *   PUT    /api/relay/remote/bridge            { bridge, ownerEmail? } the owner's bridge switch (owner key)
 *   DELETE /api/relay/remote/clients/:grantId  revoke a connected agent (owner key)
 */
import { z } from 'zod'
import { BadId } from '../../store/library.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import type { FeatureRoutes } from '../types.js'
import { RelayHttpError } from './client.js'
import { clientFor, publishRecording, unpublishRecording } from './publish.js'
import type { BridgeRuntime } from './bridge.js'
import { BridgeInput, remoteStatus, revokeAgent, setBridge } from './remote.js'
import type { RelayRuntime } from './runtime.js'
import { connectRelay, disconnectRelay, recordingRelay, relayStatus } from './service.js'

const Connect = z.object({ url: z.string().min(8).max(300), code: z.string().min(8).max(40), name: z.string().max(80).optional() })
const Disconnect = z.object({ unpublish: z.boolean().default(false) })
const AppConfig = z.object({ config: z.record(z.string().max(60), z.string().max(8000)) })

export function relayRoutes(rt: RelayRuntime, bridge: BridgeRuntime): FeatureRoutes {
  return async (req, res, parts) => {
    if (parts[1] !== 'relay') return false
    const method = req.method ?? 'GET'
    const [, , kind, id] = parts
    try {
      const env = rt.env
      if (!kind) {
        if (method === 'GET') return sendJson(res, 200, await relayStatus(env, rt.syncing)), true
        if (method === 'DELETE') return sendJson(res, 200, await disconnectRelay(env, Disconnect.parse(await readJsonBody(req, 4096).catch(() => ({}))).unpublish)), true
      }
      if (kind === 'connect' && method === 'POST') {
        const status = await connectRelay(env, Connect.parse(await readJsonBody(req, 8192)))
        void rt.syncNow().catch(() => undefined)
        return sendJson(res, 200, status), true
      }
      if (kind === 'sync' && method === 'POST') return sendJson(res, 200, await rt.syncNow()), true
      if (kind === 'keys') {
        const { client } = await clientFor(env)
        if (method === 'GET' && !id) return sendJson(res, 200, await client.json('GET', '/relay-api/keys')), true
        if (method === 'DELETE' && id) return sendJson(res, 200, await client.json('DELETE', `/relay-api/keys/${encodeURIComponent(id)}`)), true
      }
      if (kind === 'remote') {
        if (!id && method === 'GET') return sendJson(res, 200, await remoteStatus(env, bridge)), true
        if (id === 'bridge' && method === 'PUT') {
          await setBridge(env, bridge, BridgeInput.parse(await readJsonBody(req, 4096)))
          return sendJson(res, 200, await remoteStatus(env, bridge)), true
        }
        if (id === 'clients' && parts[4] && method === 'DELETE') {
          await revokeAgent(env, parts[4])
          return sendJson(res, 200, await remoteStatus(env, bridge)), true
        }
      }
      if (kind === 'apps' && id && method === 'PUT') {
        const { client } = await clientFor(env)
        return sendJson(res, 200, await client.json('PUT', `/relay-api/apps/${encodeURIComponent(id)}`, AppConfig.parse(await readJsonBody(req, 64 * 1024)))), true
      }
      if (kind === 'recordings' && id) {
        if (method === 'GET') return sendJson(res, 200, await recordingRelay(env, id)), true
        if (method === 'PUT') return sendJson(res, 200, await publishRecording(env, id)), true
        if (method === 'DELETE') return sendJson(res, 200, await unpublishRecording(env, id)), true
      }
      return sendJson(res, 404, { error: 'no such relay route' }), true
    } catch (error) {
      const status = error instanceof RelayHttpError ? (error.status >= 500 ? 502 : error.status === 401 ? 422 : error.status) : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : error instanceof BadId ? 404 : 500
      if (!res.headersSent) sendJson(res, status, { error: error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message })
      return true
    }
  }
}

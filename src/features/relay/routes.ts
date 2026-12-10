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
 *   GET|POST|PUT|DELETE /api/relay/sso/...     SSO and provisioning on the relay, passed to /relay-api/sso/... (owner key; sso-api.ts lists them):
 *                                              domains (claim, verify by DNS or email, remove), a domain's OpenID Connect or SAML connection,
 *                                              the SCIM settings and its token (the token is answered once, on creation or rotation)
 */
import { z } from 'zod'
import { BadId } from '../../store/library.js'
import { readJsonBody } from '../../server/files.js'
import { sendJson } from '../../server/http.js'
import type { FeatureRoutes } from '../types.js'
import { RelayHttpError } from './client.js'
import { clientFor, publishRecording, unpublishRecording } from './publish.js'
import { readRemote, writeRemote, type BridgeRuntime } from './bridge.js'
import { BridgeInput, remoteStatus, revokeAgent, setBridge } from './remote.js'
import type { RelayRuntime } from './runtime.js'
import { connectRelay, disconnectRelay, recordingRelay, relayStatus } from './service.js'
import { requireWindow, type WindowKey } from '../../server/window-key.js'

const Connect = z.object({ url: z.string().min(8).max(300), code: z.string().min(8).max(40), name: z.string().max(80).optional() })
const Disconnect = z.object({ unpublish: z.boolean().default(false) })
const AppConfig = z.object({ config: z.record(z.string().max(60), z.string().max(8000)) })

const DOMAIN = /^[a-z0-9.-]{4,253}$/

/** The relay path for an /api/relay/sso/... request, only for the routes sso-api.ts has; undefined for anything else. */
export function ssoPath(rest: string[], method: string): string | undefined {
  const [a, b, c] = rest
  const base = '/relay-api/sso'
  if (rest.length === 0 && method === 'GET') return base
  if (a === 'domains' && rest.length === 1 && method === 'POST') return `${base}/domains`
  if (a === 'domains' && b && DOMAIN.test(b)) {
    if (rest.length === 2 && method === 'DELETE') return `${base}/domains/${b}`
    if (rest.length === 3 && c === 'verify' && method === 'POST') return `${base}/domains/${b}/verify`
    if (rest.length === 3 && (c === 'sso' || c === 'saml') && (method === 'PUT' || method === 'DELETE')) return `${base}/domains/${b}/${c}`
  }
  if (a === 'scim' && rest.length === 1 && method === 'PUT') return `${base}/scim`
  if (a === 'scim' && b === 'token' && rest.length === 2 && (method === 'POST' || method === 'DELETE')) return `${base}/scim/token`
  return undefined
}

async function bridgeOff(dataDir: string, bridge: BridgeRuntime): Promise<void> {
  await writeRemote(dataDir, { ...(await readRemote(dataDir)), bridge: false, ownerEmail: '' })
  bridge.poke()
}

export function relayRoutes(rt: RelayRuntime, bridge: BridgeRuntime, window?: WindowKey): FeatureRoutes {
  return async (req, res, parts) => {
    if (parts[1] !== 'relay') return false
    const method = req.method ?? 'GET'
    const [, , kind, id] = parts
    // Every change here (the relay, its keys, publishing, SSO, apps, the bridge) is the window's alone (window-key.ts).
    if (method !== 'GET' && !requireWindow(window, req, res)) return true
    try {
      const env = rt.env
      if (!kind) {
        if (method === 'GET') return sendJson(res, 200, await relayStatus(env, rt.syncing)), true
        if (method === 'DELETE') {
          await bridgeOff(env.dataDir, bridge)
          return sendJson(res, 200, await disconnectRelay(env, Disconnect.parse(await readJsonBody(req, 4096).catch(() => ({}))).unpublish)), true
        }
      }
      if (kind === 'connect' && method === 'POST') {
        // A new relay starts with the bridge off and no owner address: the old relay's choice never carries over.
        await bridgeOff(env.dataDir, bridge)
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
      if (kind === 'sso') {
        const path = ssoPath(parts.slice(3), method)
        if (!path) return sendJson(res, 404, { error: 'no such SSO route' }), true
        const { client } = await clientFor(env)
        // Pasted identity provider metadata (SAML) can be tens of kilobytes; the relay's own limit is 64 KiB.
        const body = method === 'GET' || method === 'DELETE' ? undefined : await readJsonBody(req, 60 * 1024)
        return sendJson(res, 200, await client.json(method, path, body)), true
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

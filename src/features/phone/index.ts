/**
 * The phone feature: record from a phone's browser on the same network into this computer's library, no app to
 * install (Loom's iOS and Android apps, R1-11 to R1-13). The phone's page and API live on the guest listener under
 * /phone/ (handler.ts); this module adds the loopback status route and the MCP tool.
 *   GET /api/phone    { enabled, links, codeLive, devices, fingerprint }  (behind the run's token)
 * Phone capture as a take's picture (an iPhone on USB, Android over adb, the iOS Simulator, an AirPlay mirror, a
 * phone recording to narrate over) is under /api/phone/sources, /feed, /files and /recordings: routes.ts.
 */
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { mcpToken } from '../../mcp/token.js'
import { liveServers } from '../../store/server-file.js'
import type { Feature } from '../types.js'
import { phoneHost, phoneLinks } from './host.js'
import { phoneRoutes, stopFeed } from './routes.js'
import { sweepPhoneFiles } from './files.js'
import { EXPORT_FILES } from './export.js'

export interface PhoneStatus {
  enabled: boolean
  links: string[]
  codeLive: boolean
  devices: number
  fingerprint?: string
}

export async function phoneStatus(dataDir: string): Promise<PhoneStatus> {
  const host = phoneHost(dataDir)
  if (!host) return { enabled: false, links: [], codeLive: false, devices: 0 }
  const status = host.status()
  return {
    enabled: status.enabled,
    links: phoneLinks(status),
    codeLive: status.enabled && host.devices.liveCodes() > 0,
    devices: (await host.devices.list()).length,
    ...(status.fingerprint ? { fingerprint: status.fingerprint } : {}),
  }
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>

/** What formrec_phone answers: the phone link and whether a pairing code is live, asking the running server. */
export async function phoneTool(dataDir: string, input: { enable?: boolean; newCode?: boolean }, fetcher: Fetch = fetch as unknown as Fetch): Promise<Record<string, unknown>> {
  // The MCP token, not the run's: it opens only the routes this tool calls (src/server/http.ts AGENT_ROUTES).
  const token = await mcpToken(dataDir)
  const [server] = await liveServers(dataDir, token)
  if (!server) return { running: false, hint: 'FormREC is not running. Start it (formrec serve, or open the desktop app), then ask again.' }
  const base = `http://127.0.0.1:${server.port}`
  const call = async (path: string, method = 'GET', body?: unknown): Promise<any> => {
    const res = await fetcher(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = (await res.json()) as Record<string, unknown>
    if (res.status >= 400) throw new Error(String(json['error'] ?? `HTTP ${res.status}`))
    return json
  }
  if (input.enable) await call('/api/guests', 'PUT', { enabled: true })
  const code = input.newCode ? ((await call('/api/guests/code', 'POST')) as { code: string; expiresAt: number }) : undefined
  const status = (await call('/api/phone')) as PhoneStatus
  return {
    running: true,
    ...status,
    ...(code ? { code: code.code, codeExpires: new Date(code.expiresAt).toISOString() } : {}),
    howTo: status.enabled
      ? 'Open the link on a phone on the same network (or scan the QR code in FormREC Home or Settings > Phone), accept the certificate warning once (check the fingerprint), enter the six-digit code, then record. The take is saved into this library.'
      : 'Phone recording is off: call again with enable true, or turn it on in FormREC Home or Settings > Phone.',
  }
}

export const feature: Feature = {
  id: 'phone',
  files: EXPORT_FILES,
  routes: (ctx) => {
    const capture = phoneRoutes(ctx)
    return async (req, res, parts, url) => {
      if (parts[1] !== 'phone') return false
      if (parts.length > 2) return capture(req, res, parts, url)
      if ((req.method ?? 'GET') !== 'GET') return false
      sendJson(res, 200, await phoneStatus(ctx.dataDir))
      return true
    }
  },
  async start(ctx) {
    await sweepPhoneFiles(ctx.dataDir).catch(() => undefined)
  },
  async stop() {
    await stopFeed()
  },
  mcp(server, deps) {
    server.registerTool(
      'formrec_phone',
      {
        title: 'Record from a phone',
        description:
          'The link a person opens on their phone to record into this FormREC library over the local network (camera front or back, audio only, or screen where the browser allows), and whether a pairing code is live. enable turns on the HTTPS listener on this network; newCode makes a fresh six-digit code (it lasts five minutes, works once, and replaces the code the Studio shows). Tell the person the link and the code; never guess either.',
        inputSchema: {
          enable: z.boolean().optional().describe('turn on the network listener first (it serves only the guest and phone pages)'),
          newCode: z.boolean().optional().describe('make a new one-time pairing code and return it'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async (input) => {
        try {
          return { content: [{ type: 'text', text: JSON.stringify(await phoneTool(deps.dataDir, input), null, 2) }] }
        } catch (error) {
          return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
        }
      },
    )
  },
}

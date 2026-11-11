/**
 * The tunnel's owner API on the loopback server (behind the run's token):
 *   GET    /api/tunnel            { status, settings, presets }   (the token is never returned: status.hasToken only)
 *   PUT    /api/tunnel/settings   a partial settings object (provider, named.hostname, custom.*)
 *   PUT    /api/tunnel/token      { token }   the named tunnel's connector token, stored 0600, write-only
 *   DELETE /api/tunnel/token
 *   POST   /api/tunnel/start      starts and waits (up to 25 s) for the public URL; returns { status }
 *   POST   /api/tunnel/stop
 *   POST   /api/tunnel/download   fetches cloudflared into <data>/bin after the person's click
 */
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import type { FeatureContext, FeatureRoutes } from '../types.js'
import { PRESETS } from './model.js'
import { tunnelFor, type TunnelRuntime } from './runtime.js'
import { readSettings } from './store.js'

const TokenBody = z.object({ token: z.string().min(1).max(4000) })
export const START_WAIT_MS = 25_000

async function snapshot(res: ServerResponse, rt: TunnelRuntime, dataDir: string): Promise<void> {
  sendJson(res, 200, { status: await rt.status(), settings: await readSettings(dataDir), presets: PRESETS })
}

export function tunnelRoutes(ctx: FeatureContext): FeatureRoutes {
  return async (req, res, parts) => {
    if (parts[1] !== 'tunnel') return false
    const rt = tunnelFor(ctx)
    const method = req.method ?? 'GET'
    const what = parts[2]
    try {
      if (!what && method === 'GET') {
        // nothing to change
      } else if (what === 'settings' && method === 'PUT') {
        await rt.configure(await readJsonBody(req, 16 * 1024))
      } else if (what === 'token' && method === 'PUT') {
        await rt.setToken(TokenBody.parse(await readJsonBody(req, 16 * 1024)).token)
      } else if (what === 'token' && method === 'DELETE') {
        await rt.removeToken()
      } else if (what === 'start' && method === 'POST') {
        await rt.start()
        await rt.wait((s) => s.url !== undefined || s.state === 'error', START_WAIT_MS)
      } else if (what === 'stop' && method === 'POST') {
        await rt.stop()
      } else if (what === 'download' && method === 'POST') {
        await rt.download()
      } else {
        sendJson(res, 404, { error: 'no such route' })
        return true
      }
      await snapshot(res, rt, ctx.dataDir)
    } catch (error) {
      const status = error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 409
      const message = error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message
      sendJson(res, status, { error: message })
    }
    return true
  }
}

/**
 * The tunnel feature: one-click public links with no server (handoff 5.1). A tunnel program (Cloudflare's cloudflared
 * quick or named tunnel, Tailscale Funnel, ngrok or a command the person gives) reaches a public share server this
 * app runs on 127.0.0.1:8776 (the share feature's own page code, hardened for the internet), and while it runs the
 * share links start with its https address. The recordings never leave this computer; the link works while FormRec and
 * the tunnel run. Settings, Public link controls it; so do the share dialog and the formrec_tunnel MCP tool.
 *   GET /api/tunnel, PUT /api/tunnel/settings|token, DELETE /api/tunnel/token, POST /api/tunnel/start|stop|download
 */
import type { Feature } from '../types.js'
import { addOriginSource } from '../share/origin.js'
import { registerTunnelTool } from './mcp.js'
import { tunnelRoutes } from './routes.js'
import { shutdownAll, tunnelFor } from './runtime.js'
import { liveState, readSettings } from './store.js'

// Share links on the tunnel's address while its child process lives (state.json), in this process and in the MCP one.
addOriginSource({
  id: 'tunnel',
  order: 20,
  async links(library, _recordingId, share) {
    const state = await liveState(library.dataDir)
    return state ? [`${state.url}/v/${share.shareId}`] : []
  },
  async base(library) {
    return (await liveState(library.dataDir))?.url
  },
})

export const feature: Feature = {
  id: 'tunnel',
  routes: (ctx) => tunnelRoutes(ctx),
  async start(ctx) {
    // It was on when the app last ran: on again. A failure (cloudflared gone, the port taken) is shown in Settings.
    if ((await readSettings(ctx.dataDir)).on) await tunnelFor(ctx).start().catch(() => undefined)
  },
  stop: shutdownAll,
  mcp(server, deps) {
    registerTunnelTool(server, deps)
  },
}

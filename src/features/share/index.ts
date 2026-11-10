/**
 * The share feature: two ways to share a recording.
 * - On this network: the share listener (listener.ts), HTTPS on its own port with the guests' certificate approach,
 *   serving only shared recordings at unguessable links /v/<shareId>, with privacy, passwords, expiry, an email gate,
 *   download and view-count settings, branding and a recommended speed; embeds, oEmbed and link previews.
 * - Anywhere: a static share page (export.ts) the person hosts anywhere, encrypted with a password when given.
 * The owner's API is routes.ts, the MCP tools mcp.ts, the formats model.ts. See docs/parity/share.md.
 */
import type { Feature, FeatureContext } from '../types.js'
import { forgetRecording } from './store.js'
import { registerShareTools } from './mcp.js'
import { shareRoutes } from './routes.js'
import { runtimeFor, startFromSettings, type Runtime } from './runtime.js'

const running = new Set<Runtime>()
const listening = new WeakSet<FeatureContext>()

function watch(ctx: FeatureContext): void {
  if (listening.has(ctx)) return
  listening.add(ctx)
  ctx.events.on('removed', (id) => {
    void forgetRecording(ctx.dataDir, id).catch(() => undefined)
  })
}

export const feature: Feature = {
  id: 'share',
  /** Files this feature makes in a recording's folder (media.ts); the main server may serve them to the owner. */
  files: /^share-(poster\.jpg|preview\.gif|download\.mp4)$/,
  routes(ctx) {
    watch(ctx)
    return shareRoutes(ctx, runtimeFor(ctx))
  },
  async start(ctx) {
    watch(ctx)
    const rt = runtimeFor(ctx)
    running.add(rt)
    // A port taken by another program must not stop the app; the owner sees the error when turning sharing on.
    await startFromSettings(rt, ctx.dataDir).catch(() => undefined)
  },
  async stop() {
    await Promise.allSettled([...running].map((rt) => rt.stop()))
    running.clear()
  },
  mcp(server, deps) {
    registerShareTools(server, deps)
  },
}

export { runtimeFor }

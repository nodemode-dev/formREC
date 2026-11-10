/**
 * The share feature: two ways to share a recording.
 * - On this network: the share listener (listener.ts), HTTPS on its own port with the guests' certificate approach,
 *   serving only shared recordings at unguessable links /v/<shareId>, with privacy, passwords, expiry, an email gate,
 *   download and view-count settings, branding and a recommended speed; embeds, oEmbed and link previews.
 * - Anywhere: a static share page (export.ts) the person hosts anywhere, encrypted with a password when given.
 * The owner's API is routes.ts, the MCP tools mcp.ts, the formats model.ts. See docs/parity/share.md.
 */
import type { Feature, FeatureContext } from '../types.js'
import { serviceFor } from '../edit/index.js'
import { forgetRecording, getShare, listShares } from './store.js'
import { registerShareTools } from './mcp.js'
import { queueFor, type RenditionQueue } from './renditions.js'
import { shareRoutes } from './routes.js'
import { runtimeFor, startFromSettings, type Runtime } from './runtime.js'

const running = new Set<Runtime>()
const queues = new Set<RenditionQueue>()
const listening = new WeakSet<FeatureContext>()

/** Queue the renditions of a shared recording (R3-33): the share was made, or its recording changed. */
function renditionsFor(ctx: FeatureContext, id: string, opts: { changed?: boolean; delayMs?: number }): void {
  void getShare(ctx.library, id).then((share) => { if (share) queueFor(ctx.library).enqueue(id, opts) }, () => undefined)
}

function watch(ctx: FeatureContext): void {
  if (listening.has(ctx)) return
  listening.add(ctx)
  ctx.events.on('removed', (id) => {
    void forgetRecording(ctx.dataDir, id).catch(() => undefined)
  })
  // The recording changed (saved again, or edited): make its renditions again; they are skipped when nothing the
  // picture shows changed, and the stale ones are removed first when it did.
  ctx.events.on('saved', (rec) => renditionsFor(ctx, rec.id, {}))
  serviceFor(ctx.library).onChange((id) => renditionsFor(ctx, id, { changed: true }))
}

export const feature: Feature = {
  id: 'share',
  /** Files this feature makes in a recording's folder (media.ts); the main server may serve them to the owner. */
  files: /^share-(poster\.jpg|preview\.gif|download\.mp4|(360|720|1080|2160)\.mp4|renditions\.json)$/,
  routes(ctx) {
    watch(ctx)
    return shareRoutes(ctx, runtimeFor(ctx))
  },
  async start(ctx) {
    watch(ctx)
    const rt = runtimeFor(ctx)
    running.add(rt)
    queues.add(queueFor(ctx.library))
    queueFor(ctx.library).start()
    // Renditions a stopped run left unfinished (or a share made while FFmpeg was missing) are picked up again.
    void listShares(ctx.library).then((all) => { for (const { recordingId } of all) queueFor(ctx.library).enqueue(recordingId, { delayMs: 3000 }) }, () => undefined)
    // A port taken by another program must not stop the app; the owner sees the error when turning sharing on.
    await startFromSettings(rt, ctx.dataDir).catch(() => undefined)
  },
  async stop() {
    for (const q of queues) q.stop()
    queues.clear()
    await Promise.allSettled([...running].map((rt) => rt.stop()))
    running.clear()
  },
  mcp(server, deps) {
    registerShareTools(server, deps)
  },
}

export { runtimeFor }

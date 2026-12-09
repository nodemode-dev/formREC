/**
 * The relay feature: FormRec's side of the self-hosted relay (src/relay, docs/relay.md). It connects this computer to
 * a relay with an enrollment code, publishes shared recordings there so their links work on the internet, keeps them
 * current (saves, share changes, the Trash), takes them down when the share stops, and brings home what viewers did
 * (views, comments, reactions, replies, follows, CTA clicks, video request answers), merged by id into this
 * computer's stores. Routes /api/relay (routes.ts); state in <data>/relay/ and each recording's relay.json; the
 * public link comes first in a share's links (origin source, order 10) and so in the MCP tools of every feature.
 */
import type { Feature, FeatureContext } from '../types.js'
import { addOriginSource } from '../share/origin.js'
import { BridgeRuntime } from './bridge.js'
import { relayTools } from './mcp.js'
import { relayRoutes } from './routes.js'
import { runtimeFor, type RelayRuntime } from './runtime.js'
import { readConnection, readRelayJson } from './state.js'

addOriginSource({
  id: 'relay',
  order: 10,
  async links(library, recordingId, share) {
    const side = await readRelayJson(library, recordingId)
    if (!side || side.shareId !== share.shareId) return []
    if (!(await readConnection(library.dataDir))) return []
    return [`${side.url}/v/${share.shareId}`]
  },
  async base(library) {
    return (await readConnection(library.dataDir))?.url
  },
})

const running = new Set<RelayRuntime>()
const bridges = new WeakMap<FeatureContext, BridgeRuntime>()
const bridging = new Set<BridgeRuntime>()

/** This app's bridge to the owner's remote agent (bridge.ts): the full local tool set, over the relay's long poll. */
export function bridgeFor(ctx: FeatureContext): BridgeRuntime {
  let b = bridges.get(ctx)
  if (!b) {
    b = new BridgeRuntime(ctx, () => ({
      library: ctx.library,
      // No player link: it would carry the owner's token, and a remote agent holding it could drive the app's own Settings.
      playerBase: async () => undefined,
      allowedRoots: ctx.codebase ? [ctx.codebase.root] : undefined,
    }))
    bridges.set(ctx, b)
  }
  return b
}

export const feature: Feature = {
  id: 'relay',
  routes: (ctx) => relayRoutes(runtimeFor(ctx), bridgeFor(ctx), ctx.window),
  async start(ctx) {
    const rt = runtimeFor(ctx)
    rt.start(ctx)
    running.add(rt)
    const bridge = bridgeFor(ctx)
    bridge.start()
    bridging.add(bridge)
  },
  async stop() {
    for (const rt of running) rt.stop()
    await Promise.all([...running].map((rt) => rt.idle()))
    running.clear()
    await Promise.all([...bridging].map((b) => b.stop()))
    bridging.clear()
  },
  mcp: (server, deps) => relayTools(server, deps),
}

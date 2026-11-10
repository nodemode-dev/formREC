/**
 * The relay feature: FormRec's side of the self-hosted relay (src/relay, docs/relay.md). It connects this computer to
 * a relay with an enrollment code, publishes shared recordings there so their links work on the internet, keeps them
 * current (saves, share changes, the Trash), takes them down when the share stops, and brings home what viewers did
 * (views, comments, reactions, replies, follows, CTA clicks, video request answers), merged by id into this
 * computer's stores. Routes /api/relay (routes.ts); state in <data>/relay/ and each recording's relay.json; the
 * public link comes first in a share's links (origin source, order 10) and so in the MCP tools of every feature.
 */
import type { Feature } from '../types.js'
import { addOriginSource } from '../share/origin.js'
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

export const feature: Feature = {
  id: 'relay',
  routes: (ctx) => relayRoutes(runtimeFor(ctx)),
  async start(ctx) {
    const rt = runtimeFor(ctx)
    rt.start(ctx)
    running.add(rt)
  },
  async stop() {
    for (const rt of running) rt.stop()
    running.clear()
  },
  mcp: (server, deps) => relayTools(server, deps),
}

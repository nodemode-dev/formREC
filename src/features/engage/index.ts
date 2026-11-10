/**
 * The engage feature: comments with threads and mentions, reactions, CTAs, tasks, follows, recorded replies, insights,
 * notifications, the digest, video history, the activity log and video requests (docs/parity/engage.md).
 *
 * Other features use it through:
 * - handlers.ts `handleEngage(store, viewer, recordingId, req)`: the share listener forwards /s-api/<shareId>/engage/...;
 *   `requestInfo` and `fulfilRequest` answer its request link (/r/<secret>);
 * - `engageStore(ctx)` for the store the app runs, and its `events` ('notification', 'digest') for integrations.
 */
import type { Feature, FeatureContext } from '../types.js'
import { EngageStore } from './store.js'
import { engageRoutes } from './routes.js'
import { engageTools } from './mcp.js'
import { maybeDigest, scanShareEvents } from './hub.js'
import { FEATURE_ID } from './model.js'

const stores = new WeakMap<FeatureContext, EngageStore>()

/** The one store per running app (the share and integrations features ask for it with the same ctx). */
export function engageStore(ctx: FeatureContext): EngageStore {
  let store = stores.get(ctx)
  if (!store) {
    store = new EngageStore(ctx.library, ctx.dataDir, () => ctx.now())
    stores.set(ctx, store)
  }
  return store
}

let timer: NodeJS.Timeout | undefined

export const feature: Feature = {
  id: FEATURE_ID,
  routes: (ctx) => engageRoutes(engageStore(ctx)),
  /** Recorded replies, kept in the recording's folder; the name always comes from engage.json, never the request. */
  files: /^engage-reply-[a-z0-9]{6,24}\.webm$/,
  async start(ctx) {
    const store = engageStore(ctx)
    // Every minute: the share events since the last look (first views), and the digest when its hour has come.
    const tick = () => void Promise.all([scanShareEvents(store), maybeDigest(store)]).catch(() => undefined)
    timer = setInterval(tick, 60_000)
    timer.unref()
  },
  async stop() {
    if (timer) clearInterval(timer)
    timer = undefined
  },
  mcp: (server, deps) => engageTools(server, deps),
}

export { EngageStore }
export type { Viewer } from './store.js'

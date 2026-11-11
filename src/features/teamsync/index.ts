/**
 * The team library (handoff 5.2, R4-05, R4-08, R4-27): the library syncs through the relay or through a shared folder
 * and content moves to another person when someone leaves.
 * - Team spaces on the relay (src/relay/team.ts): a creator's FormRec publishes a recording into a team space as itself,
 *   members' FormRecs list the spaces their key may see (Library, Team), play them through the relay's share page and
 *   Save a copy into their own library. Sharing adds a recording to a space, moving makes it the recording's one home.
 * - Folder sync with conflict handling (library/sync-folder.ts): per-computer files, version vectors, conflicted copies.
 * - Leaving (workspace/leaving.ts): the relay recordings of a deleted member change hands and their key is revoked.
 * Routes /api/teamsync (routes.ts); state in <data>/teamsync/ and each copy's teamsync.json.
 */
import type { Feature, FeatureContext } from '../types.js'
import { LibraryStore } from '../library/store.js'
import { runtimeFor } from '../relay/runtime.js'
import { onPersonLeaving } from '../workspace/leaving.js'
import { teamsyncRoutes } from './routes.js'
import { handOver, syncFolders } from './service.js'

onPersonLeaving((env, leaving) =>
  handOver({ dataDir: env.dataDir, now: env.now ?? (() => new Date()), ...(env.fetch ? { fetch: env.fetch } : {}) }, leaving.email, leaving.action === 'transfer' ? leaving.to : undefined))

export const FOLDER_SYNC_MS = 5 * 60_000

const timers = new Set<NodeJS.Timeout>()

export const feature: Feature = {
  id: 'teamsync',
  routes: (ctx) => teamsyncRoutes(ctx, () => runtimeFor(ctx).env),
  async start(ctx: FeatureContext) {
    const store = new LibraryStore(ctx.library, ctx.dataDir, ctx.events, () => ctx.now())
    const timer = setInterval(() => void syncFolders(store).catch(() => undefined), FOLDER_SYNC_MS)
    timer.unref()
    timers.add(timer)
  },
  async stop() {
    for (const t of timers) clearInterval(t)
    timers.clear()
  },
}

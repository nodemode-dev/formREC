/**
 * The library feature: folders and subfolders, spaces (shared on this computer or synced through a team folder), the
 * all-company space, tags, filters, archive, a Trash with restore, playlists, history, uploads and folder imports of
 * existing videos, bulk export, and moving recordings to another library. Its state lives in <data>/library/ and the
 * Trash in <data>/trash/; recording.json is only ever written as a new version (rename, duplicate, import).
 */
import type { Feature, FeatureContext } from '../types.js'
import { LIBRARY_FILES } from './media.js'
import { registerTools } from './mcp.js'
import { libraryRoutes } from './routes.js'
import { LibraryStore } from './store.js'
import { importFolder } from './transfer.js'

const HOUR = 60 * 60 * 1000
const stores = new WeakMap<FeatureContext, LibraryStore>()
let timer: NodeJS.Timeout | undefined

function storeFor(ctx: FeatureContext): LibraryStore {
  let store = stores.get(ctx)
  if (!store) {
    store = new LibraryStore(ctx.library, ctx.dataDir, ctx.events, ctx.now)
    const s = store
    // A recording deleted outside the library view (the core DELETE route) leaves no placement behind.
    ctx.events.on('removed', (id) => { void s.forget(id).catch(() => undefined) })
    stores.set(ctx, store)
  }
  return store
}

/** The hourly chores: empty what is old in the Trash, scan the watched folders for new videos. */
export async function chores(store: LibraryStore): Promise<void> {
  await store.sweepTrash().catch(() => undefined)
  for (const folder of (await store.settings()).watchFolders) await importFolder(store, folder).catch(() => undefined)
}

export const feature: Feature = {
  id: 'library',
  files: LIBRARY_FILES,
  routes: (ctx) => libraryRoutes(storeFor(ctx)),
  async start(ctx) {
    const store = storeFor(ctx)
    void chores(store)
    timer = setInterval(() => void chores(store), HOUR)
    timer.unref()
  },
  async stop() {
    if (timer) clearInterval(timer)
    timer = undefined
  },
  mcp: registerTools,
}

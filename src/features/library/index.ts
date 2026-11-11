/**
 * The library feature: folders and subfolders, spaces (shared on this computer or synced through a team folder), the
 * all-company space, tags, filters, archive, a Trash with restore, playlists, history, uploads and folder imports of
 * existing videos, bulk export, and moving recordings to another library. Its state lives in <data>/library/ and the
 * Trash in <data>/trash/; recording.json is only ever written as a new version (rename, duplicate, import).
 */
import { createReadStream } from 'node:fs'
import path from 'node:path'
import type { Feature, FeatureContext } from '../types.js'
import { importVideo, LIBRARY_FILES, type ImportResult } from './media.js'
import { registerTools } from './mcp.js'
import { libraryRoutes } from './routes.js'
import { LibraryStore } from './store.js'
import { importFolder } from './transfer.js'

const HOUR = 60 * 60 * 1000
/** What the importer needs: a feature context, or the library and data folder an MCP tool is given. */
export type ImportHost = Pick<FeatureContext, 'library' | 'dataDir'> & Partial<Pick<FeatureContext, 'events' | 'now'>>
const stores = new WeakMap<ImportHost, LibraryStore>()
let timer: NodeJS.Timeout | undefined

function storeFor(ctx: ImportHost): LibraryStore {
  let store = stores.get(ctx)
  if (!store) {
    store = new LibraryStore(ctx.library, ctx.dataDir, ctx.events, ctx.now)
    const s = store
    // A recording deleted outside the library view (the core DELETE route) leaves no placement behind.
    ctx.events?.on('removed', (id) => { void s.forget(id).catch(() => undefined) })
    stores.set(ctx, store)
  }
  return store
}

/**
 * The one importer for a video file on disk (MP4, MOV, WebM, M4V, WMV, AVI; WMV and AVI converted with FFmpeg): the
 * documents feature's File > Open, its drag and drop and its import route call this for every video and keep .frec
 * packages to themselves. The file is read, never moved; the new recording is noted as imported from `name`.
 */
export async function importVideoFile(ctx: ImportHost, file: string, name: string): Promise<ImportResult> {
  const store = storeFor(ctx)
  const result = await importVideo(store.library, createReadStream(file), name, { now: store.now() })
  await store.noteImport(result.recording.id, path.basename(name.replace(/\\/g, '/')).slice(0, 200))
  return result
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

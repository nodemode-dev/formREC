/**
 * The library's routes, all under /api/library and behind the run's token:
 *   GET    /api/library                     everything the library view draws in one answer
 *   GET    /api/library/search?q=&trash=1   search (title, tags, folders, spaces, chapters, summary, transcript, comments)
 *   POST   /api/library/folders             { name, parentId?, spaceId? }
 *   PATCH  /api/library/folders/:id         { name?, parentId? (null: to the top) }
 *   DELETE /api/library/folders/:id         its recordings go back to the top
 *   POST   /api/library/spaces              { name, visibility, kind, syncPath? }
 *   PATCH  /api/library/spaces/:id          { by, name?, archived?, visibility?, members?, admins? }
 *   DELETE /api/library/spaces/:id?by=      admins only
 *   POST   /api/library/spaces/:id/sync     a synced space with its team folder
 *   POST   /api/library/place               { ids, folderId?, spaceId?, mode: move | add }
 *   POST   /api/library/unshare             { ids, spaceId }
 *   POST   /api/library/tags                { ids, add, remove? }
 *   PUT    /api/library/pins                { tag, pinned }
 *   POST   /api/library/archive             { ids, archived }
 *   POST   /api/library/trash | restore     { ids }
 *   POST   /api/library/purge               { ids? } (all of the Trash without ids)
 *   POST   /api/library/placement/:id       { from } a duplicate (made by POST /api/edit/:id/duplicate) gets from's place
 *   PUT    /api/library/title/:id           { title } through the one rename (src/mcp/tools.ts renameRecording)
 *   GET    /api/library/posters?ids=        { posters: { id: mtimeMs } } which recordings have edit's edit-thumb.png
 *   POST   /api/library/playlists           { name, description?, items? }
 *   PATCH  /api/library/playlists/:id       { name?, description?, items?, add? }
 *   DELETE /api/library/playlists/:id
 *   POST   /api/library/history/:id         a view in the player
 *   DELETE /api/library/history
 *   PUT    /api/library/settings            { trashDays, watchFolders }
 *   POST   /api/library/import?name=&title= body = the video file (MP4, MOV, WebM, M4V, WMV, AVI)
 *   POST   /api/library/import-folder       { path, recursive? }
 *   GET    /api/library/export.zip?ids=     a zip of the recordings (all when ids is empty)
 *   POST   /api/library/export              { dest, ids? } a folder copy
 *   POST   /api/library/transfer            { ids, dataDir } move to another library
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { readJsonBody } from '../../server/files.js'
import { freshnessMap } from '../../wtdiff/store.js'
import type { FeatureRoutes } from '../types.js'
import { importVideo, mediaTools, posters } from './media.js'
import { ORG_ID, REC_ID, SettingsSchema } from './model.js'
import { search } from './search.js'
import { LibraryError, type LibraryStore } from './store.js'
import { exportToFolder, importFolder, syncSpace, transfer, zipEntries } from './transfer.js'
import { writeZip } from './zip.js'

const Ids = z.array(z.string().regex(REC_ID)).min(1).max(5000)
const OptId = z.string().regex(ORG_ID).optional()
const Name = z.string().trim().min(1).max(120)

const bodies = {
  folder: z.object({ name: Name, parentId: OptId, spaceId: OptId }),
  folderPatch: z.object({ name: Name.optional(), parentId: z.string().regex(ORG_ID).nullable().optional() }),
  space: z.object({ name: Name, visibility: z.enum(['open', 'closed']).default('open'), kind: z.enum(['local', 'synced']).default('local'), syncPath: z.string().max(1024).optional(), owner: z.string().max(254).optional() }),
  spacePatch: z.object({ by: z.string().min(1).max(254).default('me'), name: Name.optional(), archived: z.boolean().optional(), visibility: z.enum(['open', 'closed']).optional(), members: z.array(z.string().min(1).max(254)).max(5000).optional(), admins: z.array(z.string().min(1).max(254)).max(100).optional() }),
  place: z.object({ ids: Ids, folderId: OptId, spaceId: OptId, mode: z.enum(['move', 'add']).default('move') }),
  unshare: z.object({ ids: Ids, spaceId: z.string().regex(ORG_ID) }),
  tags: z.object({ ids: Ids, add: z.array(z.string().max(60)).max(50).default([]), remove: z.array(z.string().max(60)).max(50).default([]) }),
  pin: z.object({ tag: z.string().max(60), pinned: z.boolean() }),
  archive: z.object({ ids: Ids, archived: z.boolean() }),
  ids: z.object({ ids: Ids }),
  purge: z.object({ ids: Ids.optional() }),
  title: z.object({ title: z.string().trim().min(1).max(200) }),
  playlist: z.object({ name: Name, description: z.string().max(2000).default(''), items: z.array(z.string().regex(REC_ID)).max(1000).default([]) }),
  playlistPatch: z.object({ name: Name.optional(), description: z.string().max(2000).optional(), items: z.array(z.string().regex(REC_ID)).max(1000).optional(), add: z.array(z.string().regex(REC_ID)).max(1000).optional() }),
  folderImport: z.object({ path: z.string().min(1).max(1024), recursive: z.boolean().default(true) }),
  exportFolder: z.object({ dest: z.string().min(1).max(1024), ids: z.array(z.string().regex(REC_ID)).max(5000).optional() }),
  transfer: z.object({ ids: Ids, dataDir: z.string().min(1).max(1024) }),
  placementFrom: z.object({ from: z.string().regex(REC_ID) }),
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

async function parse<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const raw = await readJsonBody(req).catch(() => {
    throw new LibraryError(400, 'the body is not JSON')
  })
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new LibraryError(400, parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return parsed.data
}

/** Everything the library view needs for its first frame. */
export async function overview(store: LibraryStore) {
  const [org, playlists, history, settings, trash, tools] = await Promise.all([store.org(), store.playlists(), store.history(), store.settings(), store.trashList(), mediaTools()])
  const ids = (await store.library.list().catch(() => [])).map((r) => r.id)
  // The freshness check's verdicts (src/wtdiff): recordings an agent made whose walkthrough has since changed.
  return { org, playlists, history, settings, trash, tools, posters: await posters(store.library, ids), stale: await freshnessMap(store.library).catch(() => ({})) }
}

export function libraryRoutes(store: LibraryStore): FeatureRoutes {
  return async (req, res, parts, url) => {
    if (parts[1] !== 'library') return false
    const method = req.method ?? 'GET'
    const [, , what, id, sub] = parts
    try {
      const answer = await route(store, req, res, method, what, id, sub, url)
      if (answer === undefined) return true
      if (answer === NO_ROUTE) send(res, 404, { error: 'no such library route' })
      else send(res, 200, answer)
    } catch (error) {
      if (res.headersSent) { res.destroy(); return true }
      const status = error instanceof LibraryError ? error.status : 500
      send(res, status, { error: (error as Error).message })
    }
    return true
  }
}

const NO_ROUTE = Symbol('no route')

async function route(store: LibraryStore, req: IncomingMessage, res: ServerResponse, method: string, what: string | undefined, id: string | undefined, sub: string | undefined, url: URL): Promise<unknown> {
  const key = `${method} ${what ?? ''}${id ? ' :id' : ''}${sub ? ` ${sub}` : ''}`
  if (id && !REC_ID.test(id) && !ORG_ID.test(id)) throw new LibraryError(400, `not an id: ${id}`)
  switch (key) {
    case 'GET ': return overview(store)
    case 'GET search': return { hits: await search(store, url.searchParams.get('q') ?? '', { trash: url.searchParams.get('trash') === '1' }) }
    case 'POST folders': { const b = await parse(req, bodies.folder); return store.createFolder(b.name, b.parentId, b.spaceId) }
    case 'PATCH folders :id': {
      const b = await parse(req, bodies.folderPatch)
      if (b.parentId !== undefined) await store.moveFolder(id!, b.parentId ?? undefined)
      return b.name ? store.renameFolder(id!, b.name) : (await store.org()).folders.find((f) => f.id === id)
    }
    case 'DELETE folders :id': return { deleted: await store.deleteFolder(id!) }
    case 'POST spaces': return store.createSpace(await parse(req, bodies.space))
    case 'PATCH spaces :id': { const { by, ...change } = await parse(req, bodies.spacePatch); return store.updateSpace(id!, by, change) }
    case 'DELETE spaces :id': await store.deleteSpace(id!, url.searchParams.get('by') ?? 'me'); return { deleted: id }
    case 'POST spaces :id sync': {
      const space = (await store.org()).spaces.find((s) => s.id === id)
      if (!space) throw new LibraryError(404, `no space ${id}`)
      return syncSpace(store, space)
    }
    case 'POST place': { const b = await parse(req, bodies.place); return store.place(b.ids, b) }
    case 'POST unshare': { const b = await parse(req, bodies.unshare); await store.unshare(b.ids, b.spaceId); return { ok: true } }
    case 'POST tags': { const b = await parse(req, bodies.tags); return store.tag(b.ids, b.add, b.remove) }
    case 'PUT pins': { const b = await parse(req, bodies.pin); return { pinned: await store.pinTag(b.tag, b.pinned) } }
    case 'POST archive': { const b = await parse(req, bodies.archive); return { archived: b.archived, ids: await store.archive(b.ids, b.archived) } }
    case 'POST trash': return { trashed: await store.trash((await parse(req, bodies.ids)).ids) }
    case 'POST restore': return { restored: await store.restore((await parse(req, bodies.ids)).ids) }
    case 'POST purge': return { deleted: await store.purge((await parse(req, bodies.purge)).ids) }
    case 'POST placement :id': { const b = await parse(req, bodies.placementFrom); return { placement: await store.copyPlacement(b.from, id!) ?? null } }
    case 'GET posters': return { posters: await posters(store.library, (url.searchParams.get('ids') ?? '').split(',').filter(Boolean)) }
    case 'PUT title :id': return store.rename(id!, (await parse(req, bodies.title)).title)
    case 'POST playlists': { const b = await parse(req, bodies.playlist); return store.createPlaylist(b.name, b.description, b.items) }
    case 'PATCH playlists :id': return store.updatePlaylist(id!, await parse(req, bodies.playlistPatch))
    case 'DELETE playlists :id': await store.deletePlaylist(id!); return { deleted: id }
    case 'POST history :id': { const h = await store.viewed(id!); return { views: h.views[id!] ?? 0 } }
    case 'DELETE history': await store.clearHistory(); return { cleared: true }
    case 'PUT settings': return store.setSettings(await parse(req, SettingsSchema))
    case 'POST import': {
      const name = url.searchParams.get('name') ?? ''
      const r = await importVideo(store.library, req, name, { title: url.searchParams.get('title') ?? undefined, now: store.now() })
      await store.noteImport(r.recording.id, name.slice(0, 200))
      return r
    }
    case 'POST import-folder': { const b = await parse(req, bodies.folderImport); return importFolder(store, b.path, { recursive: b.recursive }) }
    case 'GET export.zip': {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean)
      if (ids.some((i) => !REC_ID.test(i))) throw new LibraryError(400, 'not a recording id')
      const entries = await zipEntries(store, ids)
      const stamp = store.now().toISOString().slice(0, 10)
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="formrec-library-${stamp}.zip"`, 'Cache-Control': 'no-store' })
      await writeZip(res, entries)
      res.end()
      return undefined
    }
    case 'POST export': { const b = await parse(req, bodies.exportFolder); return exportToFolder(store, b.dest, b.ids) }
    case 'POST transfer': { const b = await parse(req, bodies.transfer); return { moved: await transfer(store, b.ids, b.dataDir) } }
    default: return NO_ROUTE
  }
}

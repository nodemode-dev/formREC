/**
 * The library's MCP tools: search, list the organisation, move, tag, archive, trash and restore, import a video file,
 * import a folder, export. The handlers are plain functions over a LibraryStore so tests call them without a transport.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { FeatureMcpDeps } from '../types.js'
import { importFile } from './media.js'
import { ORG_ID, REC_ID } from './model.js'
import { search } from './search.js'
import { LibraryStore } from './store.js'
import { exportToFolder, importFolder } from './transfer.js'
import { grantedPath } from './agent-paths.js'
import { agentRoots } from '../documents/service.js'

const ids = z.array(z.string().regex(REC_ID)).min(1).max(5000).describe('recording ids, from formrec_list or formrec_library_search')

type Text = { content: { type: 'text'; text: string }[]; isError?: boolean }
async function reply(work: () => Promise<unknown>): Promise<Text> {
  try {
    const value = await work()
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

export const handlers = {
  async search(store: LibraryStore, input: { query: string; trash?: boolean }) {
    const hits = await search(store, input.query, { trash: input.trash, limit: 50 })
    const all = new Map((await store.library.list()).map((r) => [r.id, r.title]))
    const trash = new Map((await store.trashList()).map((t) => [t.recording.id, t.recording.title]))
    return hits.map((h) => ({ ...h, title: all.get(h.id) ?? trash.get(h.id) }))
  },
  async folders(store: LibraryStore) {
    const org = await store.org()
    const count = (pred: (p: (typeof org.placements)[string]) => boolean) => Object.values(org.placements).filter((p) => !p.trashedAt && pred(p)).length
    return {
      folders: org.folders.map((f) => ({ ...f, recordings: count((p) => p.folderId === f.id) })),
      spaces: [{ id: 'all', name: 'All of this computer', visibility: 'open', kind: 'local', fixed: true }, ...org.spaces.map(({ syncPath: _s, ...s }) => s)].map((s) => ({ ...s, recordings: count((p) => p.spaces.includes(s.id)) })),
      tags: [...new Set(Object.values(org.placements).flatMap((p) => p.tags))].sort(),
      pinnedTags: org.pinnedTags,
      playlists: (await store.playlists()).map((p) => ({ id: p.id, name: p.name, items: p.items.length })),
    }
  },
  async move(store: LibraryStore, input: { ids: string[]; folder?: string; space?: string; newFolder?: string; mode?: 'move' | 'add' }) {
    let folderId = input.folder
    if (input.newFolder) folderId = (await store.createFolder(input.newFolder, input.folder, input.space)).id
    return store.place(input.ids, { folderId, spaceId: input.space, mode: input.mode ?? 'move' })
  },
}

export function registerTools(server: McpServer, deps: FeatureMcpDeps, roots: () => string[] = agentRoots): void {
  const store = new LibraryStore(deps.library, deps.dataDir, deps.library.events)
  const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  const rw = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  server.registerTool('formrec_library_search', {
    title: 'Search the library',
    description: 'Find recordings by words in their title, tags, folder, space, chapters, summary, transcript or comments. Every word must match. Returns ids best first, with where each matched and a snippet.',
    inputSchema: { query: z.string().min(1).max(400), trash: z.boolean().optional().describe('also search the Trash') },
    annotations: ro,
  }, (input) => reply(() => handlers.search(store, input)))
  server.registerTool('formrec_library_folders', {
    title: 'List folders, spaces, tags and playlists',
    description: 'How the library is organised: folders (with parentId for subfolders and spaceId when inside a space), spaces (the fixed all-company space "all" first), tags and playlists, each with how many recordings it holds.',
    inputSchema: {},
    annotations: ro,
  }, () => reply(() => handlers.folders(store)))
  server.registerTool('formrec_library_move', {
    title: 'Move recordings to a folder or space',
    description: 'mode "move" (default) puts recordings in one folder (and its space) and takes them out of other spaces; mode "add" shares them to a space as well, keeping where they are. Give newFolder to create a folder first (inside folder, or in space, when given). Omit folder and space with mode "move" to put them back at the top of the library.',
    inputSchema: { ids, folder: z.string().regex(ORG_ID).optional(), space: z.string().regex(ORG_ID).optional(), newFolder: z.string().min(1).max(120).optional(), mode: z.enum(['move', 'add']).optional() },
    // Not idempotent: newFolder makes a new folder on every call.
    annotations: { ...rw, idempotentHint: false },
  }, (input) => reply(() => handlers.move(store, input)))
  server.registerTool('formrec_library_tag', {
    title: 'Tag recordings',
    description: 'Add and remove tags (lower case words; a leading # is dropped). Returns each recording\'s tags.',
    inputSchema: { ids, add: z.array(z.string().max(60)).max(50).optional(), remove: z.array(z.string().max(60)).max(50).optional() },
    annotations: rw,
  }, (input) => reply(() => store.tag(input.ids, input.add ?? [], input.remove ?? [])))
  server.registerTool('formrec_library_archive', {
    title: 'Archive or unarchive recordings',
    description: 'Archived recordings leave the library\'s Videos tab for its Archive tab; unarchive returns them where they were. Nothing is deleted.',
    inputSchema: { ids, archived: z.boolean().default(true) },
    annotations: rw,
  }, (input) => reply(async () => ({ archived: input.archived, ids: await store.archive(input.ids, input.archived) })))
  server.registerTool('formrec_library_trash', {
    title: 'Move recordings to the Trash, restore or delete them',
    description: 'action "trash" moves recordings to the Trash (restorable); "restore" brings them back where they were; "purge" deletes recordings in the Trash for good (all of the Trash when ids is omitted). The Trash empties itself after the number of days set in Settings.',
    inputSchema: { action: z.enum(['trash', 'restore', 'purge']), ids: ids.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (input) => reply(async () => {
    if (input.action === 'purge') return { deleted: await store.purge(input.ids) }
    if (!input.ids) throw new Error(`${input.action} needs ids`)
    return input.action === 'trash' ? { trashed: await store.trash(input.ids) } : { restored: await store.restore(input.ids) }
  }))
  server.registerTool('formrec_library_import', {
    title: 'Import a video file or a folder of videos',
    description: 'Import an existing video (MP4, MOV, WebM, M4V, WMV, AVI) from a path on this computer as a new recording; or, with a folder path, every video in it and its subfolders (files imported before are skipped). The path must be under the home or temporary folder, outside FormREC\'s data folder and not in a hidden folder. Uses FFmpeg and ffprobe when installed (WMV and AVI need FFmpeg). Returns the new recording ids.',
    inputSchema: { path: z.string().min(1).max(1024).describe('an absolute path under the home or temporary folder; ~/ is the home folder'), title: z.string().max(200).optional().describe('for a single file') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => {
    const { stat } = await import('node:fs/promises')
    const full = await grantedPath(input.path, deps.dataDir, roots(), true)
    if ((await stat(full).catch(() => undefined))?.isDirectory()) return importFolder(store, full)
    const r = await importFile(store.library, full, { title: input.title })
    await store.noteImport(r.recording.id, full, { path: full, size: r.size, mtimeMs: r.mtimeMs })
    return { id: r.recording.id, title: r.recording.title, durationMs: r.recording.durationMs, video: r.recording.video, probed: r.probed }
  }))
  server.registerTool('formrec_library_export', {
    title: 'Export recordings to a folder',
    description: 'Copy recordings (all of them when ids is omitted) with every file and a formrec-library.json manifest of their tags, folders and spaces into a new formrec-export-<time> folder inside dest; an existing folder is never replaced. dest must be under the home or temporary folder and outside FormREC\'s data folder. People can also download a zip from the library.',
    inputSchema: { dest: z.string().min(1).max(1024).describe('an existing folder under the home or temporary folder; ~/ is the home folder'), ids: z.array(z.string().regex(REC_ID)).max(5000).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => reply(async () => exportToFolder(store, await grantedPath(input.dest, deps.dataDir, roots()), input.ids)))
}

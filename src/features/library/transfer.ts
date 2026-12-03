/**
 * Recordings leaving or entering this library as whole folders: bulk export (a zip or a folder), moving recordings to
 * another library (a profile's data folder), importing every video in a folder (a Zoom recordings folder, say), and
 * keeping a synced space's team folder up to date in both directions. Only regular files are copied; symlinks are
 * never followed; recordings read from outside are validated with the recording schema before they join.
 */
import { cp, lstat, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { importFile, importType } from './media.js'
import { FEATURE_ID, OrgSchema, REC_ID, emptyOrg, emptyPlacement, type Space } from './model.js'
import { checkDirectory, LibraryError, type LibraryStore } from './store.js'
import { syncFolder, type FolderSync } from './sync-folder.js'
import type { ZipEntry } from './zip.js'

const gone = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

/**
 * The regular files of one recording folder (one level: recordings keep no subfolders). A recording can be written
 * to while it is exported (an atomic write's `<name>.<tail>.tmp`, a rendition's `.part`, a progress file deleted when
 * the work ends): the work files are left out, and a file that is gone by the time it is looked at is not listed.
 */
async function folderFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (/\.(part|tmp)$/.test(name)) continue
    const info = await lstat(path.join(dir, name)).catch((e: unknown) => { if (gone(e)) return undefined; throw e })
    if (info?.isFile()) out.push(name)
  }
  return out.sort()
}

/** Copies a recording's files; one deleted between the listing and its copy is skipped, as if listed a moment later. */
async function copyFolder(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true, mode: 0o700 })
  for (const name of await folderFiles(from)) {
    await cp(path.join(from, name), path.join(to, name)).catch((e: unknown) => { if (!gone(e)) throw e })
  }
}

/** The ids to export: the ones asked for (each must exist), or every recording outside the Trash. */
async function exportIds(library: Library, ids: string[] | undefined): Promise<string[]> {
  if (!ids || ids.length === 0) return (await library.list()).map((r) => r.id)
  for (const id of ids) if (!REC_ID.test(id) || !(await library.exists(id))) throw new LibraryError(404, `no recording ${id}`)
  return [...new Set(ids)]
}

/** A small manifest of how the exported recordings were organised (tags, folders, spaces), for a later import. */
async function manifest(store: LibraryStore, ids: string[]): Promise<Buffer> {
  const org = await store.org()
  const placements = Object.fromEntries(ids.filter((id) => org.placements[id]).map((id) => [id, org.placements[id]]))
  return Buffer.from(`${JSON.stringify({ formrecLibrary: 1, exportedAt: store.now().toISOString(), recordings: ids, placements, folders: org.folders, spaces: org.spaces.map(({ syncPath: _s, ...s }) => s) }, null, 2)}\n`)
}

export async function zipEntries(store: LibraryStore, ids?: string[]): Promise<ZipEntry[]> {
  const list = await exportIds(store.library, ids)
  const entries: ZipEntry[] = [{ name: 'formrec-library.json', data: await manifest(store, list) }]
  for (const id of list) {
    const dir = store.library.folder(id)
    for (const name of await folderFiles(dir)) entries.push({ name: `${id}/${name}`, file: path.join(dir, name), mayVanish: true })
  }
  return entries
}

/** Copy recordings into a new folder inside dest; returns that folder and how many were copied. */
export async function exportToFolder(store: LibraryStore, dest: string, ids?: string[]): Promise<{ folder: string; count: number }> {
  const root = await checkDirectory(dest)
  const list = await exportIds(store.library, ids)
  const stamp = store.now().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const folder = path.join(root, `formrec-export-${stamp}`)
  await mkdir(folder, { recursive: false, mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new LibraryError(409, `${folder} already exists`)
    throw e
  })
  for (const id of list) await copyFolder(store.library.folder(id), path.join(folder, id))
  await writeFile(path.join(folder, 'formrec-library.json'), await manifest(store, list), { mode: 0o600 })
  return { folder, count: list.length }
}

/**
 * Move recordings to another library (another profile's data folder): the folders move, the tags go with them, the
 * folders and spaces they sat in stay here (as in Loom's workspace transfer). Refused when the other library already
 * has a recording with the same id.
 */
export async function transfer(store: LibraryStore, ids: string[], otherDataDir: string): Promise<string[]> {
  const target = await checkDirectory(otherDataDir)
  if (path.resolve(target) === path.resolve(store.dataDir)) throw new LibraryError(409, 'that is this library')
  const list = await exportIds(store.library, ids)
  const recordings = path.join(target, 'recordings')
  await mkdir(recordings, { recursive: true, mode: 0o700 })
  for (const id of list) {
    if (await stat(path.join(recordings, id)).then(() => true, () => false)) throw new LibraryError(409, `the other library already has ${id}`)
  }
  const org = await store.org()
  const theirs = (await readFeatureJson(target, FEATURE_ID, 'organisation', OrgSchema).catch(() => undefined)) ?? emptyOrg()
  const moved: string[] = []
  for (const id of list) {
    const from = store.library.folder(id)
    const to = path.join(recordings, id)
    try {
      await rename(from, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await copyFolder(from, to)
      await rm(from, { recursive: true, force: true })
    }
    theirs.placements[id] = { ...emptyPlacement(), tags: org.placements[id]?.tags ?? [] }
    moved.push(id)
    try { store.events?.emit('removed', id) } catch { /* listeners must not fail a transfer */ }
  }
  await writeFeatureJson(target, FEATURE_ID, 'organisation', OrgSchema, theirs)
  for (const id of moved) await store.forget(id)
  return moved
}

export interface FolderImport { imported: { id: string; title: string; from: string }[]; skipped: { from: string; reason: string }[] }

/**
 * Import every video in a folder (and its subfolders, three levels down, at most 200 files a run). Files imported
 * before (same path, size and modification time) are skipped, so a folder can be scanned again and again.
 */
export async function importFolder(store: LibraryStore, folder: string, opts: { recursive?: boolean } = {}): Promise<FolderImport> {
  const root = await checkDirectory(folder)
  const org = await store.org()
  const seen = new Map(org.imported.map((f) => [f.path, f]))
  const found: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (found.length >= 200) return
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory() && opts.recursive !== false && depth < 3) await walk(full, depth + 1)
      else if (entry.isFile() && importType(entry.name)) found.push(full)
    }
  }
  await walk(root, 0)
  const result: FolderImport = { imported: [], skipped: [] }
  for (const file of found.sort()) {
    const info = await stat(file)
    const before = seen.get(file)
    if (before && before.size === info.size && before.mtimeMs === info.mtimeMs) {
      result.skipped.push({ from: file, reason: 'imported before' })
      continue
    }
    try {
      const r = await importFile(store.library, file, { now: store.now() })
      await store.noteImport(r.recording.id, file, { path: file, size: r.size, mtimeMs: r.mtimeMs })
      result.imported.push({ id: r.recording.id, title: r.recording.title, from: file })
    } catch (error) {
      result.skipped.push({ from: file, reason: (error as Error).message })
    }
  }
  return result
}

/**
 * Sync a team space with its folder in both directions, keeping every version (sync-folder.ts): this computer's
 * changes are published as new versions, newer versions from other computers are taken, and versions made at the same
 * time on two computers are kept side by side as conflicted copies for the person to pick from.
 */
export function syncSpace(store: LibraryStore, space: Space): Promise<FolderSync> {
  return syncFolder(store, space)
}

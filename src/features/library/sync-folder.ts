/**
 * A team space synced through a folder two or more computers share (Dropbox, iCloud, a network share), without ever
 * losing a version (R4-05). A shared folder cannot lock, so no two computers ever write the same file:
 *
 *   <folder>/.formrec-sync/<device>.json   each computer's own list: per recording a version vector, a content hash,
 *                                          the file hashes and where this computer put its files
 *   <folder>/<id>/                         the files of the first computer to publish a recording (the layout older
 *                                          FormRec versions wrote and read)
 *   <folder>/<id>/.by-<device>/            the files of a computer that changed a recording it did not first publish
 *
 * Each computer remembers, per recording, the version it last agreed on (a vector and a hash, in <data>/teamsync/).
 * A pass publishes this computer's change as a new version (its own vector plus one), then reads every other computer's
 * list: a version that is ahead of ours is taken (fast-forward); one we are ahead of is ignored; one made without
 * seeing ours (concurrent vectors, different content) is brought in as a "conflicted copy": a second recording in the
 * library, titled with a marker, sitting in the same space but outside the sync. The person keeps one (resolveConflict)
 * and the choice becomes a new version that is ahead of both, so every other computer follows. Files are verified by
 * hash before they are used, so a file Dropbox is still writing is picked up on the next pass.
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, unlink, type FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { RecordingSchema, type Recording } from '../../model/recording.js'
import { atomicWrite, newId } from '../../store/library.js'
import { readFeatureJson, readSidecar, removeSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import { ConflictSchema, DeviceSchema, FEATURE_ID, LinkSchema, VectorSchema, type Conflict, type Vector } from '../teamsync/model.js'
import { REC_ID, type Space } from './model.js'
import { checkDirectory, LibraryError, trash, type LibraryStore } from './store.js'

const SYNC_DIR = '.formrec-sync'
/** What stays on the computer that made it: shares, relay state, comments, per-video view settings, the link record. */
const LOCAL_ONLY = /^(share|relay|teamsync|engage|workspace)\.json$|^relay-manifest\.json$|^share-events\.jsonl$|\.(part|tmp|chunk)$/i
/** A synced file is one plain name inside its recording's folder: no separators, no leading dot, nothing a path would read as a folder. */
const FILE_NAME = /^[^.<>:"/\\|?*\x00-\x1f\x7f][^<>:"/\\|?*\x00-\x1f\x7f]{0,119}$/
/** Names Windows reads as something other than the file written: a trailing dot or space, or a device name. */
const WINDOWS_ALIAS = /[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i
/** A Windows 8.3 short name (SHARE~1.JSO): it can stand for a longer name, so it is never synced. */
const SHORT_NAME = /~\d/
/** Synced names are printable ASCII, so no file system maps one onto another name by Unicode case or normalization. */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/
const syncName = (name: string): boolean => PRINTABLE_ASCII.test(name) && FILE_NAME.test(name) && !WINDOWS_ALIAS.test(name) && !SHORT_NAME.test(name) && !LOCAL_ONLY.test(name)
/** Where a computer keeps its files of a recording in the share: the recording's own folder, or its `.by-<device>` folder. */
const FILE_DIR = /^(\.|\.by-d-[0-9a-f]{8})$/
const dirOf = (entry: { dir: string }, device: string): string | undefined => (entry.dir === '.' || entry.dir === `.by-${device}` ? entry.dir : undefined)

const EntrySchema = z.object({
  vector: VectorSchema,
  hash: z.string(),
  files: z.record(z.string().refine(syncName), z.string()),
  dir: z.string().regex(FILE_DIR),
  updatedAt: z.string(),
  title: z.string().max(300),
})
type Entry = z.infer<typeof EntrySchema>
const DeviceFileSchema = z.object({ formrecSync: z.literal(1), device: z.string().max(40), name: z.string().max(80), updatedAt: z.string(), recordings: z.record(z.string(), EntrySchema) })
type DeviceFile = z.infer<typeof DeviceFileSchema>

const FileCacheSchema = z.record(z.string(), z.object({ size: z.number(), mtimeMs: z.number(), sha: z.string() }))
const StateSchema = z.object({
  /** Per recording, the version this computer last agreed on. An empty hash forces the next pass to publish a new version. */
  known: z.record(z.string(), z.object({ vector: VectorSchema, hash: z.string() })).default({}),
  /** Per recording, the other computers' versions already brought in as conflicted copies (device id to hash). */
  seen: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  cache: z.record(z.string(), FileCacheSchema).default({}),
})
type State = z.infer<typeof StateSchema>

export interface FolderSync {
  pushed: string[]
  pulled: string[]
  conflicts?: string[]
}

// Identity ---------------------------------------------------------------------------------------------------------

/** This computer as the shared folder knows it: a random id kept in <data>/teamsync/device.json and a readable name. */
export async function deviceIdentity(dataDir: string): Promise<{ id: string; name: string }> {
  const have = await readFeatureJson(dataDir, FEATURE_ID, 'device', DeviceSchema).catch(() => undefined)
  if (have) return have
  const made = { id: `d-${randomBytes(4).toString('hex')}`, name: hostname().slice(0, 80) || 'This computer' }
  return writeFeatureJson(dataDir, FEATURE_ID, 'device', DeviceSchema, made)
}

// Vectors ----------------------------------------------------------------------------------------------------------

type Order = 'equal' | 'before' | 'after' | 'concurrent'

/** How `a` stands against `b`: before (a is older), after (a is newer), equal, or made without seeing each other. */
export function compareVectors(a: Vector, b: Vector): Order {
  let less = false
  let more = false
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k] ?? 0
    const y = b[k] ?? 0
    if (x < y) less = true
    if (x > y) more = true
  }
  return less && more ? 'concurrent' : less ? 'before' : more ? 'after' : 'equal'
}

export function mergeVectors(a: Vector, b: Vector): Vector {
  const out: Vector = { ...a }
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v)
  return out
}

const bump = (v: Vector, device: string): Vector => ({ ...v, [device]: (v[device] ?? 0) + 1 })
const total = (v: Vector): number => Object.values(v).reduce((n, x) => n + x, 0)

// Files ------------------------------------------------------------------------------------------------------------

async function shaOf(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const part of createReadStream(file)) h.update(part as Buffer)
  return h.digest('hex')
}

/** The syncable regular files of a folder (symlinks are never followed). */
async function syncFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!syncName(name)) continue
    if ((await lstat(path.join(dir, name)).catch(() => undefined))?.isFile()) out.push(name)
  }
  return out.sort()
}

/** File name to SHA-256 for a recording folder, using the cache for files whose size and time have not changed. */
async function hashFolder(dir: string, cache: z.infer<typeof FileCacheSchema>): Promise<{ files: Record<string, string>; cache: z.infer<typeof FileCacheSchema> }> {
  const files: Record<string, string> = {}
  const next: z.infer<typeof FileCacheSchema> = {}
  for (const name of await syncFiles(dir)) {
    const info = await stat(path.join(dir, name))
    const c = cache[name]
    const sha = c && c.size === info.size && c.mtimeMs === info.mtimeMs ? c.sha : await shaOf(path.join(dir, name))
    files[name] = sha
    next[name] = { size: info.size, mtimeMs: info.mtimeMs, sha }
  }
  return { files, cache: next }
}

const contentHash = (files: Record<string, string>): string => createHash('sha256').update(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([n, s]) => `${n}\0${s}\n`).join('')).digest('hex')

/** Two names a case-folding file system may treat as one entry (compared in NFC, upper and lower case). */
function sameFolded(a: string, b: string): boolean {
  const x = a.normalize('NFC')
  const y = b.normalize('NFC')
  return x.toUpperCase() === y.toUpperCase() || x.toLowerCase() === y.toLowerCase()
}

/** Link failures that mean the file system cannot hard-link here, not that the name is taken. */
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'ENOSYS'])
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0

/** A verified file in a folder only this computer writes: where it is, which file it is, and what it holds. */
interface Staged { path: string; dev: number; ino: number; sha: string }

/** SHA-256 of what a file handle holds, read from the start. */
async function shaOfHandle(handle: FileHandle): Promise<string> {
  const h = createHash('sha256')
  const buf = Buffer.alloc(1 << 16)
  for (let at = 0; ;) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, at)
    if (bytesRead === 0) return h.digest('hex')
    h.update(buf.subarray(0, bytesRead))
    at += bytesRead
  }
}

/** SHA-256 of a regular file, opened without following a link. */
async function shaNoFollow(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW)
  try {
    return (await handle.stat()).isFile() ? await shaOfHandle(handle) : ''
  } finally {
    await handle.close()
  }
}

/** True while the staged path still holds the regular file that was written and hashed. */
async function stillStaged(staged: Staged): Promise<boolean> {
  const now = await lstat(staged.path).catch(() => undefined)
  return now !== undefined && now.isFile() && now.dev === staged.dev && now.ino === staged.ino
}

/**
 * stillStaged, and the bytes at the staged path still hash to what was verified. The device and inode alone do not
 * prove it is the same file: Linux file systems hand a freed inode number to the next file created, so a file deleted
 * and written again under the same name can carry the identity of the one staged.
 */
async function stillVerified(staged: Staged): Promise<boolean> {
  if (!(await stillStaged(staged))) return false
  const handle = await open(staged.path, constants.O_RDONLY | NO_FOLLOW).catch(() => undefined)
  if (!handle) return false
  try {
    const now = await handle.stat()
    return now.isFile() && now.dev === staged.dev && now.ino === staged.ino && (await shaOfHandle(handle)) === staged.sha
  } finally {
    await handle.close()
  }
}

/** A file already in a private staging folder, taken as staged when it is a regular file. */
async function stagedAt(file: string, sha: string): Promise<Staged | undefined> {
  const info = await lstat(file).catch(() => undefined)
  return info?.isFile() ? { path: file, dev: info.dev, ino: info.ino, sha } : undefined
}

/**
 * Copy one file into a private staging folder under a new name and confirm its hash. The file is created fresh (never
 * opened through an entry already there) and hashed through the handle that wrote it.
 */
async function stageFile(source: string, tmp: string, sha: string): Promise<Staged | undefined> {
  const handle = await open(tmp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600)
  try {
    const src = await open(source, constants.O_RDONLY | NO_FOLLOW)
    try {
      for await (const part of src.createReadStream({ autoClose: false })) await handle.write(part as Buffer)
    } finally {
      await src.close()
    }
    if ((await shaOfHandle(handle)) !== sha) return undefined
    const mine = await handle.stat()
    const staged = { path: tmp, dev: mine.dev, ino: mine.ino, sha }
    return (await stillStaged(staged)) ? staged : undefined
  } finally {
    await handle.close()
  }
}

/** Whether a name can be placed in a folder: 'exact' when a file is there under exactly that name, 'absent' when nothing is, undefined when another entry folds to it or a folder holds it. */
async function nameState(dir: string, name: string): Promise<'exact' | 'absent' | undefined> {
  const entries = await readdir(dir)
  if (entries.some((entry) => entry !== name && sameFolded(entry, name))) return undefined
  if (!entries.includes(name)) return 'absent'
  return (await lstat(path.join(dir, name))).isDirectory() ? undefined : 'exact'
}

/** Move a staged file into a folder on the same volume: one rename over an earlier version, a hard link for a new name. */
async function moveStaged(staged: Staged, to: string, state: 'exact' | 'absent'): Promise<boolean> {
  if (state === 'exact') {
    await rename(staged.path, to)
    return true
  }
  try {
    await link(staged.path, to)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? ''
    if (code === 'EEXIST' || !NO_LINK.has(code) || !(await stillVerified(staged))) return false
    await rename(staged.path, to)
    return true
  }
  await unlink(staged.path)
  return true
}

/** Copy a staged file into a folder on another volume, never over an entry that appeared meanwhile, and check what landed. */
async function copyStaged(staged: Staged, to: string, state: 'exact' | 'absent'): Promise<boolean> {
  if (state === 'exact') await unlink(to)
  try {
    await copyFile(staged.path, to, constants.COPYFILE_EXCL)
  } catch {
    return false
  }
  if ((await shaNoFollow(to).catch(() => '')) === staged.sha) return true
  await rm(to, { force: true })
  return false
}

/**
 * Put a staged file in place under exactly the name given, never over another entry. The target folder is read first
 * and an entry that differs from the name but folds to it refuses the move, and the staged file is checked to be the
 * one verified right before it moves. Returns false when the file was not placed.
 */
async function placeExact(staged: Staged, to: string): Promise<boolean> {
  const dir = path.dirname(to)
  const state = await nameState(dir, path.basename(to))
  if (!state || !(await stillVerified(staged))) return false
  const sameVolume = (await stat(path.dirname(staged.path))).dev === (await stat(dir)).dev
  if (!(await (sameVolume ? moveStaged(staged, to, state) : copyStaged(staged, to, state)))) return false
  return (await readdir(dir)).includes(path.basename(to))
}

/**
 * Copy files from `from` into `to`, skipping any already there with the same hash. Each is verified in a private
 * staging folder under `scratch` (FormRec's own data folder, which the share cannot write) and then placed whole
 * (placeExact), so a reader never sees half a file.
 */
async function copyVerified(scratch: string, from: string, to: string, files: Record<string, string>, have: Record<string, string> = {}): Promise<boolean> {
  await mkdir(to, { recursive: true, mode: 0o700 })
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  const work = await mkdtemp(path.join(scratch, 'stage-'))
  try {
    for (const [name, sha] of Object.entries(files)) {
      if (!syncName(name)) return false
      if (have[name] === sha) continue
      if (!(await lstat(path.join(from, name)).catch(() => undefined))?.isFile()) return false
      const tmp = path.join(work, `.${name}.${randomBytes(6).toString('hex')}.tmp`)
      const staged = await stageFile(path.join(from, name), tmp, sha).catch(() => undefined)
      if (!staged || !(await placeExact(staged, path.join(to, name)).catch(() => false))) return false
    }
    return true
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/** This computer's private working folder for the sync, inside FormRec's data folder. */
const scratchOf = (store: LibraryStore): string => path.join(store.dataDir, 'teamsync')

/** Move a file from a private staging folder into a recording folder, under exactly its name. */
async function moveFromStaging(staging: string, into: string, name: string, sha: string): Promise<boolean> {
  const staged = await stagedAt(path.join(staging, name), sha)
  return staged !== undefined && (await placeExact(staged, path.join(into, name)).catch(() => false))
}

// State ------------------------------------------------------------------------------------------------------------

const stateName = (spaceId: string): string => `folder-${spaceId}`

async function readState(dataDir: string, spaceId: string): Promise<State> {
  return (await readFeatureJson(dataDir, FEATURE_ID, stateName(spaceId), StateSchema).catch(() => undefined)) ?? StateSchema.parse({})
}

async function readDevices(root: string, self: string): Promise<DeviceFile[]> {
  const out: DeviceFile[] = []
  for (const name of await readdir(path.join(root, SYNC_DIR)).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue
    try {
      const f = DeviceFileSchema.parse(JSON.parse(await readFile(path.join(root, SYNC_DIR, name), 'utf8')))
      if (f.device !== self && name === `${f.device}.json`) out.push(f)
    } catch { /* a file still being written, or not ours: the next pass reads it */ }
  }
  return out
}

async function writeDeviceFile(root: string, file: DeviceFile): Promise<void> {
  await mkdir(path.join(root, SYNC_DIR), { recursive: true, mode: 0o700 })
  await atomicWrite(path.join(root, SYNC_DIR, `${file.device}.json`), `${JSON.stringify(file, null, 2)}\n`)
}

// Remote versions --------------------------------------------------------------------------------------------------

interface Remote { device: string; name: string; entry: Entry; dir: string }

/** A folder inside the share reached without passing through a link: undefined when a part of it is a link or a file. */
async function plainFolder(root: string, parts: string[]): Promise<string | undefined> {
  let at = root
  for (const part of parts) {
    at = path.join(at, part)
    const info = await lstat(at).catch(() => undefined)
    if (info && !info.isDirectory()) return undefined
  }
  return at
}

async function readOutside(dir: string, name: string): Promise<Recording | undefined> {
  if (!REC_ID.test(name)) return undefined
  if (!(await lstat(path.join(dir, name)).catch(() => undefined))?.isDirectory()) return undefined
  try {
    const rec = RecordingSchema.parse(JSON.parse(await readFile(path.join(dir, name, 'recording.json'), 'utf8')))
    return rec.id === name ? rec : undefined
  } catch {
    return undefined
  }
}

/** Every other computer's versions by recording id, plus folders older FormRec versions (or a person) put there. */
async function remotesOf(root: string, devices: DeviceFile[], ownHeads: Iterable<string>): Promise<Map<string, Remote[]>> {
  const out = new Map<string, Remote[]>()
  const add = (id: string, r: Remote): void => { out.set(id, [...(out.get(id) ?? []), r]) }
  const headOwned = new Set<string>(ownHeads)
  for (const d of devices) for (const [id, entry] of Object.entries(d.recordings)) {
    const dir = dirOf(entry, d.device)
    if (!REC_ID.test(id) || dir === undefined) continue
    if (dir === '.') headOwned.add(id)
    const from = await plainFolder(root, dir === '.' ? [id] : [id, dir])
    if (from) add(id, { device: d.device, name: d.name, entry, dir: from })
  }
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (name.startsWith('.') || headOwned.has(name)) continue
    const rec = await readOutside(root, name)
    if (!rec) continue
    const folder = path.join(root, name)
    const { files } = await hashFolder(folder, {})
    add(name, { device: 'legacy', name: 'a teammate', dir: folder, entry: { vector: { legacy: 1 }, hash: contentHash(files), files, dir: '.', updatedAt: rec.createdAt, title: rec.title } })
  }
  return out
}

// One pass ---------------------------------------------------------------------------------------------------------

/** Bring a remote version's files into a recording folder, removing syncable files it does not have. */
async function applyRemote(scratch: string, from: Remote, folder: string): Promise<boolean> {
  const here = (await hashFolder(folder, {})).files
  if (!(await copyVerified(scratch, from.dir, folder, from.entry.files, here))) return false
  for (const name of Object.keys(here)) if (!(name in from.entry.files)) await rm(path.join(folder, name), { force: true })
  return true
}

/**
 * Write recording.json and announce the save, without Library.save: save regenerates captions.vtt and chapters.vtt from
 * the chapters, which would overwrite edited captions that arrived byte for byte from another computer.
 */
async function writeRecording(store: LibraryStore, rec: Recording): Promise<void> {
  const valid = RecordingSchema.parse(rec)
  await atomicWrite(path.join(store.library.folder(valid.id), 'recording.json'), `${JSON.stringify(valid, null, 2)}\n`)
  try { store.library.events.emit('saved', valid) } catch { /* listeners must not fail a sync */ }
}

async function conflictCopy(store: LibraryStore, space: Space, id: string, from: Remote, now: Date): Promise<string | undefined> {
  const staging = path.join(store.dataDir, 'teamsync', `incoming-${randomBytes(4).toString('hex')}`)
  try {
    if (!(await copyVerified(scratchOf(store), from.dir, staging, from.entry.files))) return undefined
    const rec = RecordingSchema.parse(JSON.parse(await readFile(path.join(staging, 'recording.json'), 'utf8')))
    const copyId = newId(rec.title, now)
    const folder = await store.library.prepare(copyId)
    for (const [name, sha] of Object.entries(from.entry.files)) if (!(await moveFromStaging(staging, folder, name, sha))) return undefined
    const next: Recording = { ...rec, id: copyId, title: `${rec.title} (conflicted copy from ${from.name})` }
    delete next.owner
    await writeRecording(store, next)
    const conflict: Conflict = { of: id, spaceId: space.id, device: from.device, deviceName: from.name, title: rec.title, at: now.toISOString(), remoteVector: from.entry.vector, remoteHash: from.entry.hash }
    await writeSidecar(store.library, copyId, FEATURE_ID, LinkSchema, { teamsync: 1, conflict })
    await store.place([copyId], { spaceId: space.id, mode: 'add' })
    return copyId
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/** The recordings that take part in a space's sync: placed in it, here, not in the Trash and not conflicted copies. */
async function localIds(store: LibraryStore, space: Space): Promise<string[]> {
  const org = await store.org()
  const out: string[] = []
  for (const [id, p] of Object.entries(org.placements)) {
    if (!p.spaces.includes(space.id) || p.trashedAt || !(await store.library.exists(id))) continue
    const link = await readSidecar(store.library, id, FEATURE_ID, LinkSchema).catch(() => undefined)
    if (!link?.conflict) out.push(id)
  }
  return out
}

/**
 * Sync a team space with its folder: publish this computer's changes as new versions, take versions that are ahead of
 * ours, and keep concurrent ones as conflicted copies. Never overwrites a version it has not seen.
 */
export async function syncFolder(store: LibraryStore, space: Space): Promise<FolderSync> {
  if (space.kind !== 'synced' || !space.syncPath) throw new LibraryError(409, `${space.name} is not a synced space`)
  const root = await checkDirectory(space.syncPath)
  const me = await deviceIdentity(store.dataDir)
  const now = store.now()
  const state = await readState(store.dataDir, space.id)
  const mineFile: DeviceFile = (await readFile(path.join(root, SYNC_DIR, `${me.id}.json`), 'utf8').then((t) => DeviceFileSchema.parse(JSON.parse(t))).catch(() => undefined))
    ?? { formrecSync: 1, device: me.id, name: me.name, updatedAt: now.toISOString(), recordings: {} }
  const ownHeads = Object.entries(mineFile.recordings).filter(([, e]) => dirOf(e, me.id) === '.').map(([id]) => id)
  const remotes = await remotesOf(root, await readDevices(root, me.id), ownHeads)
  const org = await store.org()
  const result: FolderSync = { pushed: [], pulled: [], conflicts: [] }
  let mineChanged = mineFile.name !== me.name
  const ids = new Set([...(await localIds(store, space)), ...remotes.keys()])
  for (const id of [...ids].sort()) {
    const folder = store.library.folder(id)
    const placed = org.placements[id]
    if (placed?.trashedAt) continue
    let exists = await store.library.exists(id)
    const link = exists ? await readSidecar(store.library, id, FEATURE_ID, LinkSchema).catch(() => undefined) : undefined
    if (link?.conflict) continue
    // A recording that is here but not in this space is not this space's to overwrite.
    if (exists && !placed?.spaces.includes(space.id) && !state.known[id]) continue
    const others = (remotes.get(id) ?? []).sort((a, b) => total(b.entry.vector) - total(a.entry.vector) || b.entry.updatedAt.localeCompare(a.entry.updatedAt))
    let known = state.known[id]
    let files: Record<string, string> = {}
    if (exists) {
      const hashed = await hashFolder(folder, state.cache[id] ?? {})
      files = hashed.files
      state.cache[id] = hashed.cache
    }
    const hash = exists ? contentHash(files) : ''
    // Publish what changed here as this computer's next version.
    if (exists && (!known || known.hash !== hash)) {
      const same = !known ? others.find((o) => o.entry.hash === hash) : undefined
      if (same) {
        known = { vector: same.entry.vector, hash }
      } else {
        const vector = bump(known?.vector ?? {}, me.id)
        const mine = mineFile.recordings[id]
        const dir = (mine && dirOf(mine, me.id)) ?? (others.some((o) => o.dir === path.join(root, id)) || (await readOutside(root, id)) ? `.by-${me.id}` : '.')
        const target = await plainFolder(root, dir === '.' ? [id] : [id, dir])
        if (!target) continue
        const have = (await hashFolder(target, {})).files
        if (!(await copyVerified(scratchOf(store), folder, target, files, have))) continue
        for (const name of Object.keys(have)) if (!(name in files)) await rm(path.join(target, name), { force: true })
        const title = (await store.library.get(id).catch(() => undefined))?.title ?? id
        mineFile.recordings[id] = { vector, hash, files, dir, updatedAt: now.toISOString(), title }
        mineChanged = true
        known = { vector, hash }
        result.pushed.push(id)
      }
    }
    // Then look at everyone else's versions of it.
    for (const other of others) {
      if (other.device === me.id) continue
      const relation = known ? compareVectors(other.entry.vector, known.vector) : 'after'
      if (relation === 'equal' || relation === 'before') continue
      if (relation === 'after' && !exists) {
        const staging = path.join(store.dataDir, 'teamsync', `incoming-${randomBytes(4).toString('hex')}`)
        try {
          if (!(await copyVerified(scratchOf(store), other.dir, staging, other.entry.files))) continue
          const rec = RecordingSchema.parse(JSON.parse(await readFile(path.join(staging, 'recording.json'), 'utf8')))
          if (rec.id !== id) continue
          const into = await store.library.prepare(id)
          let placed = true
          for (const [name, sha] of Object.entries(other.entry.files)) if (placed) placed = await moveFromStaging(staging, into, name, sha)
          if (!placed) continue
          try { store.library.events.emit('saved', rec) } catch { /* listeners must not fail a sync */ }
        } finally {
          await rm(staging, { recursive: true, force: true })
        }
        exists = true
        const after = await hashFolder(folder, {})
        state.cache[id] = after.cache
        known = { vector: other.entry.vector, hash: contentHash(after.files) }
        result.pulled.push(id)
        await store.place([id], { spaceId: space.id, mode: 'add' })
      } else if (relation === 'after') {
        if (other.entry.hash === known!.hash) {
          known = { vector: mergeVectors(known!.vector, other.entry.vector), hash: known!.hash }
          continue
        }
        if (!(await applyRemote(scratchOf(store), other, folder))) continue
        const after = await hashFolder(folder, {})
        state.cache[id] = after.cache
        known = { vector: other.entry.vector, hash: contentHash(after.files) }
        const rec = await store.library.get(id).catch(() => undefined)
        if (rec) store.library.events.emit('saved', rec)
        result.pulled.push(id)
      } else if (other.entry.hash === known!.hash) {
        known = { vector: mergeVectors(known!.vector, other.entry.vector), hash: known!.hash }
      } else if (state.seen[id]?.[other.device] !== other.entry.hash) {
        const copy = await conflictCopy(store, space, id, other, now)
        if (!copy) continue
        state.seen[id] = { ...state.seen[id], [other.device]: other.entry.hash }
        result.conflicts!.push(copy)
      }
    }
    if (known) state.known[id] = known
  }
  if (mineChanged) {
    mineFile.name = me.name
    mineFile.updatedAt = now.toISOString()
    await writeDeviceFile(root, mineFile)
  }
  await writeFeatureJson(store.dataDir, FEATURE_ID, stateName(space.id), StateSchema, state)
  await store.noteSynced(space.id, now.toISOString())
  if (result.conflicts!.length === 0) delete result.conflicts
  return result
}

// Conflicts --------------------------------------------------------------------------------------------------------

export interface ConflictItem { id: string; of: string; ofTitle: string; title: string; spaceId: string; device: string; deviceName: string; at: string }

/** The conflicted copies waiting for the person to pick a version. */
export async function listConflicts(store: LibraryStore): Promise<ConflictItem[]> {
  const out: ConflictItem[] = []
  for (const rec of await store.library.list()) {
    const link = await readSidecar(store.library, rec.id, FEATURE_ID, LinkSchema).catch(() => undefined)
    if (!link?.conflict) continue
    const original = await store.library.get(link.conflict.of).catch(() => undefined)
    out.push({ id: rec.id, of: link.conflict.of, ofTitle: original?.title ?? link.conflict.title, title: rec.title, spaceId: link.conflict.spaceId, device: link.conflict.device, deviceName: link.conflict.deviceName, at: link.conflict.at })
  }
  return out.sort((a, b) => b.at.localeCompare(a.at))
}

/**
 * Pick a version. 'mine' keeps what this computer has; 'theirs' puts the conflicted copy's files in its place. Either
 * way the other version goes to the Trash (restorable, never deleted here), and the choice is published on the next
 * pass as a version ahead of both, so every computer follows it. Returns the recording that stays.
 */
export async function resolveConflict(store: LibraryStore, conflictId: string, keep: 'mine' | 'theirs'): Promise<{ kept: string }> {
  const link = await readSidecar(store.library, conflictId, FEATURE_ID, LinkSchema).catch(() => undefined)
  const conflict = link?.conflict ? ConflictSchema.parse(link.conflict) : undefined
  if (!conflict) throw new LibraryError(404, `${conflictId} is not a conflicted copy`)
  const space = (await store.org()).spaces.find((s) => s.id === conflict.spaceId)
  const state = await readState(store.dataDir, conflict.spaceId)
  const known = state.known[conflict.of]
  const original = await store.library.exists(conflict.of)
  if (keep === 'theirs') {
    if (!original) throw new LibraryError(404, `the recording this was a conflict of is gone`)
    const from = store.library.folder(conflictId)
    const into = store.library.folder(conflict.of)
    const theirs = (await hashFolder(from, {})).files
    const mine = (await hashFolder(into, {})).files
    if (!(await copyVerified(scratchOf(store), from, into, theirs, mine))) throw new LibraryError(409, 'the conflicted copy could not be read')
    for (const name of Object.keys(mine)) if (!(name in theirs)) await rm(path.join(into, name), { force: true })
    const rec = RecordingSchema.parse(JSON.parse(await readFile(path.join(into, 'recording.json'), 'utf8')))
    await writeRecording(store, { ...rec, id: conflict.of, title: conflict.title })
  }
  // The choice supersedes both versions: merge their vectors and force the next pass to publish a new one.
  state.known[conflict.of] = { vector: mergeVectors(known?.vector ?? {}, conflict.remoteVector), hash: '' }
  await writeFeatureJson(store.dataDir, FEATURE_ID, stateName(conflict.spaceId), StateSchema, state)
  await removeSidecar(store.library, conflictId, FEATURE_ID)
  await trash(store.library, store.dataDir, [conflictId], store.now, { actor: 'me', action: 'trashed', detail: `conflicted copy, ${keep === 'mine' ? 'kept the version on this computer' : 'kept the other version'}` })
  if (space?.kind === 'synced' && space.syncPath) await syncFolder(store, space).catch(() => undefined)
  return { kept: conflict.of }
}

/** Where a team folder's own bookkeeping sits, for tests and for people who wonder. */
export const SYNC_FOLDER = SYNC_DIR

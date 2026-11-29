/**
 * The folder sync reads lists other computers wrote into the shared folder. A file name in such a list is one plain
 * name inside the recording's folder, and a recording's folder in the share is its own `<id>/` or `<id>/.by-<device>/`:
 * a list that names anything else is not followed, and no file outside those folders is written or removed.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { LibraryStore } from '../src/features/library/store.js'
import { deviceIdentity, SYNC_FOLDER, syncFolder } from '../src/features/library/sync-folder.js'
import { tempDir } from './helpers.js'

interface Computer { store: LibraryStore; lib: Library; spaceId: string; dataDir: string }

async function computer(shared: string): Promise<Computer> {
  const dataDir = await tempDir('formrec-names-')
  const lib = new Library(dataDir)
  const store = new LibraryStore(lib, dataDir, lib.events)
  const space = await store.createSpace({ name: 'Design team', visibility: 'open', kind: 'synced', syncPath: shared })
  return { store, lib, spaceId: space.id, dataDir }
}

const run = async (c: Computer) => syncFolder(c.store, (await c.store.org()).spaces.find((s) => s.id === c.spaceId)!)
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')
const present = async (p: string): Promise<boolean> => (await stat(p).catch(() => undefined)) !== undefined

function recordingJson(id: string): string {
  return JSON.stringify({ formrec: 1, id, title: 'Shared', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] })
}

async function writeList(shared: string, device: string, id: string, files: Record<string, string>, dir = '.', vector: Record<string, number> = { [device]: 1 }): Promise<void> {
  await mkdir(path.join(shared, SYNC_FOLDER), { recursive: true })
  const entry = { vector, hash: sha(JSON.stringify(files)), files, dir, updatedAt: '2026-11-05T00:00:00Z', title: 'Shared' }
  await writeFile(path.join(shared, SYNC_FOLDER, `${device}.json`), JSON.stringify({ formrecSync: 1, device, name: 'Other', updatedAt: '2026-11-05T00:00:00Z', recordings: { [id]: entry } }))
}

describe('file names in another computer\'s list', () => {
  it('keeps every file it brings in inside the recording\'s folder', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const me = await computer(shared)
    const id = 'shared-2026-11-05-aaaaaa'
    const payload = '{"placed":true}\n'
    const name = 'x/../../desktop/placed.json'
    await mkdir(path.join(shared, id), { recursive: true })
    await writeFile(path.join(shared, id, 'recording.json'), recordingJson(id))
    await mkdir(path.join(shared, 'desktop'), { recursive: true })
    await writeFile(path.join(shared, 'desktop', 'placed.json'), payload)
    await writeList(shared, 'd-0000abcd', id, { 'recording.json': sha(recordingJson(id)), [name]: sha(payload) })
    await run(me)
    expect(await present(path.join(me.dataDir, 'desktop', 'placed.json'))).toBe(false)
    expect(await present(path.join(me.dataDir, 'teamsync', 'desktop', 'placed.json'))).toBe(false)
    const teamsync = await readdir(path.join(me.dataDir, 'teamsync')).catch(() => [] as string[])
    expect(teamsync.filter((n) => !n.endsWith('.json'))).toEqual([])
  })

  it('does not read a version from a folder outside the recording\'s own', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const elsewhere = await tempDir('formrec-names-elsewhere-')
    const me = await computer(shared)
    const id = 'shared-2026-11-05-bbbbbb'
    await writeFile(path.join(elsewhere, 'recording.json'), recordingJson(id))
    const rel = path.relative(path.join(shared, id), elsewhere)
    await writeList(shared, 'd-0000abcd', id, { 'recording.json': sha(recordingJson(id)) }, rel)
    expect((await run(me)).pulled).toEqual([])
    expect(await me.lib.exists(id)).toBe(false)
  })
})

describe('where this computer publishes', () => {
  it('never removes files outside the share when its own list was changed', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const elsewhere = await tempDir('formrec-names-elsewhere-')
    const me = await computer(shared)
    const id = 'mine-2026-11-05-cccccc'
    const dir = await me.lib.prepare(id)
    await writeFile(path.join(dir, 'video.webm'), 'bytes')
    await me.lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', mode: 'walkthrough', video: 'video.webm', durationMs: 5000, chapters: [] })
    await me.store.place([id], { spaceId: me.spaceId, mode: 'add' })
    expect((await run(me)).pushed).toEqual([id])
    await writeFile(path.join(elsewhere, 'keep.txt'), 'keep me')
    const mine = path.join(shared, SYNC_FOLDER, `${(await deviceIdentity(me.dataDir)).id}.json`)
    const list = JSON.parse(await readFile(mine, 'utf8'))
    list.recordings[id].dir = path.relative(path.join(shared, id), elsewhere)
    await writeFile(mine, JSON.stringify(list))
    await me.lib.save({ ...(await me.lib.get(id))!, title: 'Mine, renamed' })
    expect((await run(me)).pushed).toEqual([id])
    expect(await readFile(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('keep me')
    expect(await present(path.join(elsewhere, 'recording.json'))).toBe(false)
  })
})

describe('names and folders that stay local', () => {
  it.each(['share.json', 'Share.JSON', 'workspace.json', 'notes.txt.', 'notes.txt ', 'CON', 'nul.txt', 'a\u0007b', 'a|b', 'SHARE~1.JSO', 'notes~2.txt', 'RELAY-~1.JSO', '\u017fhare.json', 'n\u043etes.txt', '\u212aeys.txt', 'cafe\u0301.txt', 'notes\u00a0.txt'])('does not bring in a file named %j', async (name) => {
    const shared = await tempDir('formrec-names-shared-')
    const me = await computer(shared)
    const id = 'shared-2026-11-05-dddddd'
    const from = path.join(shared, id, '.by-d-0000abcd')
    await mkdir(from, { recursive: true })
    await writeFile(path.join(from, 'recording.json'), recordingJson(id))
    await writeFile(path.join(from, name), '{"local":false}\n')
    await writeList(shared, 'd-0000abcd', id, { 'recording.json': sha(recordingJson(id)), [name]: sha('{"local":false}\n') }, '.by-d-0000abcd')
    await run(me)
    const here = await readdir(me.lib.folder(id)).catch(() => [] as string[])
    expect(here.map((n) => n.toLowerCase())).not.toContain(name.toLowerCase())
  })

  it('does not count a file as published when the share lists it under another name', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const probe = path.join(shared, 'Probe.txt')
    await writeFile(probe, 'probe')
    const foldsCase = await present(path.join(shared, 'probe.txt'))
    await rm(probe)
    if (!foldsCase) return
    const me = await computer(shared)
    const id = 'mine-2026-11-05-hhhhhh'
    const dir = await me.lib.prepare(id)
    await writeFile(path.join(dir, 'notes.txt'), 'mine')
    await me.lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] })
    await me.store.place([id], { spaceId: me.spaceId, mode: 'add' })
    await mkdir(path.join(shared, id), { recursive: true })
    await writeFile(path.join(shared, id, 'Notes.txt'), 'theirs')
    expect((await run(me)).pushed).toEqual([])
    expect(await readdir(path.join(shared, id))).toContain('Notes.txt')
  })

  it('does not read a recording folder in the share that is a link', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const elsewhere = await tempDir('formrec-names-elsewhere-')
    const me = await computer(shared)
    const id = 'shared-2026-11-05-eeeeee'
    await writeFile(path.join(elsewhere, 'recording.json'), recordingJson(id))
    await symlink(elsewhere, path.join(shared, id))
    await writeList(shared, 'd-0000abcd', id, { 'recording.json': sha(recordingJson(id)) })
    expect((await run(me)).pulled).toEqual([])
    expect(await me.lib.exists(id)).toBe(false)
  })

  it('does not bring in a file that is a link', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const elsewhere = await tempDir('formrec-names-elsewhere-')
    const me = await computer(shared)
    const id = 'shared-2026-11-05-ffffff'
    const from = path.join(shared, id, '.by-d-0000abcd')
    await mkdir(from, { recursive: true })
    await writeFile(path.join(from, 'recording.json'), recordingJson(id))
    await writeFile(path.join(elsewhere, 'notes.txt'), 'outside')
    await symlink(path.join(elsewhere, 'notes.txt'), path.join(from, 'notes.txt'))
    await writeList(shared, 'd-0000abcd', id, { 'recording.json': sha(recordingJson(id)), 'notes.txt': sha('outside') }, '.by-d-0000abcd')
    await run(me)
    expect(await lstat(path.join(me.lib.folder(id), 'notes.txt')).catch(() => undefined)).toBeUndefined()
  })

  it('does not publish through a recording folder in the share that became a link', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const elsewhere = await tempDir('formrec-names-elsewhere-')
    const moved = await tempDir('formrec-names-moved-')
    const me = await computer(shared)
    const id = 'mine-2026-11-05-gggggg'
    const dir = await me.lib.prepare(id)
    await writeFile(path.join(dir, 'video.webm'), 'bytes')
    await me.lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', mode: 'walkthrough', video: 'video.webm', durationMs: 5000, chapters: [] })
    await me.store.place([id], { spaceId: me.spaceId, mode: 'add' })
    expect((await run(me)).pushed).toEqual([id])
    await rename(path.join(shared, id), path.join(moved, id))
    await writeFile(path.join(elsewhere, 'keep.txt'), 'keep me')
    await symlink(elsewhere, path.join(shared, id))
    await me.lib.save({ ...(await me.lib.get(id))!, title: 'Mine, renamed' })
    expect((await run(me)).pushed).toEqual([])
    expect(await readFile(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('keep me')
    expect(await present(path.join(elsewhere, 'recording.json'))).toBe(false)
  })
})

describe('placing a file next to one whose name folds to the same', () => {
  it('does not publish over a file in the share whose name differs only in case', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const me = await computer(shared)
    const id = 'mine-2026-11-05-iiiiii'
    const dir = await me.lib.prepare(id)
    await writeFile(path.join(dir, 'notes.txt'), 'mine')
    await me.lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] })
    await me.store.place([id], { spaceId: me.spaceId, mode: 'add' })
    await mkdir(path.join(shared, id), { recursive: true })
    await writeFile(path.join(shared, id, 'NOTES.TXT'), 'theirs')
    expect((await run(me)).pushed).toEqual([])
    expect(await readdir(path.join(shared, id))).not.toContain('notes.txt')
    expect(await readFile(path.join(shared, id, 'NOTES.TXT'), 'utf8')).toBe('theirs')
  })

  it('keeps a local-only file when a newer version lists a name that folds to it', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const me = await computer(shared)
    const id = 'mine-2026-11-05-jjjjjj'
    const dir = await me.lib.prepare(id)
    await me.lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] })
    await me.store.place([id], { spaceId: me.spaceId, mode: 'add' })
    await writeFile(path.join(dir, 'share.json'), '{"local":true}\n')
    expect((await run(me)).pushed).toEqual([id])
    const self = (await deviceIdentity(me.dataDir)).id
    const alias = 'ſhare.json'
    const from = path.join(shared, id, '.by-d-0000abcd')
    const rec = await readFile(path.join(dir, 'recording.json'), 'utf8')
    await mkdir(from, { recursive: true })
    await writeFile(path.join(from, 'recording.json'), rec)
    await writeFile(path.join(from, alias), '{"local":false}\n')
    await writeList(shared, 'd-0000abcd', id, { 'recording.json': sha(rec), [alias]: sha('{"local":false}\n') }, '.by-d-0000abcd', { [self]: 1, 'd-0000abcd': 1 })
    expect((await run(me)).pulled).toEqual([])
    expect(await readdir(dir)).not.toContain(alias)
    expect(await readFile(path.join(dir, 'share.json'), 'utf8')).toBe('{"local":true}\n')
  })

  it('still replaces an earlier version of the same file under exactly its name', async () => {
    const shared = await tempDir('formrec-names-shared-')
    const me = await computer(shared)
    const id = 'mine-2026-11-05-kkkkkk'
    const dir = await me.lib.prepare(id)
    await writeFile(path.join(dir, 'notes.txt'), 'first')
    await me.lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] })
    await me.store.place([id], { spaceId: me.spaceId, mode: 'add' })
    expect((await run(me)).pushed).toEqual([id])
    await writeFile(path.join(dir, 'notes.txt'), 'second')
    expect((await run(me)).pushed).toEqual([id])
    expect(await readFile(path.join(shared, id, 'notes.txt'), 'utf8')).toBe('second')
    expect((await readdir(path.join(shared, id))).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })
})

/**
 * The folder sync of a team space with conflict handling (R4-05): two computers, each with its own data folder, share one
 * folder like Dropbox would. Real files, real hashes; no version is ever lost. A change on one computer is taken by the
 * other; changes on both at once stay side by side as conflicted copies with a marker, the person picks one and the pick
 * reaches the other computer; the files each computer wrote stay in the folder, one writer per file.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { LibraryStore } from '../src/features/library/store.js'
import { deviceIdentity, listConflicts, resolveConflict, SYNC_FOLDER, syncFolder } from '../src/features/library/sync-folder.js'
import { syncSpace } from '../src/features/library/transfer.js'
import { tempDir } from './helpers.js'

interface Computer { store: LibraryStore; lib: Library; spaceId: string }

let shared: string
let a: Computer
let b: Computer
const VIDEO = Buffer.from('not really a video but bytes that must arrive intact '.repeat(500))

async function computer(): Promise<Computer> {
  const dataDir = await tempDir('formrec-teamsync-')
  const lib = new Library(dataDir)
  const store = new LibraryStore(lib, dataDir, lib.events)
  const space = await store.createSpace({ name: 'Design team', visibility: 'open', kind: 'synced', syncPath: shared })
  return { store, lib, spaceId: space.id }
}

const space = async (c: Computer) => (await c.store.org()).spaces.find((s) => s.id === c.spaceId)!
const run = async (c: Computer) => syncFolder(c.store, await space(c))
const titleOf = async (c: Computer, id: string) => (await c.lib.get(id))?.title

async function make(c: Computer, id: string, title: string): Promise<void> {
  const dir = await c.lib.prepare(id)
  await writeFile(path.join(dir, 'video.webm'), VIDEO)
  await c.lib.save({ formrec: 1, id, title, summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', mode: 'walkthrough', video: 'video.webm', durationMs: 5000, chapters: [] })
  await c.store.place([id], { spaceId: c.spaceId, mode: 'add' })
}

async function rename(c: Computer, id: string, title: string): Promise<void> {
  await c.lib.save({ ...(await c.lib.get(id))!, title })
}

beforeAll(async () => {
  shared = await tempDir('formrec-shared-')
  a = await computer()
  b = await computer()
})

describe('one computer publishes, the other receives', () => {
  it('copies a new recording across byte for byte and keeps each computer\'s own files', async () => {
    await make(a, 'standup-2026-11-05-aaaaaa', 'Standup')
    expect(await run(a)).toEqual({ pushed: ['standup-2026-11-05-aaaaaa'], pulled: [] })
    const got = await run(b)
    expect(got.pulled).toEqual(['standup-2026-11-05-aaaaaa'])
    expect(await titleOf(b, 'standup-2026-11-05-aaaaaa')).toBe('Standup')
    expect((await readFile(path.join(b.lib.folder('standup-2026-11-05-aaaaaa'), 'video.webm'))).equals(VIDEO)).toBe(true)
    expect((await b.store.org()).placements['standup-2026-11-05-aaaaaa']?.spaces).toEqual([b.spaceId])
    // The receiver wrote nothing for a recording it did not change; the first publisher's files are in the folder itself.
    expect((await readdir(path.join(shared, SYNC_FOLDER))).length).toBe(1)
    expect((await readdir(path.join(shared, 'standup-2026-11-05-aaaaaa'))).sort()).toContain('video.webm')
  })

  it('takes a change made on one computer without a conflict', async () => {
    await rename(a, 'standup-2026-11-05-aaaaaa', 'Standup, Monday')
    await run(a)
    const got = await run(b)
    expect(got.pulled).toEqual(['standup-2026-11-05-aaaaaa'])
    expect(got.conflicts).toBeUndefined()
    expect(await titleOf(b, 'standup-2026-11-05-aaaaaa')).toBe('Standup, Monday')
    expect(await run(b)).toEqual({ pushed: [], pulled: [] })
    expect(await run(a)).toEqual({ pushed: [], pulled: [] })
  })
})

describe('two computers change the same recording', () => {
  const ID = 'standup-2026-11-05-aaaaaa'
  let conflictOnA: string
  let conflictOnB: string

  it('keeps both versions as conflicted copies and loses neither', async () => {
    await rename(a, ID, 'Standup, A\'s title')
    await rename(b, ID, 'Standup, B\'s title')
    await run(a)
    const onB = await run(b)
    expect(onB.pushed).toEqual([ID])
    expect(onB.conflicts).toHaveLength(1)
    const onA = await run(a)
    expect(onA.conflicts).toHaveLength(1)
    conflictOnB = onB.conflicts![0]!
    conflictOnA = onA.conflicts![0]!
    // Each computer keeps its own version and has the other's beside it, with a marker in the title.
    expect(await titleOf(a, ID)).toBe('Standup, A\'s title')
    expect(await titleOf(b, ID)).toBe('Standup, B\'s title')
    expect(await titleOf(b, conflictOnB)).toBe(`Standup, A's title (conflicted copy from ${(await deviceIdentity(a.store.dataDir)).name})`)
    expect((await listConflicts(a.store)).map((c) => c.id)).toEqual([conflictOnA])
    expect((await listConflicts(b.store)).map((c) => c.of)).toEqual([ID])
    // Syncing again does not pile up more copies.
    expect((await run(b)).conflicts).toBeUndefined()
    expect((await run(a)).conflicts).toBeUndefined()
    expect(await listConflicts(a.store)).toHaveLength(1)
    // Both computers' versions are still in the folder, each in files only that computer wrote.
    const files = await readdir(path.join(shared, SYNC_FOLDER))
    expect(files).toHaveLength(2)
    const titles = new Set<string>()
    for (const dir of [path.join(shared, ID), ...(await readdir(path.join(shared, ID), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.join(shared, ID, e.name))]) {
      titles.add(JSON.parse(await readFile(path.join(dir, 'recording.json'), 'utf8')).title)
    }
    expect([...titles].sort()).toEqual(['Standup, A\'s title', 'Standup, B\'s title'])
  })

  it('does not sync the conflicted copy as a recording of its own', async () => {
    const ids = await readdir(shared)
    expect(ids.filter((n) => !n.startsWith('.'))).toEqual([ID])
  })

  it('lets the person pick one, and the other computer follows', async () => {
    // B keeps A's version; A keeps its own: both chose A's content.
    expect(await resolveConflict(b.store, conflictOnB, 'theirs')).toEqual({ kept: ID })
    expect(await titleOf(b, ID)).toBe('Standup, A\'s title')
    expect(await listConflicts(b.store)).toHaveLength(0)
    expect(await resolveConflict(a.store, conflictOnA, 'mine')).toEqual({ kept: ID })
    expect(await listConflicts(a.store)).toHaveLength(0)
    await run(b)
    await run(a)
    await run(b)
    expect(await titleOf(a, ID)).toBe('Standup, A\'s title')
    expect(await titleOf(b, ID)).toBe('Standup, A\'s title')
    expect(await listConflicts(a.store)).toHaveLength(0)
    expect(await listConflicts(b.store)).toHaveLength(0)
    // The discarded versions are in the Trash, restorable, not deleted.
    expect((await b.store.trashList()).map((t) => t.recording.id)).toContain(conflictOnB)
  })

  it('a pick that the other computer has not made yet reaches it as the newer version', async () => {
    await rename(a, ID, 'Standup, final')
    await run(a)
    await rename(b, ID, 'Standup, B again')
    const onB = await run(b)
    const [copy] = onB.conflicts!
    expect(await listConflicts(b.store)).toHaveLength(1)
    // B throws its own change away and takes A's final one.
    await resolveConflict(b.store, copy!, 'theirs')
    await run(a)
    await run(b)
    expect(await titleOf(b, ID)).toBe('Standup, final')
    expect(await titleOf(a, ID)).toBe('Standup, final')
    expect(await listConflicts(a.store)).toHaveLength(0)
  })
})

describe('the older layout and bad folders', () => {
  it('still takes a folder a teammate dropped in, and ignores a broken one', async () => {
    const dir = path.join(shared, 'from-a-teammate')
    await mkdir(dir)
    await writeFile(path.join(dir, 'recording.json'), JSON.stringify({ formrec: 1, id: 'from-a-teammate', title: 'Shared demo', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] }))
    await mkdir(path.join(shared, 'bad-one'))
    await writeFile(path.join(shared, 'bad-one', 'recording.json'), '{"id":"bad-one"}')
    const got = await syncSpace(a.store, await space(a))
    expect(got.pulled).toEqual(['from-a-teammate'])
    expect(await a.lib.exists('bad-one')).toBe(false)
    expect((await run(b)).pulled).toEqual(['from-a-teammate'])
    expect((await space(a)).syncedAt).toBeTruthy()
  })
})

/**
 * How the folder sync puts a file in place: every file is verified in a private staging folder, an earlier version
 * under the same name is replaced in one step, a file system that cannot hard-link or a share on another volume still
 * gets the file, and a staged file that is no longer the one written is never placed. The file system calls are
 * wrapped so a test can make one of them fail, change what sits at a path, or report another volume.
 */
import type * as FsPromises from 'node:fs/promises'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const hooks = vi.hoisted(() => ({
  link: undefined as undefined | ((from: string, to: string) => Promise<void>),
  lstatTmp: undefined as undefined | ((p: string) => Promise<void>),
  otherVolume: undefined as undefined | string,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>()
  const wrapped = {
    ...real,
    link: async (from: string, to: string) => (hooks.link ? hooks.link(from, to) : real.link(from, to)),
    lstat: async (p: string) => {
      if (hooks.lstatTmp && /\.[0-9a-f]{12}\.tmp$/.test(String(p))) await hooks.lstatTmp(String(p))
      return real.lstat(p)
    },
    stat: async (p: string) => {
      const info = await real.stat(p)
      if (!hooks.otherVolume || !String(p).startsWith(hooks.otherVolume)) return info
      return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { dev: info.dev + 1 })
    },
  }
  return { ...wrapped, default: wrapped }
})

const { readFile, readdir, rm, symlink, writeFile } = await import('node:fs/promises')
const path = (await import('node:path')).default
const { Library } = await import('../src/store/library.js')
const { LibraryStore } = await import('../src/features/library/store.js')
const { syncFolder } = await import('../src/features/library/sync-folder.js')
const { tempDir } = await import('./helpers.js')

const failWith = (code: string) => async (): Promise<void> => {
  throw Object.assign(new Error(code), { code })
}

async function mine(id: string, notes: string): Promise<{ run: () => ReturnType<typeof syncFolder>; dir: string; shared: string }> {
  const shared = await tempDir('formrec-place-shared-')
  const dataDir = await tempDir('formrec-place-')
  const lib = new Library(dataDir)
  const store = new LibraryStore(lib, dataDir, lib.events)
  const space = await store.createSpace({ name: 'Design team', visibility: 'open', kind: 'synced', syncPath: shared })
  const dir = await lib.prepare(id)
  await writeFile(path.join(dir, 'notes.txt'), notes)
  await lib.save({ formrec: 1, id, title: 'Mine', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] })
  await store.place([id], { spaceId: space.id, mode: 'add' })
  const run = async () => syncFolder(store, (await store.org()).spaces.find((s) => s.id === space.id)!)
  return { run, dir, shared }
}

beforeEach(() => {
  hooks.link = undefined
  hooks.lstatTmp = undefined
  hooks.otherVolume = undefined
})

/** Replace the staged notes.txt on its `nth` check with a link to `outside` (or a new file), before it would be placed. */
function swapOnCheck(nth: number, outside: string, asLink: boolean): void {
  let seen = 0
  hooks.lstatTmp = async (p) => {
    if (!path.basename(p).startsWith('.notes.txt.')) return
    seen += 1
    if (seen !== nth) return
    hooks.lstatTmp = undefined
    await rm(p, { force: true })
    if (asLink) await symlink(outside, p)
    else await writeFile(p, 'swapped')
  }
}

describe('placing a file in the shared folder', () => {
  it('replaces an earlier version in one step, so a failing link cannot lose it', async () => {
    const id = 'mine-2026-11-05-pppppp'
    const c = await mine(id, 'first')
    expect((await c.run()).pushed).toEqual([id])
    hooks.link = failWith('EIO')
    await writeFile(path.join(c.dir, 'notes.txt'), 'second')
    expect((await c.run()).pushed).toEqual([id])
    expect(await readFile(path.join(c.shared, id, 'notes.txt'), 'utf8')).toBe('second')
  })

  it('still places a new file on a file system that cannot hard-link', async () => {
    const id = 'mine-2026-11-05-qqqqqq'
    const c = await mine(id, 'only')
    hooks.link = failWith('EPERM')
    expect((await c.run()).pushed).toEqual([id])
    expect(await readFile(path.join(c.shared, id, 'notes.txt'), 'utf8')).toBe('only')
    expect((await readdir(path.join(c.shared, id))).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  it.each([
    [1, true, false], [2, true, false], [2, false, false], [1, true, true], [2, true, true], [2, false, true],
  ])('never places a staged file swapped on check %i (as a link: %s, other volume: %s)', async (nth, asLink, otherVolume) => {
    const id = `mine-2026-11-05-s${nth}${asLink ? 'l' : 'f'}${otherVolume ? 'v' : 's'}aaa`
    const c = await mine(id, 'mine')
    const elsewhere = await tempDir('formrec-place-elsewhere-')
    const outside = path.join(elsewhere, 'keep.txt')
    await writeFile(outside, 'keep me')
    if (otherVolume) hooks.otherVolume = c.shared
    swapOnCheck(nth, outside, asLink)
    expect((await c.run()).pushed).toEqual([])
    expect(hooks.lstatTmp).toBeUndefined()
    const there = await readdir(path.join(c.shared, id)).catch(() => [] as string[])
    expect(there).not.toContain('notes.txt')
    expect(await readFile(outside, 'utf8')).toBe('keep me')
  })

  it('stages in a private folder, not in the share', async () => {
    const id = 'mine-2026-11-05-tttttt'
    const c = await mine(id, 'mine')
    const seen: string[] = []
    hooks.lstatTmp = async (p) => { seen.push(p) }
    expect((await c.run()).pushed).toEqual([id])
    expect(seen.length).toBeGreaterThan(0)
    for (const p of seen) expect(p.startsWith(c.shared)).toBe(false)
  })

  it('publishes and replaces a file in a share on another volume, checking what landed', async () => {
    const id = 'mine-2026-11-05-uuuuuu'
    const c = await mine(id, 'first')
    hooks.otherVolume = c.shared
    expect((await c.run()).pushed).toEqual([id])
    expect(await readFile(path.join(c.shared, id, 'notes.txt'), 'utf8')).toBe('first')
    await writeFile(path.join(c.dir, 'notes.txt'), 'second')
    expect((await c.run()).pushed).toEqual([id])
    expect(await readFile(path.join(c.shared, id, 'notes.txt'), 'utf8')).toBe('second')
    expect((await readdir(path.join(c.shared, id))).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })
})

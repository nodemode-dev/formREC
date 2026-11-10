/**
 * The library's organisation store: folders and subfolders, spaces and their admin rules, move versus add, tags,
 * archive, the Trash (the folder moves to <data>/trash and back), purge and the age sweep, duplicate, rename,
 * playlists, history, search over every field including other features' sidecars, and the MCP handlers.
 */
import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { LibraryStore } from '../src/features/library/store.js'
import { EngageStore, OWNER_ID } from '../src/features/engage/store.js'
import { handleEngage } from '../src/features/engage/handlers.js'
import { EditService } from '../src/features/edit/service.js'
import { search, words } from '../src/features/library/search.js'
import { handlers } from '../src/features/library/mcp.js'
import { normaliseTag, orgId } from '../src/features/library/model.js'
import { tempDir } from './helpers.js'

async function fixture(now = () => new Date('2026-11-10T10:00:00Z')) {
  const library = new Library(await tempDir())
  const store = new LibraryStore(library, library.dataDir, library.events, now)
  const save = (id: string, title: string, extra: Record<string, unknown> = {}) => library.save({
    formrec: 1, id, title, summary: '', source: 'person', createdAt: '2026-11-01T00:00:00Z', durationMs: 1000, chapters: [], ...extra,
  })
  await save('alpha', 'Quarterly planning')
  await save('beta', 'Onboarding tour', { chapters: [{ stepId: 's', title: 'Billing page', say: 'Here we open the invoices', startMs: 0, endMs: 500, code: [] }] })
  await save('gamma', 'Bug report')
  return { library, store, save }
}

describe('library store', () => {
  it('makes ids from names and keeps tags tidy', () => {
    expect(orgId('Sales calls!', () => false)).toBe('sales-calls')
    expect(orgId('all', () => false)).toBe('all-2')
    expect(orgId('x', (id) => id === 'x')).toBe('x-2')
    expect(normaliseTag('#Onboarding ')).toBe('onboarding')
    expect(normaliseTag('two words')).toBe('two-words')
    expect(normaliseTag('<b>')).toBeUndefined()
    expect(words('#Billing, invoices')).toEqual(['billing', 'invoices'])
  })

  it('nests folders, refuses cycles and moves between places, and deleting a folder keeps its recordings', async () => {
    const { store } = await fixture()
    const top = await store.createFolder('Projects')
    const sub = await store.createFolder('Q4', top.id)
    expect(sub.parentId).toBe(top.id)
    await expect(store.moveFolder(top.id, sub.id)).rejects.toThrow(/inside itself/)
    const space = await store.createSpace({ name: 'Design', visibility: 'open', kind: 'local' })
    const inSpace = await store.createFolder('Crits', undefined, space.id)
    await expect(store.moveFolder(inSpace.id, top.id)).rejects.toThrow(/stays in its library or space/)
    await store.place(['alpha'], { folderId: sub.id, mode: 'move' })
    expect((await store.org()).placements['alpha']?.folderId).toBe(sub.id)
    expect(await store.deleteFolder(top.id)).toEqual([top.id, sub.id])
    const org = await store.org()
    expect(org.placements['alpha']?.folderId).toBeUndefined()
    expect(org.folders.map((f) => f.id)).toEqual([inSpace.id])
  })

  it('moves to one space or adds to several, and keeps space admin rules', async () => {
    const { store } = await fixture()
    const a = await store.createSpace({ name: 'Sales', visibility: 'open', kind: 'local', owner: 'ana' })
    const b = await store.createSpace({ name: 'Support', visibility: 'open', kind: 'local', owner: 'ana' })
    await store.place(['alpha'], { spaceId: a.id, mode: 'add' })
    await store.place(['alpha'], { spaceId: b.id, mode: 'add' })
    await store.place(['alpha'], { spaceId: 'all', mode: 'add' })
    expect((await store.org()).placements['alpha']?.spaces).toEqual([a.id, b.id, 'all'])
    await store.place(['alpha'], { spaceId: b.id, mode: 'move' })
    expect((await store.org()).placements['alpha']?.spaces).toEqual([b.id])
    await expect(store.updateSpace(a.id, 'bob', { archived: true })).rejects.toThrow(/not an admin/)
    await store.updateSpace(a.id, 'ana', { visibility: 'closed', members: ['bob'] })
    await expect(store.updateSpace(a.id, 'ana', { visibility: 'open' })).rejects.toThrow(/stays closed/)
    await store.updateSpace(a.id, 'ana', { archived: true })
    await expect(store.place(['beta'], { spaceId: a.id, mode: 'add' })).rejects.toThrow(/archived/)
    await expect(store.updateSpace('all', 'ana', { name: 'x' })).rejects.toThrow(/all-company/)
    await expect(store.deleteSpace('all', 'ana')).rejects.toThrow(/all-company/)
    await store.deleteSpace(b.id, 'ana')
    expect((await store.org()).placements['alpha']?.spaces).toEqual([])
  })

  it('tags, archives and unarchives', async () => {
    const { store } = await fixture()
    expect(await store.tag(['alpha', 'beta'], ['#Q4', 'sales'])).toEqual({ alpha: ['q4', 'sales'], beta: ['q4', 'sales'] })
    expect((await store.tag(['alpha'], [], ['sales']))['alpha']).toEqual(['q4'])
    await expect(store.tag(['alpha'], ['<x>'])).rejects.toThrow(/a tag is a word/)
    await expect(store.tag(['nope'], ['x'])).rejects.toThrow(/no recording/)
    expect(await store.pinTag('Q4', true)).toEqual(['q4'])
    await store.archive(['gamma'], true)
    expect((await store.org()).placements['gamma']?.archivedAt).toBe('2026-11-10T10:00:00.000Z')
    await store.archive(['gamma'], false)
    expect((await store.org()).placements['gamma']?.archivedAt).toBeUndefined()
  })

  it('moves a recording folder to the Trash and back, with its sidecars and its place', async () => {
    const { library, store } = await fixture()
    await writeFile(path.join(library.folder('beta'), 'transcripts.json'), '{"words":"hello"}')
    const folder = await store.createFolder('Keep')
    await store.place(['beta'], { folderId: folder.id, mode: 'move' })
    const removed: string[] = []
    library.events.on('removed', (id) => removed.push(id))
    await store.trash(['beta'])
    expect(existsSync(library.folder('beta'))).toBe(false)
    expect(existsSync(path.join(library.dataDir, 'trash', 'beta', 'transcripts.json'))).toBe(true)
    expect((await library.list()).map((r) => r.id)).not.toContain('beta')
    expect((await store.trashList()).map((t) => t.recording.id)).toEqual(['beta'])
    expect(removed).toEqual([])
    await store.restore(['beta'])
    expect(await library.exists('beta')).toBe(true)
    expect((await store.org()).placements['beta']?.folderId).toBe(folder.id)
    await expect(store.restore(['beta'])).rejects.toThrow(/not in the Trash/)
    expect((await stat(path.join(library.dataDir, 'trash'))).mode & 0o777).toBe(0o700)
  })

  it('purges for good, announces it, and sweeps what is older than the setting', async () => {
    let now = new Date('2026-11-01T00:00:00Z')
    const { library, store } = await fixture(() => now)
    const removed: string[] = []
    library.events.on('removed', (id) => removed.push(id))
    const list = await store.createPlaylist('Mix', '', ['alpha', 'gamma'])
    await store.trash(['alpha'])
    now = new Date('2026-11-20T00:00:00Z')
    await store.trash(['gamma'])
    await store.setSettings({ trashDays: 14, watchFolders: [] })
    expect(await store.sweepTrash()).toEqual(['alpha'])
    expect(removed).toEqual(['alpha'])
    expect((await store.playlists()).find((p) => p.id === list.id)?.items).toEqual(['gamma'])
    await store.setSettings({ trashDays: 0, watchFolders: [] })
    now = new Date('2030-01-01T00:00:00Z')
    expect(await store.sweepTrash()).toEqual([])
    expect(await store.purge()).toEqual(['gamma'])
    expect(await store.trashList()).toEqual([])
  })

  it('gives a duplicate made by the edit feature the original\'s place, and renames through the one rename', async () => {
    const { library, store } = await fixture()
    await writeFile(path.join(library.folder('alpha'), 'video.webm'), 'webm')
    await writeFile(path.join(library.folder('alpha'), 'library-import.mp4'), 'mp4')
    await writeFile(path.join(library.folder('alpha'), 'engage.json'), '{}')
    await store.tag(['alpha'], ['keep'])
    await store.archive(['alpha'], true)
    // The one Duplicate is edit's (POST /api/edit/:id/duplicate); it copies an imported video's file too.
    const copy = await new EditService(library).duplicate('alpha')
    expect(copy.title).toBe('Copy of Quarterly planning')
    expect(copy.id).not.toBe('alpha')
    expect(await readFile(path.join(library.folder(copy.id), 'video.webm'), 'utf8')).toBe('webm')
    expect(await readFile(path.join(library.folder(copy.id), 'library-import.mp4'), 'utf8')).toBe('mp4')
    expect(existsSync(path.join(library.folder(copy.id), 'engage.json'))).toBe(false)
    const placed = await store.copyPlacement('alpha', copy.id)
    expect(placed?.tags).toEqual(['keep'])
    expect(placed?.archivedAt).toBeUndefined()
    expect((await store.org()).placements[copy.id]?.tags).toEqual(['keep'])
    await expect(store.copyPlacement('alpha', 'nope')).rejects.toThrow(/nope/)
    const renamed = await store.rename('alpha', '  Planning, Q4  ')
    expect(renamed.title).toBe('Planning, Q4')
    expect((await library.get('alpha'))?.title).toBe('Planning, Q4')
    await expect(store.rename('alpha', ' ')).rejects.toThrow(/empty/)
    await expect(store.rename('alpha', 'x'.repeat(201))).rejects.toMatchObject({ status: 400 })
    await expect(store.rename('nope', 'x')).rejects.toMatchObject({ status: 404 })
  })

  it('keeps playlists in order and history newest first with view counts', async () => {
    const { store } = await fixture()
    const p = await store.createPlaylist('Onboarding', 'Start here', ['beta', 'alpha'])
    await store.updatePlaylist(p.id, { add: ['gamma', 'beta'] })
    expect((await store.playlists())[0]?.items).toEqual(['beta', 'alpha', 'gamma'])
    await store.updatePlaylist(p.id, { items: ['gamma', 'alpha'] })
    expect((await store.playlists())[0]?.items).toEqual(['gamma', 'alpha'])
    await expect(store.updatePlaylist(p.id, { add: ['missing'] })).rejects.toThrow(/no recording/)
    // One play history: plays logged once by the player (engage's play route) are the library's History and counts.
    // Plays happen in the minute before the store's clock (fixture), so clearing the history at that clock clears them
    // whatever the real time is.
    let t = new Date('2026-11-10T10:00:00Z').getTime() - 60_000
    const engage = new EngageStore(store.library, store.dataDir, () => new Date(t += 1000))
    const me = { id: OWNER_ID, name: 'Me', owner: true }
    const play = (id: string, viewId: string) => handleEngage(engage, me, id, { method: 'POST', path: ['plays'], body: { type: 'start', positionMs: 0, viewId } })
    expect((await play('alpha', 'local-1')).status).toBe(201)
    await play('beta', 'local-2')
    await play('alpha', 'local-3')
    expect((await store.viewed('alpha')).views).toEqual({ alpha: 2, beta: 1 })
    const h = await store.history()
    expect(h.entries.map((e) => e.id)).toEqual(['alpha', 'beta'])
    expect(h.views).toEqual({ alpha: 2, beta: 1 })
    expect((await engage.history()).items.map((i) => i.recordingId)).toEqual(['alpha', 'beta'])
    const plays = JSON.parse(await readFile(path.join(store.dataDir, 'engage', 'plays.json'), 'utf8')) as { items: unknown[] }
    expect(plays.items).toHaveLength(3)
    await store.clearHistory()
    expect((await store.history()).entries).toEqual([])
    expect((await store.history()).views).toEqual({ alpha: 2, beta: 1 })
    await store.deletePlaylist(p.id)
    expect(await store.playlists()).toEqual([])
  })

  it('searches titles, tags, folders, spaces, chapters, transcripts and comments, and the Trash when asked', async () => {
    const { library, store } = await fixture()
    await store.tag(['gamma'], ['urgent'])
    const space = await store.createSpace({ name: 'Finance team', visibility: 'open', kind: 'local' })
    await store.place(['alpha'], { spaceId: space.id, mode: 'add' })
    await writeFile(path.join(library.folder('alpha'), 'transcripts.json'), JSON.stringify({ segments: [{ text: 'we discussed the zebra migration' }] }))
    await writeFile(path.join(library.folder('gamma'), 'engage.json'), JSON.stringify({ comments: [{ body: 'Reproduced on Safari' }] }))
    const ids = async (q: string, trash = false) => (await search(store, q, { trash })).map((h) => h.id)
    expect(await ids('onboarding')).toEqual(['beta'])
    expect(await ids('invoices')).toEqual(['beta'])
    expect(await ids('#urgent')).toEqual(['gamma'])
    expect(await ids('finance')).toEqual(['alpha'])
    expect(await ids('zebra')).toEqual(['alpha'])
    expect(await ids('safari')).toEqual(['gamma'])
    expect(await ids('zebra safari')).toEqual([])
    expect(await ids('')).toEqual([])
    const hit = (await search(store, 'zebra'))[0]
    expect(hit?.where).toEqual(['transcript'])
    expect(hit?.snippet).toContain('zebra migration')
    await store.trash(['beta'])
    expect(await ids('onboarding')).toEqual([])
    expect((await search(store, 'onboarding', { trash: true }))[0]).toMatchObject({ id: 'beta', inTrash: true })
  })

  it('answers the MCP handlers', async () => {
    const { store } = await fixture()
    const moved = await handlers.move(store, { ids: ['alpha'], newFolder: 'Plans' })
    expect(moved['alpha']?.folderId).toBe('plans')
    const listing = await handlers.folders(store)
    expect(listing.folders[0]).toMatchObject({ id: 'plans', recordings: 1 })
    expect(listing.spaces[0]).toMatchObject({ id: 'all', fixed: true })
    expect((await handlers.search(store, { query: 'bug' }))[0]).toMatchObject({ id: 'gamma', title: 'Bug report' })
  })
})

/**
 * The library view's pure logic (web/src/library-model.ts): which cards a scope, the filters, a search and the sort
 * leave visible and in what order; folder trees; shift-click ranges; and reading whatever the transcripts feature's
 * search answers.
 */
import { describe, expect, it } from 'vitest'
import type { Recording } from '../web/src/api.js'
import { allTags, folderTree, rangeBetween, sortEntries, transcriptHits, visibleIds, type Entry, type Org } from '../web/src/library-model.js'

const rec = (id: string, extra: Partial<Recording> = {}): Recording => ({ id, title: id, summary: '', source: 'person', createdAt: '2026-11-01T00:00:00Z', durationMs: 1000, chapters: [], ...extra })
const entries: Entry[] = [
  { rec: rec('a', { title: 'Banana', createdAt: '2026-11-03T00:00:00Z', durationMs: 5000 }), trashed: false },
  { rec: rec('b', { title: 'apple', createdAt: '2026-11-01T00:00:00Z', durationMs: 9000, source: 'agent', mode: 'walkthrough' }), trashed: false },
  { rec: rec('c', { title: 'Cherry', createdAt: '2026-11-02T00:00:00Z', mode: 'screen' }), trashed: false },
  { rec: rec('d', { title: 'Date' }), trashed: true },
]
const org: Org = {
  folders: [{ id: 'top', name: 'Top', createdAt: '' }, { id: 'sub', name: 'Sub', parentId: 'top', createdAt: '' }, { id: 'sp-f', name: 'In space', spaceId: 'team', createdAt: '' }],
  spaces: [{ id: 'team', name: 'Team', visibility: 'open', kind: 'local', members: ['me'], admins: ['me'], archived: false, createdAt: '' }],
  placements: { a: { folderId: 'sub', spaces: [], tags: ['x'] }, b: { spaces: ['team'], tags: ['x', 'y'], archivedAt: '2026-11-04' }, c: { folderId: 'sp-f', spaces: [], tags: [], importedFrom: 'c.mp4' } },
  pinnedTags: ['y'],
}
const ov = { org, playlists: [{ id: 'p', name: 'P', description: '', items: ['c', 'a'], createdAt: '' }], history: { entries: [{ id: 'c', at: '2' }, { id: 'a', at: '1' }], views: { a: 3, c: 1 } } }
const none = { source: '' as const, kind: '' as const, imported: false }

describe('library view logic', () => {
  it('shows each tab, folder (with subfolders), space, playlist and tag', () => {
    expect(visibleIds(entries, { tab: 'videos' }, none, 'newest', ov, null)).toEqual(['a', 'c'])
    expect(visibleIds(entries, { tab: 'archive' }, none, 'newest', ov, null)).toEqual(['b'])
    expect(visibleIds(entries, { tab: 'trash' }, none, 'newest', ov, null)).toEqual(['d'])
    expect(visibleIds(entries, { tab: 'history' }, none, 'title', ov, null)).toEqual(['c', 'a'])
    expect(visibleIds(entries, { tab: 'videos', folderId: 'top' }, none, 'newest', ov, null)).toEqual(['a'])
    expect(visibleIds(entries, { tab: 'videos', spaceId: 'team' }, none, 'newest', ov, null)).toEqual(['c'])
    expect(visibleIds(entries, { tab: 'videos', playlistId: 'p' }, none, 'newest', ov, null)).toEqual(['c', 'a'])
    expect(visibleIds(entries, { tab: 'videos', tag: 'x' }, none, 'newest', ov, null)).toEqual(['a'])
  })

  it('filters, sorts and ranks search hits', () => {
    expect(visibleIds(entries, { tab: 'videos' }, { ...none, imported: true }, 'newest', ov, null)).toEqual(['c'])
    expect(visibleIds(entries, { tab: 'videos' }, { ...none, kind: 'screen' }, 'newest', ov, null)).toEqual(['c'])
    expect(visibleIds(entries, { tab: 'archive' }, { ...none, source: 'person' }, 'newest', ov, null)).toEqual([])
    const all = entries.filter((e) => !e.trashed)
    expect(sortEntries(all, 'title', ov.history).map((e) => e.rec.id)).toEqual(['b', 'a', 'c'])
    expect(sortEntries(all, 'length', ov.history).map((e) => e.rec.id)).toEqual(['b', 'a', 'c'])
    expect(sortEntries(all, 'views', ov.history).map((e) => e.rec.id)).toEqual(['a', 'c', 'b'])
    expect(sortEntries(all, 'oldest', ov.history).map((e) => e.rec.id)).toEqual(['b', 'c', 'a'])
    expect(visibleIds(entries, { tab: 'videos' }, none, 'newest', ov, new Map([['c', 5], ['a', 1], ['b', 9]]))).toEqual(['c', 'a'])
  })

  it('builds folder trees, tag lists and ranges', () => {
    expect(folderTree(org).map((f) => [f.folder.id, f.depth])).toEqual([['top', 0], ['sub', 1]])
    expect(folderTree(org, 'team').map((f) => f.folder.id)).toEqual(['sp-f'])
    expect(allTags(org)).toEqual(['y', 'x'])
    expect(rangeBetween(['a', 'b', 'c', 'd'], 'c', 'a')).toEqual(['a', 'b', 'c'])
    expect(rangeBetween(['a'], 'z', 'a')).toEqual(['a'])
  })

  it('reads the transcripts search in any reasonable shape and ignores the rest', () => {
    expect([...transcriptHits(['a', 'b']).keys()]).toEqual(['a', 'b'])
    expect([...transcriptHits({ hits: [{ recordingId: 'a' }, { id: 'b' }, { id: '../x' }, 4] }).keys()]).toEqual(['a', 'b'])
    expect([...transcriptHits({ results: [{ recordingId: 'c' }] }).keys()]).toEqual(['c'])
    expect(transcriptHits('nonsense').size).toBe(0)
    expect(transcriptHits({ hits: 'no' }).size).toBe(0)
  })
})

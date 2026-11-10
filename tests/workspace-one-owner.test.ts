/**
 * One activity log, one contact list and owner identity (LOOM_PARITY items 29 and 31): engage writes its events with
 * the workspace's logActivity and reads them back; engage's mentions find the people Settings, People adds; the owner
 * name engage shows is the workspace account's. Every value is written by the owning feature's own code.
 */
import { describe, expect, it } from 'vitest'
import { Library } from '../src/store/library.js'
import { EngageStore, viewerIdFor, type Viewer } from '../src/features/engage/store.js'
import { handleEngage, ownerViewer } from '../src/features/engage/handlers.js'
import { readActivity } from '../src/features/workspace/activity.js'
import { addPeople, readAccount, setAccount, updatePerson } from '../src/features/workspace/people.js'
import { LibraryStore } from '../src/features/library/store.js'
import { tempDir } from './helpers.js'

async function setup() {
  const dataDir = await tempDir('formrec-oneowner-')
  const library = new Library(dataDir)
  await library.save({ formrec: 1, id: 'one-rec', title: 'One', summary: 'A short one.', source: 'person', createdAt: '2026-11-09T10:00:00Z', video: 'video.webm', durationMs: 30_000, chapters: [] })
  return { dataDir, library, store: new EngageStore(library, dataDir) }
}

describe('one owner per record', () => {
  it('engage, the library and the workspace write one activity log', async () => {
    const { dataDir, library, store } = await setup()
    const ann: Viewer = { id: viewerIdFor({ email: 'ann@example.com' }), name: 'Ann', email: 'ann@example.com', owner: false }
    expect((await handleEngage(store, ann, 'one-rec', { method: 'POST', path: ['comments'], body: { text: 'Hello' } })).status).toBe(201)
    await new LibraryStore(library, dataDir).rename('one-rec', 'One, renamed')
    const { entries } = await readActivity(dataDir)
    expect(entries.map((e) => [e.action, e.actor, e.target])).toEqual([['renamed', 'owner', 'one-rec'], ['comment', 'ann@example.com', 'one-rec']])
    const mine = await store.activity()
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ kind: 'comment', actorId: ann.id, actorName: 'ann@example.com', recordingId: 'one-rec', detail: 'Hello' })
  })

  it('mentions find the workspace\'s people, and the owner is the workspace account', async () => {
    const { dataDir, store } = await setup()
    await addPeople(dataDir, [{ name: 'Grace Hopper', email: 'grace@example.com' }])
    const owner = await ownerViewer(store)
    const made = await handleEngage(store, owner, 'one-rec', { method: 'POST', path: ['comments'], body: { text: 'Look, @Grace Hopper' } }) as { status: number; body: any }
    expect(made.status).toBe(201)
    expect(made.body.mentions).toEqual([viewerIdFor({ email: 'grace@example.com' })])
    expect((await store.notifications()).items.some((n) => n.kind === 'mention' && n.to === viewerIdFor({ email: 'grace@example.com' }))).toBe(true)
    // Deactivated people are no longer offered.
    const { readPeople } = await import('../src/features/workspace/people.js')
    const grace = (await readPeople(dataDir)).people[0]!
    await updatePerson(dataDir, grace.id, { active: false })
    expect((await store.people()).some((p) => p.email === 'grace@example.com')).toBe(false)
    // The owner's name: the workspace account wins; engage's setting writes it.
    await setAccount(dataDir, { name: 'Mack', email: 'mack@example.com' })
    expect((await ownerViewer(store)).name).toBe('Mack')
    expect((await store.people())[0]).toMatchObject({ kind: 'owner', name: 'Mack', email: 'mack@example.com' })
    await store.setSettings({ ownerName: 'Mackin' })
    expect((await readAccount(dataDir)).name).toBe('Mackin')
    expect((await store.settings()).ownerName).toBe('Mackin')
  })
})

/**
 * The folder tools change nothing when they fail: a create that names a recording that does not exist leaves no new
 * folder behind, and an update that renames and moves does not rename when the move is refused.
 */
import { describe, expect, it } from 'vitest'
import { Library } from '../src/store/library.js'
import { folderCreate, folderStore, folderUpdate } from '../src/features/objects/handlers.js'
import { tempDir } from './helpers.js'

describe('folder tools are all or nothing', () => {
  it('a create with an unknown recording id leaves no folder', async () => {
    const dataDir = await tempDir('formrec-folders-audit-')
    const deps = { library: new Library(dataDir), dataDir } as never
    await expect(folderCreate(deps, { name: 'Ghosts', ids: ['no-such-recording-1'] })).rejects.toThrow()
    expect((await folderStore(deps).org()).folders).toEqual([])
  })

  it('an update that renames and moves keeps the old name when the move is refused', async () => {
    const dataDir = await tempDir('formrec-folders-audit-')
    const deps = { library: new Library(dataDir), dataDir } as never
    const parent = (await folderCreate(deps, { name: 'Parent' })).folder
    const child = (await folderCreate(deps, { name: 'Child', parent: parent.id })).folder
    await expect(folderUpdate(deps, { id: parent.id, name: 'Renamed', parent: child.id })).rejects.toThrow(/inside itself/)
    expect((await folderStore(deps).org()).folders.find((f) => f.id === parent.id)!.name).toBe('Parent')
  })
})

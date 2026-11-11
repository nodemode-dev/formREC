/**
 * Leaving and closing (R4-26, R4-27, R4-29): deactivate, then delete a person choosing to transfer their recordings to
 * another person (an owner field on the recording and its share; the link keeps working) or delete them (to the Trash);
 * deleting a workspace clears people, invitations, spaces, policies and branding after the typed name and keeps the
 * recordings unless asked. Crosses workspace and share (the link), library (spaces, Trash). Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { getShare } from '../src/features/share/store.js'
import { readPeople } from '../src/features/workspace/people.js'
import { policy } from '../src/features/workspace/policy.js'
import { world, type World } from './viewer-auth-helpers.js'

const R1 = 'lv-2026-11-10-aaaaaa'
const R2 = 'lv-2026-11-10-bbbbbb'
const R3 = 'lv-2026-11-10-cccccc'
let w: World
let link1: string
let idOf: (email: string) => Promise<string>

beforeAll(async () => {
  w = await world()
  await w.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  for (const [name, email, role] of [['Ann', 'ann@acme.test', 'creator'], ['Bo', 'bo@acme.test', 'creator'], ['Cy', 'cy@acme.test', 'viewer']]) await w.owner('/api/workspace/people', 'POST', { name, email, role })
  idOf = async (email) => ((await w.owner('/api/workspace/people')).body.people as { id: string; email: string }[]).find((p) => p.email === email)!.id
  for (const [id, title] of [[R1, 'Ann one'], [R2, 'Ann two'], [R3, 'Cy one']] as const) await w.recording(id, title)
  link1 = await w.share(R1, { privacy: 'link' })
  await w.share(R2, { privacy: 'link' })
  for (const [id, who] of [[R1, 'ann@acme.test'], [R2, 'ann@acme.test'], [R3, 'cy@acme.test']] as const) {
    expect((await w.owner(`/api/workspace/admin/recordings/${id}`, 'PATCH', { owner: who })).status).toBe(200)
  }
}, 120_000)
afterAll(async () => { await w?.close() })

describe('deleting a person', () => {
  it('needs the person deactivated first and their email typed, and a real person to hand recordings to', async () => {
    const ann = await idOf('ann@acme.test')
    expect((await w.owner(`/api/workspace/people/${ann}?confirm=ann@acme.test&to=bo@acme.test`, 'DELETE')).status).toBe(409)
    await w.owner(`/api/workspace/people/${ann}`, 'PATCH', { active: false })
    expect((await w.owner(`/api/workspace/people/${ann}?confirm=wrong@acme.test&to=bo@acme.test`, 'DELETE')).status).toBe(400)
    expect((await w.owner(`/api/workspace/people/${ann}?confirm=ann@acme.test&to=nobody@acme.test`, 'DELETE')).status).toBe(400)
    expect((await w.owner(`/api/workspace/people/${ann}?confirm=ann@acme.test&to=ann@acme.test`, 'DELETE')).status).toBe(400)
    expect((await readPeople(w.dataDir)).people.some((p) => p.email === 'ann@acme.test')).toBe(true)
    expect((await readPeople(w.dataDir)).people.find((p) => p.email === 'ann@acme.test')?.deactivatedAt).toBeTruthy()
  })

  it('transfers their recordings and shares to another person, and the share link keeps working', async () => {
    const before = await w.viewer(`/v/${link1}`)
    expect(before.text).toContain('data-sv-title>Ann one')
    const gone = await w.owner(`/api/workspace/people/${await idOf('ann@acme.test')}?confirm=ann@acme.test&to=bo@acme.test`, 'DELETE')
    expect(gone.status, gone.text).toBe(200)
    expect(gone.body).toMatchObject({ ok: true, email: 'ann@acme.test', to: 'bo@acme.test', trashed: [] })
    expect(gone.body.transferred.sort()).toEqual([R1, R2])
    expect((await readPeople(w.dataDir)).people.some((p) => p.email === 'ann@acme.test')).toBe(false)
    const rec = JSON.parse(await readFile(path.join(w.app.features.library.folder(R1), 'recording.json'), 'utf8'))
    expect(rec.owner).toBe('bo@acme.test')
    const share = await getShare(w.app.features.library, R1)
    expect(share).toMatchObject({ shareId: link1, owner: 'bo@acme.test', privacy: 'link' })
    const after = await w.viewer(`/v/${link1}`)
    expect(after.status).toBe(200)
    expect(after.text).toContain('data-sv-title>Ann one')
    expect((await w.viewer(`/s-api/${link1}/media/video`)).status).toBe(200)
    const rows = (await w.owner('/api/workspace/admin/recordings?owner=bo@acme.test')).body.recordings.map((r: { id: string }) => r.id).sort()
    expect(rows).toEqual([R1, R2])
    const log = (await w.owner('/api/workspace/activity?action=person-deleted')).body.entries[0]
    expect(log).toMatchObject({ actor: 'owner', target: 'ann@acme.test', detail: '2 recordings handed to bo@acme.test' })
  })

  it('can hand them to the owner of the computer, which clears the owner field', async () => {
    const bo = await idOf('bo@acme.test')
    await w.owner(`/api/workspace/people/${bo}`, 'PATCH', { active: false })
    const gone = await w.owner(`/api/workspace/people/${bo}?confirm=bo@acme.test`, 'DELETE')
    expect(gone.body).toMatchObject({ to: 'owner' })
    const rec = JSON.parse(await readFile(path.join(w.app.features.library.folder(R2), 'recording.json'), 'utf8'))
    expect(rec.owner).toBeUndefined()
    expect((await getShare(w.app.features.library, R2))?.owner).toBeUndefined()
    expect((await w.viewer(`/v/${(await getShare(w.app.features.library, R2))!.shareId}`)).text).toContain('data-sv-title>Ann two')
  })

  it('can instead delete them: the recordings go to the Trash, restorable', async () => {
    const cy = await idOf('cy@acme.test')
    await w.owner(`/api/workspace/people/${cy}`, 'PATCH', { active: false })
    const gone = await w.owner(`/api/workspace/people/${cy}?confirm=cy@acme.test&content=delete`, 'DELETE')
    expect(gone.status, gone.text).toBe(200)
    expect(gone.body).toMatchObject({ trashed: [R3], transferred: [] })
    expect((await w.owner('/api/workspace/trash')).body.items.map((i: { id: string }) => i.id)).toContain(R3)
    expect((await w.owner('/api/workspace/admin/recordings')).body.recordings.some((r: { id: string }) => r.id === R3)).toBe(false)
    expect((await w.owner(`/api/workspace/trash/${R3}/restore`, 'POST')).status).toBe(200)
  })
})

describe('deleting a workspace', () => {
  it('asks for the workspace\'s name, clears people, invitations, spaces and policies, and keeps the recordings', async () => {
    await w.owner('/api/workspace/people', 'POST', { name: 'Dee', email: 'dee@acme.test', role: 'admin' })
    await w.owner('/api/workspace/invitations', 'POST', { email: 'eli@acme.test', role: 'viewer' })
    await w.owner('/api/library/spaces', 'POST', { name: 'Design', visibility: 'closed', kind: 'local' })
    await w.owner('/api/workspace/policy', 'PATCH', { downloads: false, allowedDomains: ['acme.test'], domainJoin: 'approval' })
    await w.owner('/api/workspace/branding', 'PATCH', { name: 'Acme' })
    const name = (await w.owner('/api/workspace/people')).body.workspace as string
    expect(name).toBe('Personal')
    expect((await w.owner('/api/workspace/delete', 'POST', { confirm: 'personal please' })).status).toBe(400)
    expect((await readPeople(w.dataDir)).people).toHaveLength(1)

    const done = await w.owner('/api/workspace/delete', 'POST', { confirm: name })
    expect(done.status, done.text).toBe(200)
    expect(done.body).toMatchObject({ people: 1, spaces: 1, trashedRecordings: 0 })
    const people = await readPeople(w.dataDir)
    expect(people.people).toEqual([])
    expect(people.invitations).toEqual([])
    expect(((await w.owner('/api/workspace/spaces')).body.spaces as { name: string }[]).filter((s) => s.name === 'Design')).toEqual([])
    const rules = await policy(w.dataDir)
    expect(rules.downloads).toBe(true)
    expect(rules.allowedDomains).toEqual([])
    expect(rules.domainJoin).toBe('off')
    expect((await w.owner('/api/workspace/branding')).body.name).toBe('')
    expect((await w.owner('/api/workspace/admin/recordings')).body.recordings.map((r: { id: string }) => r.id).sort()).toEqual([R1, R2, R3])
    expect((await w.viewer(`/v/${link1}`)).text).toContain('data-sv-title>Ann one')
    expect((await w.owner('/api/workspace/activity?action=workspace-deleted')).body.entries[0]).toMatchObject({ actor: 'owner', target: 'Personal' })
  })

  it('moves the recordings to the Trash only when asked', async () => {
    const done = await w.owner('/api/workspace/delete', 'POST', { confirm: 'Personal', recordings: true })
    expect(done.body.trashedRecordings).toBe(3)
    expect((await w.owner('/api/workspace/admin/recordings')).body.recordings).toEqual([])
    expect((await w.owner('/api/workspace/trash')).body.items).toHaveLength(3)
  })
})

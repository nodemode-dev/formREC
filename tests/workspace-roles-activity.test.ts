/**
 * Who did what (R4-43): the activity log records the actor of every action (the owner on this computer, a signed-in
 * person on a share server), filters to one person, and exports CSV for a date range (a plain day includes that whole
 * day). Also the global admin view (R4-39): every recording with its owner and access level, changed by the owner
 * through the workspace API and by a signed-in admin on a share server, each under its actor. The relay key's actor is
 * checked in workspace-roles-relay. Real app and public share server. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSession } from '../src/features/share/auth-store.js'
import { logActivity } from '../src/features/workspace/activity.js'
import { world, type World } from './viewer-auth-helpers.js'

const A = 'act-2026-11-10-aaaaaa'
const B = 'act-2026-11-10-bbbbbb'
let w: World
let shareA: string
const as = async (email: string, name = email.split('@')[0]!): Promise<string> => `frs_sess=${await createSession(w.dataDir, { email, name, via: 'email' }, new Date(w.clock.now))}`

beforeAll(async () => {
  w = await world()
  await w.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  for (const [name, email, role] of [['Ann', 'ann@acme.test', 'creator'], ['Adam', 'adam@acme.test', 'admin']]) await w.owner('/api/workspace/people', 'POST', { name, email, role })
  await w.recording(A, 'Quarterly plan')
  await w.recording(B, 'Bug repro')
  shareA = await w.share(A, { privacy: 'workspace' })
}, 120_000)
afterAll(async () => { await w?.close() })

describe('the actor of every action', () => {
  it('is the owner for what is done on this computer, and the signed-in person for what they do on a share server', async () => {
    await w.owner('/api/workspace/policy', 'PATCH', { downloads: false })
    expect((await w.viewer(`/s-api/${shareA}/engage/comments`, 'POST', { text: 'Section 2 needs numbers', atMs: 3000 }, await as('ann@acme.test', 'Ann Lee'))).status).toBe(201)
    const adam = await as('adam@acme.test', 'Adam')
    const people = (await w.viewer('/s-api/admin/people', 'GET', undefined, adam)).body.people as { id: string; email: string }[]
    await w.viewer(`/s-api/admin/people/${people.find((p) => p.email === 'ann@acme.test')!.id}`, 'PATCH', { role: 'admin' }, adam)
    const entries = (await w.owner('/api/workspace/activity?limit=200')).body.entries as { actor: string; action: string; target?: string }[]
    expect(entries.find((e) => e.action === 'policy-changed')?.actor).toBe('owner')
    expect(entries.find((e) => e.action === 'shared')?.actor).toBe('owner')
    expect(entries.find((e) => e.action === 'comment')).toMatchObject({ actor: 'ann@acme.test', target: A })
    expect(entries.find((e) => e.action === 'role-changed')).toMatchObject({ actor: 'adam@acme.test', target: 'ann@acme.test' })
  })

  it('filters to one person, by actor or person, ignoring case', async () => {
    const mine = (await w.owner('/api/workspace/activity?person=Ann@Acme.test')).body
    expect(mine.entries.length).toBeGreaterThan(0)
    expect(mine.entries.every((e: { actor: string }) => e.actor === 'ann@acme.test')).toBe(true)
    const owners = (await w.owner('/api/workspace/activity?actor=owner')).body
    expect(owners.entries.every((e: { actor: string }) => e.actor === 'owner')).toBe(true)
    expect((await w.owner('/api/workspace/activity?actor=nobody@acme.test')).body.entries).toEqual([])
  })
})

describe('the CSV export by date range', () => {
  const at = (iso: string) => new Date(iso)
  beforeAll(async () => {
    await logActivity(w.dataDir, { actor: 'ann@acme.test', action: 'shared', target: A, detail: 'link' }, at('2026-09-30T23:59:00.000Z'))
    await logActivity(w.dataDir, { actor: 'ann@acme.test', action: 'shared', target: B, detail: 'workspace' }, at('2026-10-02T08:00:00.000Z'))
    await logActivity(w.dataDir, { actor: 'adam@acme.test', action: 'policy-changed', target: 'policy', detail: '=SUM(1+1)' }, at('2026-10-02T17:30:00.000Z'))
    await logActivity(w.dataDir, { actor: 'ann@acme.test', action: 'unshared', target: B }, at('2026-10-04T00:00:00.000Z'))
  })
  const csv = async (q: string) => {
    const r = await w.owner(`/api/workspace/activity.csv?${q}`)
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toContain('text/csv')
    return r.text.split('\r\n').filter(Boolean)
  }

  it('keeps a whole day when until is a date, and starts at the midnight of since', async () => {
    const rows = await csv('since=2026-10-01&until=2026-10-02')
    expect(rows[0]).toBe('at,actor,action,target,detail')
    expect(rows).toHaveLength(3)
    expect(rows.join('\n')).toContain('2026-10-02T17:30:00.000Z')
    expect(rows.join('\n')).not.toContain('2026-09-30')
    expect(rows.join('\n')).not.toContain('2026-10-04')
  })

  it('combines a person and a range, and defuses formulas', async () => {
    const rows = await csv('person=ann@acme.test&since=2026-10-01&until=2026-10-31')
    expect(rows).toHaveLength(3)
    expect(rows.every((r, i) => i === 0 || r.includes('"ann@acme.test"'))).toBe(true)
    const adam = await csv('person=adam@acme.test&since=2026-10-01&until=2026-10-03')
    expect(adam[1]).toContain(`"'=SUM(1+1)"`)
  })

  it('is the same export a signed-in admin gets on a share server, and a creator is refused', async () => {
    const adam = await as('adam@acme.test')
    const r = await w.viewer('/s-api/admin/activity?actor=ann@acme.test&since=2026-10-01&until=2026-10-02&format=csv', 'GET', undefined, adam)
    expect(r.status).toBe(200)
    expect(r.text.split('\r\n').filter(Boolean)).toHaveLength(2)
    const people = (await w.owner('/api/workspace/people')).body.people as { id: string; email: string }[]
    await w.owner(`/api/workspace/people/${people.find((p) => p.email === 'ann@acme.test')!.id}`, 'PATCH', { role: 'creator' })
    expect((await w.viewer('/s-api/admin/activity', 'GET', undefined, await as('ann@acme.test'))).status).toBe(403)
  })
})

describe('the global admin view of recordings', () => {
  it('lists every recording with its owner and access level, filtered by either', async () => {
    const all = (await w.owner('/api/workspace/admin/recordings')).body.recordings as { id: string; owner: string; access: string }[]
    expect(all.find((r) => r.id === A)).toMatchObject({ owner: 'owner', access: 'workspace' })
    expect(all.find((r) => r.id === B)).toMatchObject({ owner: 'owner', access: 'private' })
    expect((await w.owner('/api/workspace/admin/recordings?access=workspace')).body.recordings.map((r: { id: string }) => r.id)).toEqual([A])
    expect((await w.owner('/api/workspace/admin/recordings?access=nonsense')).status).toBe(400)
  })

  it('changes the owner and the access level; the share link keeps working; each change is logged', async () => {
    const changed = await w.owner(`/api/workspace/admin/recordings/${A}`, 'PATCH', { owner: 'ann@acme.test', access: 'link' })
    expect(changed.status, changed.text).toBe(200)
    expect(changed.body).toMatchObject({ owner: 'ann@acme.test', access: 'link', shareId: shareA })
    expect((await w.viewer(`/v/${shareA}`)).text).toContain('data-sv-title>Quarterly plan')
    expect((await w.owner(`/api/workspace/admin/recordings/${A}`, 'PATCH', { owner: 'stranger@x.test' })).status).toBe(400)
    const log = (await w.owner('/api/workspace/activity?action=owner-changed')).body.entries[0]
    expect(log).toMatchObject({ actor: 'owner', target: A, detail: 'owner to ann@acme.test' })
  })

  it('lets a signed-in admin do the same on a share server, logged under their email; a creator cannot', async () => {
    const adam = await as('adam@acme.test')
    const list = await w.viewer('/s-api/admin/recordings?owner=ann@acme.test', 'GET', undefined, adam)
    expect(list.body.recordings.map((r: { id: string }) => r.id)).toEqual([A])
    const back = await w.viewer(`/s-api/admin/recordings/${A}`, 'PATCH', { owner: 'owner', access: 'private' }, adam)
    expect(back.body).toMatchObject({ owner: 'owner', access: 'private' })
    expect((await w.viewer(`/v/${shareA}`)).text).not.toContain('data-sv-title>Quarterly plan')
    const log = (await w.owner('/api/workspace/activity?person=adam@acme.test&action=access-changed')).body.entries[0]
    expect(log).toMatchObject({ actor: 'adam@acme.test', target: A, detail: 'private' })
    expect((await w.viewer(`/s-api/admin/recordings/${A}`, 'PATCH', { owner: 'ann@acme.test' }, await as('ann@acme.test'))).status).toBe(403)
  })
})

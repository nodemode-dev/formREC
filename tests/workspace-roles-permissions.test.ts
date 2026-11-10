/**
 * Roles and seats (R4-23): the permission table, the IdP attribute mapping, seat counts with the optional limit, the
 * migration of a people.json from before roles, the role column and deactivate/delete through the workspace API, and
 * what a signed-in viewer's role lets them do on a share server's admin API (viewers and creators refused, admins
 * allowed, a deactivated person refused). Real app, real files, a real public share server on port 0.
 * Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createSession } from '../src/features/share/auth-store.js'
import { readPeople } from '../src/features/workspace/people.js'
import { ACTIONS, can, PERMISSIONS, roleFromAttribute, seatsOf } from '../src/features/workspace/roles.js'
import { world, type World } from './viewer-auth-helpers.js'

let w: World
const sessionFor = async (email: string, name = email.split('@')[0]!): Promise<string> => `frs_sess=${await createSession(w.dataDir, { email, name, via: 'email' }, new Date(w.clock.now))}`

beforeAll(async () => {
  w = await world()
  await w.owner('/api/workspace/account', 'PATCH', { name: 'Olive Owner', email: 'olive@acme.test' })
  for (const [name, email, role] of [['Vera Viewer', 'vera@acme.test', 'viewer'], ['Cleo Creator', 'cleo@acme.test', 'creator'], ['Adam Admin', 'adam@acme.test', 'admin']]) {
    expect((await w.owner('/api/workspace/people', 'POST', { name, email, role })).status).toBe(201)
  }
}, 120_000)
afterAll(async () => { await w?.close() })

describe('the permission table', () => {
  it('gives each role what it needs and nothing more', () => {
    expect(PERMISSIONS.viewer).toEqual(['watch', 'comment'])
    expect(can('viewer', 'upload')).toBe(false)
    expect(can('creator', 'upload')).toBe(true)
    expect(can('creator', 'share')).toBe(true)
    expect(can('creator', 'manage-people')).toBe(false)
    expect(can('admin', 'manage-people')).toBe(true)
    expect(can('admin', 'manage-policy')).toBe(true)
    expect(can('admin', 'manage-branding')).toBe(true)
    expect(can('admin', 'delete-workspace')).toBe(false)
    expect(ACTIONS.every((a) => can('owner', a))).toBe(true)
    expect(can(undefined, 'watch')).toBe(true)
    expect(can(undefined, 'comment')).toBe(false)
  })

  it('maps the IdP attribute values default, creator, viewer and admin onto the roles', () => {
    expect(roleFromAttribute('admin')).toBe('admin')
    expect(roleFromAttribute(' Creator ')).toBe('creator')
    expect(roleFromAttribute('viewer')).toBe('viewer')
    expect(roleFromAttribute('default')).toBe('viewer')
    expect(roleFromAttribute('superuser')).toBeUndefined()
    expect(roleFromAttribute(undefined)).toBeUndefined()
  })

  it('counts seats per role against an optional limit and warns without removing anyone', () => {
    const people = [
      { role: 'admin' as const, active: true }, { role: 'creator' as const, active: true }, { role: 'creator' as const, active: false },
      { role: 'viewer' as const, active: true }, { role: 'viewer' as const, active: true },
    ]
    expect(seatsOf(people, null)).toEqual({ counts: { owner: 1, admin: 1, creator: 1, viewer: 2 }, used: 3, limit: null, state: 'ok' })
    expect(seatsOf(people, 10).state).toBe('ok')
    expect(seatsOf(people, 3).state).toBe('full')
    expect(seatsOf(people, 2).state).toBe('over')
    expect(seatsOf(people, 3).used).toBe(3)
  })
})

describe('people with roles through the workspace API', () => {
  it('lists the roles, the seat summary and no token hashes', async () => {
    const got = (await w.owner('/api/workspace/people')).body
    expect(got.people.map((p: { email: string; role: string }) => [p.email, p.role])).toEqual([['vera@acme.test', 'viewer'], ['cleo@acme.test', 'creator'], ['adam@acme.test', 'admin']])
    expect(got.seats).toMatchObject({ counts: { owner: 1, admin: 1, creator: 1, viewer: 1 }, used: 3, limit: null, state: 'ok' })
    expect(JSON.stringify(got)).not.toContain('tokenHash')
  })

  it('changes a role, sets a seat limit that warns, and logs both', async () => {
    const vera = (await readPeople(w.dataDir)).people.find((p) => p.email === 'vera@acme.test')!
    const changed = await w.owner(`/api/workspace/people/${vera.id}`, 'PATCH', { role: 'creator' })
    expect(changed.body.role).toBe('creator')
    expect((await w.owner('/api/workspace/seats', 'PUT', { limit: 3 })).body).toMatchObject({ used: 4, limit: 3, state: 'over' })
    expect((await w.owner('/api/workspace/people')).body.seats.state).toBe('over')
    // Over the limit warns; everyone is still active.
    expect((await readPeople(w.dataDir)).people.every((p) => p.active)).toBe(true)
    const log = (await w.owner('/api/workspace/activity?action=role-changed')).body.entries
    expect(log[0]).toMatchObject({ actor: 'owner', target: 'vera@acme.test', detail: 'creator' })
    await w.owner(`/api/workspace/people/${vera.id}`, 'PATCH', { role: 'viewer' })
    await w.owner('/api/workspace/seats', 'PUT', { limit: null })
  })

  it('rejects an unknown role', async () => {
    const vera = (await readPeople(w.dataDir)).people.find((p) => p.email === 'vera@acme.test')!
    expect((await w.owner(`/api/workspace/people/${vera.id}`, 'PATCH', { role: 'superuser' })).status).toBe(400)
  })
})

describe('a people.json from before roles', () => {
  it('is read with every person a viewer, saved again as version 2, and keeps its groups', async () => {
    const old = await world()
    try {
      await mkdir(path.join(old.dataDir, 'workspace'), { recursive: true })
      await writeFile(path.join(old.dataDir, 'workspace', 'people.json'), `${JSON.stringify({
        people: [{ id: 'old-ann', name: 'Old Ann', email: 'ann@old.test', groups: ['sales'], active: true, addedAt: '2026-01-01T00:00:00.000Z' }],
        groups: [{ id: 'sales', name: 'Sales' }],
      })}\n`)
      const got = (await old.owner('/api/workspace/people')).body
      expect(got.people[0]).toMatchObject({ id: 'old-ann', role: 'viewer', via: 'added', groups: ['sales'], active: true })
      expect(got.groups).toEqual([{ id: 'sales', name: 'Sales' }])
      const saved = JSON.parse(await readFile(path.join(old.dataDir, 'workspace', 'people.json'), 'utf8'))
      expect(saved.version).toBe(2)
      expect(saved.people[0].role).toBe('viewer')
    } finally {
      await old.close()
    }
  })
})

describe('what a role lets a signed-in person do on a share server', () => {
  it('refuses anyone not signed in, and anyone the workspace does not know', async () => {
    expect((await w.viewer('/s-api/admin/people')).status).toBe(401)
    expect((await w.viewer('/s-api/admin/people', 'GET', undefined, await sessionFor('stranger@elsewhere.test'))).status).toBe(403)
  })

  it('lets a viewer and a creator read who they are, but not manage people, policy or every recording', async () => {
    const vera = await sessionFor('vera@acme.test')
    const cleo = await sessionFor('cleo@acme.test')
    expect((await w.viewer('/s-api/admin/me', 'GET', undefined, vera)).body).toMatchObject({ email: 'vera@acme.test', role: 'viewer', can: ['watch', 'comment'] })
    expect((await w.viewer('/s-api/admin/me', 'GET', undefined, cleo)).body.can).toContain('upload')
    for (const cookie of [vera, cleo]) {
      expect((await w.viewer('/s-api/admin/people', 'GET', undefined, cookie)).status).toBe(403)
      expect((await w.viewer('/s-api/admin/policy', 'PATCH', { downloads: false }, cookie)).status).toBe(403)
      expect((await w.viewer('/s-api/admin/branding', 'PATCH', { name: 'Hijack' }, cookie)).status).toBe(403)
      expect((await w.viewer('/s-api/admin/recordings', 'GET', undefined, cookie)).status).toBe(403)
    }
  })

  it('lets an admin manage people, policy and branding, logged under their email; the owner too', async () => {
    const adam = await sessionFor('adam@acme.test')
    const people = await w.viewer('/s-api/admin/people', 'GET', undefined, adam)
    expect(people.status).toBe(200)
    const cleo = people.body.people.find((p: { email: string }) => p.email === 'cleo@acme.test')
    expect((await w.viewer(`/s-api/admin/people/${cleo.id}`, 'PATCH', { role: 'admin' }, adam)).body.role).toBe('admin')
    expect((await w.viewer('/s-api/admin/policy', 'PATCH', { downloads: false }, adam)).body.downloads).toBe(false)
    expect((await w.viewer('/s-api/admin/branding', 'PATCH', { name: 'Acme Studio' }, adam)).body.name).toBe('Acme Studio')
    const log = (await w.owner('/api/workspace/activity?person=adam@acme.test')).body.entries.map((e: { action: string }) => e.action)
    expect(log).toEqual(expect.arrayContaining(['role-changed', 'policy-changed', 'branding-changed']))
    const olive = await sessionFor('olive@acme.test')
    expect((await w.viewer('/s-api/admin/me', 'GET', undefined, olive)).body.role).toBe('owner')
    await w.viewer(`/s-api/admin/people/${cleo.id}`, 'PATCH', { role: 'creator' }, adam)
  })

  it('does not let an admin deactivate themselves, and a deactivated person has no role at all', async () => {
    const adam = await sessionFor('adam@acme.test')
    const all = (await w.viewer('/s-api/admin/people', 'GET', undefined, adam)).body.people as { id: string; email: string }[]
    expect((await w.viewer(`/s-api/admin/people/${all.find((p) => p.email === 'adam@acme.test')!.id}`, 'PATCH', { active: false }, adam)).status).toBe(409)
    const cleo = all.find((p) => p.email === 'cleo@acme.test')!
    expect((await w.viewer(`/s-api/admin/people/${cleo.id}`, 'PATCH', { active: false }, adam)).status).toBe(200)
    expect((await w.viewer('/s-api/admin/me', 'GET', undefined, await sessionFor('cleo@acme.test'))).status).toBe(403)
  })
})

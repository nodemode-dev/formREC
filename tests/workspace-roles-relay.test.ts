/**
 * Roles on the relay (R4-23): the pushed snapshot carries people, roles and the closed-space visibility, so the relay
 * enforces the same rules; enrolled keys have a role; an invitation link opens on the relay's origin and an acceptance
 * there comes home on the next sync; the relay's activity names the key. Crosses workspace and relay. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { createSession } from '../src/features/share/auth-store.js'
import { readActivity } from '../src/features/workspace/activity.js'
import { RelayClient, RelayHttpError } from '../src/features/relay/client.js'
import { readKeys } from '../src/features/relay/state.js'
import { readPeople } from '../src/features/workspace/people.js'
import { branding, policy } from '../src/features/workspace/policy.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
const OPEN = 'rr-open-2026-11-10-aaaaaa'
const CLOSED = 'rr-closed-2026-11-10-bbbbbb'
let shareOpen: string
let shareClosed: string
const viewer = (p: string, method = 'GET', body?: unknown, cookie?: string): Promise<Reply> => request(`${r.base}${p}`, method, body, cookie ? { Cookie: cookie } : {})
const as = async (email: string): Promise<string> => `frs_sess=${await createSession(r.dataDir, { email, name: email.split('@')[0]!, via: 'email' }, new Date())}`
const sync = async (): Promise<any> => (await t.owner('/api/relay/sync', 'POST')).body

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  await t.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  for (const [name, email, role] of [['Ann', 'ann@acme.test', 'viewer'], ['Bo', 'bo@acme.test', 'viewer'], ['Adam', 'adam@acme.test', 'admin']]) await t.owner('/api/workspace/people', 'POST', { name, email, role })
  const design = (await t.owner('/api/library/spaces', 'POST', { name: 'Design', visibility: 'closed', kind: 'local' })).body.id
  await t.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: ['ann@acme.test'] })
  await makeRecording(t, OPEN, 'Open tour')
  await makeRecording(t, CLOSED, 'Design tour')
  await t.owner('/api/library/place', 'POST', { ids: [CLOSED], spaceId: design, mode: 'add' })
  shareOpen = (await t.owner(`/api/share/recordings/${OPEN}`, 'PUT', { privacy: 'workspace' })).body.share.shareId
  shareClosed = (await t.owner(`/api/share/recordings/${CLOSED}`, 'PUT', { privacy: 'workspace' })).body.share.shareId
  expect((await connect(t, r)).status).toBe(200)
  expect((await t.owner(`/api/relay/recordings/${OPEN}`, 'PUT')).status).toBe(200)
  expect((await t.owner(`/api/relay/recordings/${CLOSED}`, 'PUT')).status).toBe(200)
  await sync()
}, 120_000)
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

describe('the snapshot', () => {
  it('carries roles and the closed spaces, in files the relay keeps', async () => {
    const people = JSON.parse(await readFile(path.join(r.dataDir, 'workspace', 'people.json'), 'utf8'))
    expect(people.people.map((p: { email: string; role: string }) => `${p.email}:${p.role}`).sort()).toEqual(['adam@acme.test:admin', 'ann@acme.test:viewer', 'bo@acme.test:viewer'])
    const visibility = JSON.parse(await readFile(path.join(r.dataDir, 'workspace', 'visibility.json'), 'utf8'))
    expect(Object.values(visibility.closed as Record<string, string[]>)).toHaveLength(1)
    expect(Object.values(visibility.closed as Record<string, string[]>)[0]).toContain('ann@acme.test')
    expect(Object.values(visibility.closed as Record<string, string[]>)[0]).not.toContain('bo@acme.test')
    expect(visibility.admins).toContain('olive@acme.test')
  })
})

describe('the relay enforces a closed space', () => {
  it('opens the closed recording for its member and an admin, and not for another person', async () => {
    const ann = await as('ann@acme.test')
    const adam = await as('adam@acme.test')
    const bo = await as('bo@acme.test')
    expect((await viewer(`/v/${shareClosed}`, 'GET', undefined, ann)).text).toContain('Design tour')
    expect((await viewer(`/v/${shareClosed}`, 'GET', undefined, adam)).text).toContain('Design tour')
    const refused = await viewer(`/v/${shareClosed}`, 'GET', undefined, bo)
    expect(refused.text).toContain('data-sv-gate="denied"')
    expect(refused.text).not.toContain('Design tour')
    expect((await viewer(`/s-api/${shareClosed}/media/video`, 'GET', undefined, bo)).status).toBe(403)
    expect((await viewer(`/s-api/${shareClosed}/media/video`, 'GET', undefined, ann)).status).toBe(200)
    expect((await viewer(`/v/${shareOpen}`, 'GET', undefined, bo)).text).toContain('Open tour')
  })

  it('follows a change: removing the member closes the page for them after the next sync', async () => {
    const design = (await t.owner('/api/workspace/spaces')).body.spaces.find((s: { name: string }) => s.name === 'Design').id
    await t.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: ['ann@acme.test', 'bo@acme.test'] })
    await sync()
    expect((await viewer(`/v/${shareClosed}`, 'GET', undefined, await as('bo@acme.test'))).text).toContain('Design tour')
    await t.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: ['ann@acme.test'] })
    await sync()
    expect((await viewer(`/v/${shareClosed}`, 'GET', undefined, await as('bo@acme.test'))).text).toContain('data-sv-gate="denied"')
  })
})

describe('enrolled keys have roles', () => {
  let viewerApp: TestApp
  let creatorApp: TestApp
  let adminApp: TestApp
  const enrolled = async (role: 'viewer' | 'creator' | 'admin', email: string): Promise<TestApp> => {
    const app = await startTestApp()
    const { code } = await r.relay.auth.newEnrollment({ role, email })
    expect((await connect(app, r, code)).status).toBe(200)
    return app
  }
  beforeAll(async () => {
    viewerApp = await enrolled('viewer', 'vi@acme.test')
    creatorApp = await enrolled('creator', 'cr@acme.test')
    adminApp = await enrolled('admin', 'adam@acme.test')
    for (const app of [viewerApp, creatorApp]) {
      await makeRecording(app, 'rr-own-2026-11-10-cccccc', 'Their tour')
      await app.owner('/api/share/recordings/rr-own-2026-11-10-cccccc', 'PUT', { privacy: 'link' })
    }
  })
  afterAll(async () => {
    for (const app of [viewerApp, creatorApp, adminApp]) await stopTestApp(app)
  })

  it('a viewer key cannot publish and a creator key can, which names the creator as the owner', async () => {
    const refused = await viewerApp.owner('/api/relay/recordings/rr-own-2026-11-10-cccccc', 'PUT')
    expect(refused.status).not.toBe(200)
    expect((await r.relay.library.list()).some((m) => m.id === 'rr-own-2026-11-10-cccccc')).toBe(false)
    const made = await creatorApp.owner('/api/relay/recordings/rr-own-2026-11-10-cccccc', 'PUT')
    expect(made.status, made.text).toBe(200)
    const meta = JSON.parse(await readFile(path.join(r.dataDir, 'recordings', 'rr-own-2026-11-10-cccccc', 'recording.json'), 'utf8'))
    expect(meta.owner).toBe('cr@acme.test')
  })

  it('a creator key cannot change the workspace; an admin key can', async () => {
    const putWorkspace = async (app: TestApp, email: string): Promise<number> => {
      const people = await readPeople(app.dataDir)
      const body = { policy: await policy(app.dataDir), branding: await branding(app.dataDir), people: { ...people, people: [...people.people, { id: email.split('@')[0]!, name: 'Added', email, role: 'viewer' as const, groups: [], active: true, via: 'added' as const, addedAt: new Date().toISOString() }] }, logo: null }
      try {
        await new RelayClient(r.base, await readKeys(app.dataDir)).json('PUT', '/relay-api/workspace', body)
        return 200
      } catch (error) {
        if (error instanceof RelayHttpError) return error.status
        throw error
      }
    }
    expect(await putWorkspace(creatorApp, 'mal@acme.test')).toBe(403)
    expect(await putWorkspace(viewerApp, 'mal@acme.test')).toBe(403)
    expect((await readPeople(r.dataDir)).people.some((p) => p.email === 'mal@acme.test')).toBe(false)
    expect(await putWorkspace(adminApp, 'nia@acme.test')).toBe(200)
    expect((await readPeople(r.dataDir)).people.some((p) => p.email === 'nia@acme.test')).toBe(true)
  })

  it('the relay\'s activity names the key behind each action', async () => {
    const entries = (await readActivity(r.dataDir, {})).entries
    const actors = new Set(entries.map((e) => e.actor))
    expect(actors).toContain('cr@acme.test')
    expect(entries.find((e) => e.action === 'published' && e.target === 'rr-own-2026-11-10-cccccc')?.actor).toBe('cr@acme.test')
    expect(entries.find((e) => e.action === 'workspace-pushed' && e.actor === 'adam@acme.test')).toBeTruthy()
    expect(entries.find((e) => e.action === 'workspace-pushed' && e.actor === 'cr@acme.test')).toBeUndefined()
  })
})

describe('an invitation on the relay', () => {
  it('opens at the relay\'s address, is accepted there and comes home on the next sync', async () => {
    const made = await t.owner('/api/workspace/invitations', 'POST', { email: 'new@acme.test', role: 'creator', send: false })
    expect(made.status, made.text).toBe(201)
    expect(made.body.link).toMatch(/\/s-api\/invite\/[A-Za-z0-9_-]+$/)
    const token = made.body.link.split('/').pop()
    const onRelay = `/s-api/invite/${token}`
    await sync()
    const open = await viewer(onRelay)
    expect(open.status).toBe(200)
    expect(open.text).toContain('new@acme.test')
    expect((await readPeople(t.dataDir)).people.some((p) => p.email === 'new@acme.test')).toBe(false)

    const accepted = await viewer(onRelay, 'POST', {}, await as('new@acme.test'))
    expect(accepted.status, accepted.text).toBeLessThan(400)
    expect((await readPeople(r.dataDir)).people.find((p) => p.email === 'new@acme.test')?.role).toBe('creator')
    expect((await viewer(onRelay)).status).not.toBe(200)

    await sync()
    const home = (await readPeople(t.dataDir)).people.find((p) => p.email === 'new@acme.test')
    expect(home).toMatchObject({ role: 'creator', via: 'invited' })
    await sync()
    expect((await readPeople(r.dataDir)).people.filter((p) => p.email === 'new@acme.test')).toHaveLength(1)
  })
})

describe('the global admin view on the relay (R4-39)', () => {
  it('lists every recording with its owner and access for a signed-in admin, refuses a viewer, and is read-only', async () => {
    const adam = await as('adam@acme.test')
    const listed = await viewer('/s-api/admin/recordings', 'GET', undefined, adam)
    expect(listed.status, listed.text).toBe(200)
    const rows = (JSON.parse(listed.text) as { recordings: { id: string; owner: string; access: string }[] }).recordings
    expect(rows.map((x) => x.id)).toContain(OPEN)
    expect(rows.every((x) => typeof x.owner === 'string' && typeof x.access === 'string')).toBe(true)
    expect((await viewer('/s-api/admin/recordings', 'GET', undefined, await as('bo@acme.test'))).status).toBe(403)
    const change = await viewer(`/s-api/admin/recordings/${OPEN}`, 'PATCH', { access: 'private' }, adam)
    expect(change.status).toBe(409)
  })
})

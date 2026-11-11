/**
 * The team library across the relay (R4-05, R4-08, R4-27): four real FormRec apps enrolled on one real relay (the owner,
 * a creator, a member of a closed space and someone outside it). The creator publishes into a closed space, the member
 * sees it in Team and the outsider does not, Save a copy brings the files into the member's library with a link to its
 * origin, sharing adds a recording to a second space while moving changes its one home, the relay's share page keeps the
 * closed space closed, and deleting the creator with a transfer moves their relay recordings to the receiver (links
 * unchanged) and revokes their key. Crosses relay, library and workspace. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { RelayClient } from '../src/features/relay/client.js'
import { clientFor } from '../src/features/relay/publish.js'
import { runtimeFor } from '../src/features/relay/runtime.js'
import { readKeys } from '../src/features/relay/state.js'
import { createSession } from '../src/features/share/auth-store.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let owner: TestApp
let creator: TestApp
let member: TestApp
let outsider: TestApp
let design: string
let everyone: string
const TOUR = 'team-tour-2026-11-10-aaaaaa'
const WELCOME = 'team-welcome-2026-11-10-bbbbbb'

const PEOPLE = [['Cora', 'cora@acme.test', 'creator'], ['Mel', 'mel@acme.test', 'viewer'], ['Otto', 'otto@acme.test', 'viewer']] as const

async function enroll(t: TestApp, role: 'creator' | 'viewer', email: string): Promise<void> {
  const { client } = await clientFor(runtimeFor(owner.app.features).env)
  const made = await client.json<{ code: string }>('POST', '/relay-api/enrollments', { role, email })
  expect((await connect(t, r, made.code)).status).toBe(200)
}

const sync = async (t: TestApp): Promise<any> => (await t.owner('/api/relay/sync', 'POST')).body
const team = async (t: TestApp): Promise<any> => (await t.owner('/api/teamsync/team?refresh=1')).body
const viewer = (p: string, cookie?: string) => request(`${r.base}${p}`, 'GET', undefined, cookie ? { Cookie: cookie } : {})
const as = async (email: string): Promise<string> => `frs_sess=${await createSession(r.dataDir, { email, name: email.split('@')[0]!, via: 'email' }, new Date())}`

beforeAll(async () => {
  r = await startTestRelay()
  owner = await startTestApp()
  creator = await startTestApp()
  member = await startTestApp()
  outsider = await startTestApp()
  await owner.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  for (const [name, email, role] of PEOPLE) await owner.owner('/api/workspace/people', 'POST', { name, email, role })
  expect((await connect(owner, r)).status).toBe(200)
  await enroll(creator, 'creator', 'cora@acme.test')
  await enroll(member, 'viewer', 'mel@acme.test')
  await enroll(outsider, 'viewer', 'otto@acme.test')
  design = (await owner.owner('/api/library/spaces', 'POST', { name: 'Design', visibility: 'closed', kind: 'local' })).body.id
  await owner.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: ['cora@acme.test', 'mel@acme.test'] })
  everyone = (await owner.owner('/api/library/spaces', 'POST', { name: 'Everyone', visibility: 'open', kind: 'local' })).body.id
  // Connecting starts a sync of its own; "sync now" joins one that is running, so a second one is what sees the spaces.
  await sync(owner)
  await sync(owner)
  await makeRecording(creator, TOUR, 'Design tour')
  await makeRecording(creator, WELCOME, 'Welcome to the team')
}, 180_000)

afterAll(async () => {
  for (const t of [owner, creator, member, outsider]) await stopTestApp(t)
  await r.relay.close()
})

describe('publishing into a team space', () => {
  it('lets the creator publish into a closed space as itself', async () => {
    const out = await creator.owner('/api/teamsync/publish', 'POST', { recordingId: TOUR, spaceId: design, mode: 'add' })
    expect(out.body).toMatchObject({ spaces: [design] })
    expect(out.status).toBe(200)
    expect(out.body.link).toContain(`${r.base}/v/`)
    // The relay knows who published it.
    const manifest = JSON.parse(await readFile(path.join(r.dataDir, 'recordings', TOUR, 'relay-manifest.json'), 'utf8'))
    const keys = (await (await clientFor(runtimeFor(owner.app.features).env)).client.json<{ keys: { keyId: string; email?: string }[] }>('GET', '/relay-api/keys')).keys
    expect(keys.find((k) => k.keyId === manifest.publishedBy)?.email).toBe('cora@acme.test')
  })

  it('refuses a viewer key and a creator who is not in the space', async () => {
    const { client } = await clientFor(runtimeFor(member.app.features).env)
    await expect(client.json('PUT', `/relay-api/team/recordings/${TOUR}/spaces`, { spaces: [design], mode: 'add' })).rejects.toMatchObject({ status: 403 })
    const out = await outsider.owner('/api/teamsync/publish', 'POST', { recordingId: TOUR, spaceId: design, mode: 'add' })
    expect(out.status).toBeGreaterThanOrEqual(400)
    const stray = await creator.owner('/api/teamsync/publish', 'POST', { recordingId: TOUR, spaceId: 'no-such-space', mode: 'add' })
    expect(stray.status).toBe(404)
  })
})

describe('the Team view', () => {
  it('shows a member the recording with its title, owner, duration and update time', async () => {
    const view = await team(member)
    expect(view.connected).toBe(true)
    expect(view.spaces.map((s: { id: string }) => s.id)).toContain(design)
    expect(view.items).toHaveLength(1)
    expect(view.items[0]).toMatchObject({ id: TOUR, title: 'Design tour', owner: 'cora@acme.test', durationMs: 20_000, spaces: [design] })
    expect(view.items[0].updatedAt).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(view.items[0].link).toBe(`${r.base}/v/${view.items[0].shareId}`)
    expect(view.items[0].embed).toBe(`${r.base}/e/${view.items[0].shareId}`)
    const posters = await member.owner(`/api/teamsync/posters?ids=${TOUR}`)
    expect(posters.body.posters[TOUR]).toMatch(/^data:image\/png;base64,/)
  })

  it('shows a non-member nothing of the closed space', async () => {
    const view = await team(outsider)
    expect(view.items).toEqual([])
    expect(view.spaces.map((s: { id: string }) => s.id)).not.toContain(design)
    const { client } = await clientFor(runtimeFor(outsider.app.features).env)
    await expect(client.json('GET', `/relay-api/team/recordings/${TOUR}`)).rejects.toMatchObject({ status: 404 })
  })

  it('keeps the closed space closed on the relay\'s share page too', async () => {
    const shareId = (await team(member)).items[0].shareId
    expect((await viewer(`/v/${shareId}`, await as('mel@acme.test'))).text).toContain('Design tour')
    const denied = await viewer(`/v/${shareId}`, await as('otto@acme.test'))
    expect(denied.text).toContain('data-sv-gate="denied"')
    expect(denied.text).not.toContain('Design tour')
  })

  it('follows the spaces the person chooses', async () => {
    await member.owner('/api/teamsync/follow', 'PUT', { spaceId: design, followed: false })
    expect((await member.owner('/api/teamsync/team')).body.items).toEqual([])
    const status = (await member.owner('/api/teamsync')).body
    expect(status.followed.find((s: { id: string }) => s.id === design)).toMatchObject({ followed: false, kind: 'relay' })
    await member.owner('/api/teamsync/follow', 'PUT', { spaceId: design, followed: true })
    expect((await member.owner('/api/teamsync/team')).body.items).toHaveLength(1)
    expect((await member.owner('/api/teamsync')).body.lastIndex).toBeTruthy()
  })
})

describe('Save a copy', () => {
  let copyId: string

  it('pulls the full shared files into the member\'s own library and keeps a link to the origin', async () => {
    const saved = await member.owner(`/api/teamsync/team/${TOUR}/copy`, 'POST')
    expect(saved.body).toHaveProperty('id')
    expect(saved.status).toBe(200)
    copyId = saved.body.id
    expect(copyId).not.toBe(TOUR)
    const rec = (await member.owner(`/api/recordings/${copyId}`)).body
    expect(rec.title).toBe('Design tour')
    expect(rec.owner).toBeUndefined()
    const dir = member.app.features.library.folder(copyId)
    const original = await readFile(path.join(creator.app.features.library.folder(TOUR), 'video.webm'))
    expect((await readFile(path.join(dir, 'video.webm'))).equals(original)).toBe(true)
    const link = JSON.parse(await readFile(path.join(dir, 'teamsync.json'), 'utf8'))
    expect(link.copyOf).toMatchObject({ relay: r.base, recordingId: TOUR, owner: 'cora@acme.test', title: 'Design tour' })
    // The copy is its own recording: no share of its own, and the next Team view says it is saved.
    expect((await member.owner(`/api/share/recordings/${copyId}`)).body.share ?? null).toBeNull()
    expect((await team(member)).items[0].savedAs).toBe(copyId)
  })

  it('refuses a copy of what the person may not see', async () => {
    expect((await outsider.owner(`/api/teamsync/team/${TOUR}/copy`, 'POST')).status).toBe(404)
    expect((await outsider.owner('/api/library')).body.recordings ?? []).not.toContainEqual(expect.objectContaining({ title: 'Design tour' }))
  })
})

describe('sharing and moving between spaces', () => {
  it('adds the same recording to a second space, then moves it to be in one place only', async () => {
    const added = await creator.owner('/api/teamsync/publish', 'POST', { recordingId: TOUR, spaceId: everyone, mode: 'add' })
    expect(added.body.spaces.sort()).toEqual([design, everyone].sort())
    expect((await team(outsider)).items.map((i: { id: string }) => i.id)).toEqual([TOUR])
    expect((await team(member)).items[0].spaces.sort()).toEqual([design, everyone].sort())
    const moved = await creator.owner('/api/teamsync/publish', 'POST', { recordingId: TOUR, spaceId: everyone, mode: 'move' })
    expect(moved.body.spaces).toEqual([everyone])
    expect((await team(member)).items[0].spaces).toEqual([everyone])
    const back = await creator.owner('/api/teamsync/publish', 'POST', { recordingId: TOUR, spaceId: design, mode: 'move' })
    expect(back.body.spaces).toEqual([design])
    expect((await team(outsider)).items).toEqual([])
    expect((await team(member)).items.map((i: { id: string }) => i.id)).toEqual([TOUR])
  })

  it('shows an open space to every enrolled key', async () => {
    await creator.owner('/api/teamsync/publish', 'POST', { recordingId: WELCOME, spaceId: everyone, mode: 'add' })
    expect((await team(outsider)).items.map((i: { id: string }) => i.id)).toEqual([WELCOME])
    expect((await team(member)).items.map((i: { id: string }) => i.id).sort()).toEqual([TOUR, WELCOME].sort())
  })
})

describe('someone leaves', () => {
  it('moves the leaver\'s relay recordings to the receiver, links unchanged, and revokes the key', async () => {
    const before = (await team(member)).items.find((i: { id: string }) => i.id === TOUR)
    const people = (await owner.owner('/api/workspace/people')).body.people as { id: string; email: string }[]
    const cora = people.find((p) => p.email === 'cora@acme.test')!.id
    await owner.owner(`/api/workspace/people/${cora}`, 'PATCH', { active: false })
    const gone = await owner.owner(`/api/workspace/people/${cora}?confirm=cora@acme.test&to=mel@acme.test`, 'DELETE')
    expect(gone.status).toBe(200)
    expect(gone.body.relay.moved.sort()).toEqual([TOUR, WELCOME].sort())
    expect(gone.body.relay.revoked).toHaveLength(1)
    // Ownership on the relay changed; the link is the same one.
    const rec = JSON.parse(await readFile(path.join(r.dataDir, 'recordings', TOUR, 'recording.json'), 'utf8'))
    expect(rec.owner).toBe('mel@acme.test')
    const share = JSON.parse(await readFile(path.join(r.dataDir, 'recordings', TOUR, 'share.json'), 'utf8'))
    expect(share.owner).toBe('mel@acme.test')
    expect(share.shareId).toBe(before.shareId)
    const after = (await team(member)).items.find((i: { id: string }) => i.id === TOUR)
    expect(after.link).toBe(before.link)
    expect(after.owner).toBe('mel@acme.test')
    expect((await viewer(`/v/${before.shareId}`, await as('mel@acme.test'))).text).toContain('Design tour')
    // The key is revoked: the creator's FormRec can no longer talk to the relay.
    const keys = await readKeys(creator.dataDir)
    const dead = new RelayClient(r.base, keys)
    await expect(dead.json('GET', '/relay-api/team/index')).rejects.toMatchObject({ status: 401 })
    const listed = (await (await clientFor(runtimeFor(owner.app.features).env)).client.json<{ keys: { email?: string; revokedAt?: string }[] }>('GET', '/relay-api/keys')).keys
    expect(listed.find((k) => k.email === 'cora@acme.test')?.revokedAt).toBeTruthy()
  })

  it('revokes the key of a member deleted along with their recordings', async () => {
    const people = (await owner.owner('/api/workspace/people')).body.people as { id: string; email: string }[]
    const otto = people.find((p) => p.email === 'otto@acme.test')!.id
    await owner.owner(`/api/workspace/people/${otto}`, 'PATCH', { active: false })
    const gone = await owner.owner(`/api/workspace/people/${otto}?confirm=otto@acme.test&content=delete`, 'DELETE')
    expect(gone.status).toBe(200)
    expect(gone.body.relay.revoked).toHaveLength(1)
    await expect((await clientFor(runtimeFor(outsider.app.features).env)).client.json('GET', '/relay-api/team/index')).rejects.toMatchObject({ status: 401 })
  })

  it('keeps asking when the relay cannot be reached, so the key never stays alive', async () => {
    const { handOver, readFollow, retryHandOvers } = await import('../src/features/teamsync/service.js')
    const env = runtimeFor(owner.app.features).env
    const down = await handOver({ ...env, fetch: (async () => { throw new Error('connection refused') }) as typeof fetch }, 'ghost@acme.test', undefined)
    expect(down.pending).toBe(true)
    expect((await readFollow(owner.dataDir)).pendingTransfers).toEqual([{ from: 'ghost@acme.test', to: '' }])
    expect(await retryHandOvers(env)).toEqual(['ghost@acme.test'])
    expect((await readFollow(owner.dataDir)).pendingTransfers).toEqual([])
  })
})

/**
 * Spaces and who sees what (R4-05, R4-06): open and closed spaces with members, the all-company space holding every
 * active person, and the one function every share server asks (maySeeRecording): a recording in a closed space shared
 * as "workspace" opens only for that space's members, the owner and admins. Crosses workspace (people, roles), library
 * (spaces, placement) and share (the page, the media, comments, the front page). Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSession } from '../src/features/share/auth-store.js'
import { mayOpenWorkspace } from '../src/features/share/access.js'
import { readSettings } from '../src/features/share/store.js'
import { maySeeRecording, type Visibility } from '../src/features/workspace/visibility.js'
import { world, type World } from './viewer-auth-helpers.js'

const A = 'sp-2026-11-10-aaaaaa'
const B = 'sp-2026-11-10-bbbbbb'
const C = 'sp-2026-11-10-cccccc'
let w: World
let shareA: string
let shareB: string
let shareC: string
let design: string
const as = async (email: string, name = email.split('@')[0]!): Promise<string> => `frs_sess=${await createSession(w.dataDir, { email, name, via: 'email' }, new Date(w.clock.now))}`
const denied = (text: string): boolean => text.includes('data-sv-gate="denied"')

describe('maySeeRecording, the one answer', () => {
  const v: Visibility = { closed: { design: ['ann@acme.test'], ops: ['bo@acme.test'] }, placed: { a: ['design'], both: ['design', 'ops'] }, admins: ['olive@acme.test'] }
  it('lets everyone see a recording in no closed space, and only members see one in a closed space', () => {
    expect(maySeeRecording(v, 'zed@acme.test', 'free')).toBe(true)
    expect(maySeeRecording(v, 'zed@acme.test', undefined)).toBe(true)
    expect(maySeeRecording(v, 'ann@acme.test', 'a')).toBe(true)
    expect(maySeeRecording(v, 'Ann@Acme.test ', 'a')).toBe(true)
    expect(maySeeRecording(v, 'bo@acme.test', 'a')).toBe(false)
  })
  it('lets a member of any of the closed spaces a recording sits in see it, and the owner and admins always', () => {
    expect(maySeeRecording(v, 'bo@acme.test', 'both')).toBe(true)
    expect(maySeeRecording(v, 'ann@acme.test', 'both')).toBe(true)
    expect(maySeeRecording(v, 'cy@acme.test', 'both')).toBe(false)
    expect(maySeeRecording(v, 'olive@acme.test', 'both')).toBe(true)
  })
})

beforeAll(async () => {
  w = await world()
  await w.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  for (const [name, email, role] of [['Ann', 'ann@acme.test', 'viewer'], ['Bo', 'bo@acme.test', 'viewer'], ['Adam', 'adam@acme.test', 'admin']]) await w.owner('/api/workspace/people', 'POST', { name, email, role })
  design = (await w.owner('/api/library/spaces', 'POST', { name: 'Design', visibility: 'closed', kind: 'local' })).body.id
  expect((await w.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: ['ann@acme.test'] })).status).toBe(200)
  const everyone = (await w.owner('/api/library/spaces', 'POST', { name: 'Everyone', visibility: 'open', kind: 'local' })).body.id
  for (const [id, title] of [[A, 'Design review'], [B, 'All hands'], [C, 'Open space talk']] as const) await w.recording(id, title)
  expect((await w.owner('/api/library/place', 'POST', { ids: [A], spaceId: design, mode: 'add' })).status).toBe(200)
  expect((await w.owner('/api/library/place', 'POST', { ids: [C], spaceId: everyone, mode: 'add' })).status).toBe(200)
  shareA = await w.share(A, { privacy: 'workspace' })
  shareB = await w.share(B, { privacy: 'workspace' })
  shareC = await w.share(C, { privacy: 'workspace' })
}, 120_000)
afterAll(async () => { await w?.close() })

describe('a closed space on a share server', () => {
  it('opens its recording for a member and not for another person of the workspace', async () => {
    const ann = await as('ann@acme.test')
    const bo = await as('bo@acme.test')
    const forAnn = await w.viewer(`/v/${shareA}`, 'GET', undefined, ann)
    expect(forAnn.text).toContain('data-sv-title>Design review')
    const forBo = await w.viewer(`/v/${shareA}`, 'GET', undefined, bo)
    expect(denied(forBo.text)).toBe(true)
    expect(forBo.text).not.toContain('data-sv-title>Design review')
    expect(denied((await w.viewer(`/v/${shareA}`)).text)).toBe(false)
    expect((await w.viewer(`/v/${shareA}`)).text).toContain('data-sv-gate="workspace"')
  })

  it('closes the media, the events and the comments to a non-member too', async () => {
    const ann = await as('ann@acme.test')
    const bo = await as('bo@acme.test')
    expect((await w.viewer(`/s-api/${shareA}/media/video`, 'GET', undefined, ann)).status).toBe(200)
    expect((await w.viewer(`/s-api/${shareA}/media/video`, 'GET', undefined, bo)).status).toBe(403)
    expect((await w.viewer(`/s-api/${shareA}/engage/comments`, 'POST', { text: 'Let me in', atMs: 1 }, bo)).status).toBe(403)
    expect((await w.viewer(`/s-api/${shareA}/engage/comments`, 'POST', { text: 'Looks good', atMs: 1 }, ann)).status).toBe(201)
    expect((await w.viewer(`/s-api/${shareA}/events`, 'POST', { type: 'view', visit: 'visit-bo-0001' }, bo)).status).toBe(403)
  })

  it('leaves recordings in no space and in an open space open to the whole workspace', async () => {
    const bo = await as('bo@acme.test')
    expect((await w.viewer(`/v/${shareB}`, 'GET', undefined, bo)).text).toContain('data-sv-title>All hands')
    expect((await w.viewer(`/v/${shareC}`, 'GET', undefined, bo)).text).toContain('data-sv-title>Open space talk')
  })

  it('always opens it for the owner and an admin', async () => {
    expect((await w.viewer(`/v/${shareA}`, 'GET', undefined, await as('olive@acme.test'))).text).toContain('data-sv-title>Design review')
    expect((await w.viewer(`/v/${shareA}`, 'GET', undefined, await as('adam@acme.test'))).text).toContain('data-sv-title>Design review')
  })

  it('lists on the front page only what the signed-in person may open', async () => {
    const ann = (await w.viewer('/', 'GET', undefined, await as('ann@acme.test'))).text
    const bo = (await w.viewer('/', 'GET', undefined, await as('bo@acme.test'))).text
    expect(ann).toContain('Design review')
    expect(bo).not.toContain('Design review')
    expect(bo).toContain('All hands')
  })

  it('follows the space live: take the member out and the next request is refused; a deactivated member is refused too', async () => {
    const ann = await as('ann@acme.test')
    expect((await w.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: [] })).status).toBe(200)
    expect(denied((await w.viewer(`/v/${shareA}`, 'GET', undefined, ann)).text)).toBe(true)
    await w.owner(`/api/library/spaces/${design}`, 'PATCH', { by: 'me', members: ['ann@acme.test'] })
    expect((await w.viewer(`/v/${shareA}`, 'GET', undefined, ann)).text).toContain('data-sv-title>Design review')
    const people = (await w.owner('/api/workspace/people')).body.people as { id: string; email: string }[]
    await w.owner(`/api/workspace/people/${people.find((p) => p.email === 'ann@acme.test')!.id}`, 'PATCH', { active: false })
    expect(denied((await w.viewer(`/v/${shareA}`, 'GET', undefined, ann)).text)).toBe(true)
    expect((await w.viewer(`/v/${shareB}`, 'GET', undefined, ann)).text).not.toContain('data-sv-title>All hands')
  })

  it('answers through share\'s access code: mayOpenWorkspace takes the recording', async () => {
    const settings = await readSettings(w.dataDir)
    expect(mayOpenWorkspace(settings, 'bo@acme.test', B)).toBe(true)
    expect(mayOpenWorkspace(settings, 'bo@acme.test', A)).toBe(false)
    expect(mayOpenWorkspace(settings, 'adam@acme.test', A)).toBe(true)
  })
})

describe('the all-company space and a person who leaves', () => {
  it('holds every active person, the owner included, and drops a deactivated one', async () => {
    const all = (await w.owner('/api/workspace/spaces')).body.spaces.find((s: { id: string }) => s.id === 'all')
    expect(all).toMatchObject({ allCompany: true, visibility: 'open' })
    expect(all.members).toEqual(expect.arrayContaining(['olive@acme.test', 'bo@acme.test', 'adam@acme.test']))
    expect(all.members).not.toContain('ann@acme.test')
  })

  it('takes a deleted person out of every space and keeps the space and its other members', async () => {
    const people = (await w.owner('/api/workspace/people')).body.people as { id: string; email: string }[]
    const ann = people.find((p) => p.email === 'ann@acme.test')!
    const gone = await w.owner(`/api/workspace/people/${ann.id}?confirm=ann@acme.test`, 'DELETE')
    expect(gone.status, gone.text).toBe(200)
    expect(gone.body.spacesLeft).toEqual([design])
    const space = (await w.owner('/api/workspace/spaces')).body.spaces.find((s: { id: string }) => s.id === design)
    expect(space.members).not.toContain('ann@acme.test')
    expect(space.members).toContain('me')
  })
})

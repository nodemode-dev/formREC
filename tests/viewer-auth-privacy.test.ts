/**
 * The three privacy levels on a share page (R3-03, R3-07, R4-32, R3-06): Public (link), Open to workspace and
 * Restricted (people). Crosses share access with the workspace's people, groups, allowed domains and deactivation,
 * and the "Shared with me" front page. Viewers hold real sessions made by the store (the sign-in routes have their own
 * tests). Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSession } from '../src/features/share/auth-store.js'
import { world, type World } from './viewer-auth-helpers.js'

let w: World
let pub: string
let space: string
let people: string
let groupShare: string
const sessions: Record<string, string> = {}
const cookieFor = async (email: string, name = email.split('@')[0]!): Promise<string> => {
  sessions[email] ??= `frs_sess=${await createSession(w.dataDir, { email, name, via: 'email' }, new Date(w.clock.now))}`
  return sessions[email]!
}
const page = async (id: string, email?: string) => w.viewer(`/v/${id}`, 'GET', undefined, email ? await cookieFor(email) : undefined)
const video = async (id: string, email?: string) => (await w.viewer(`/s-api/${id}/media/video`, 'GET', undefined, email ? await cookieFor(email) : undefined)).status

beforeAll(async () => {
  w = await world()
  for (const [id, title] of [['pv-2026-11-10-aaaaaa', 'Public one'], ['pv-2026-11-10-bbbbbb', 'Workspace one'], ['pv-2026-11-10-cccccc', 'People one'], ['pv-2026-11-10-dddddd', 'Group one']] as const) await w.recording(id, title)
  pub = await w.share('pv-2026-11-10-aaaaaa', { privacy: 'link', listed: true })
  space = await w.share('pv-2026-11-10-bbbbbb', { privacy: 'workspace' })
  people = await w.share('pv-2026-11-10-cccccc', { privacy: 'people', people: ['ben@elsewhere.org'] })
  const g = await w.owner('/api/workspace/groups', 'POST', { name: 'Design' })
  expect(g.status).toBeLessThan(300)
  const gid = g.body.id ?? g.body.group?.id
  await w.owner('/api/workspace/people', 'POST', { name: 'Ana Lopez', email: 'ana@example.com', groups: [gid] })
  await w.owner('/api/workspace/people', 'POST', { name: 'Old Timer', email: 'old@example.com' })
  groupShare = await w.share('pv-2026-11-10-dddddd', { privacy: 'people', groups: [gid] })
  expect((await w.owner('/api/workspace/policy', 'PATCH', { allowedDomains: ['acme.test'] })).status).toBe(200)
}, 120_000)
afterAll(async () => { await w?.close() })

describe('Public (link)', () => {
  it('opens for anyone, signed in or not', async () => {
    expect((await page(pub)).text).toContain('data-sv-title>Public one')
    expect(await video(pub)).toBe(200)
    expect((await page(pub, 'anyone@nowhere.org')).text).toContain('data-sv-title>Public one')
  })
})

describe('Open to workspace', () => {
  it('asks a stranger to sign in, and shows nothing of the recording', async () => {
    const gate = await page(space)
    expect(gate.text).toContain('data-sv-gate="workspace"')
    expect(gate.text).toContain('data-sv-form="signin-email"')
    expect(gate.text).not.toContain('Workspace one')
    expect(await video(space)).toBe(403)
  })

  it('opens for an active person of the workspace', async () => {
    expect((await page(space, 'ana@example.com')).text).toContain('data-sv-title>Workspace one')
    expect(await video(space, 'ana@example.com')).toBe(200)
  })

  it('opens for an address on the workspace allowed domains', async () => {
    expect((await page(space, 'newhire@acme.test')).text).toContain('data-sv-title>Workspace one')
  })

  it('refuses a signed-in outsider, and says who they are signed in as', async () => {
    const denied = await page(space, 'eve@evil.example')
    expect(denied.text).toContain('data-sv-gate="denied"')
    expect(denied.text).toContain('eve@evil.example')
    expect(denied.text).toContain('data-sv-signout')
    expect(denied.text).not.toContain('Workspace one')
    expect(await video(space, 'eve@evil.example')).toBe(403)
  })

  it('refuses a person the workspace has deactivated, and a look-alike domain', async () => {
    const list = await w.owner('/api/workspace/people')
    const old = list.body.people.find((p: { email: string }) => p.email === 'old@example.com')
    expect((await page(space, 'old@example.com')).text).toContain('data-sv-title>Workspace one')
    expect((await w.owner(`/api/workspace/people/${old.id}`, 'PATCH', { active: false })).status).toBe(200)
    expect((await page(space, 'old@example.com')).text).toContain('data-sv-gate="denied"')
    expect((await page(space, 'x@sub.acme.test')).text).toContain('data-sv-gate="denied"')
    expect((await page(space, 'x@acme.test.evil.example')).text).toContain('data-sv-gate="denied"')
  })
})

describe('Restricted (people)', () => {
  it('opens for a named email and refuses everyone else, including workspace people', async () => {
    expect((await page(people)).text).toContain('data-sv-gate="people"')
    expect((await page(people, 'ben@elsewhere.org')).text).toContain('data-sv-title>People one')
    expect(await video(people, 'ben@elsewhere.org')).toBe(200)
    expect((await page(people, 'ana@example.com')).text).toContain('data-sv-gate="denied"')
    expect(await video(people, 'ana@example.com')).toBe(403)
  })

  it('opens for the members of a named workspace group', async () => {
    expect((await page(groupShare, 'ana@example.com')).text).toContain('data-sv-title>Group one')
    expect((await page(groupShare, 'ben@elsewhere.org')).text).toContain('data-sv-gate="denied"')
  })

  it('keeps previews closed for protected shares unless the workspace opens them', async () => {
    const gate = await page(space)
    expect(gate.text).toContain('content="A FormRec recording"')
    expect((await w.viewer(`/oembed?format=json&url=${encodeURIComponent(`${w.origin}/v/${space}`)}`)).status).toBe(401)
  })
})

describe('Shared with me', () => {
  it('lists, for a signed-in viewer, what is open to them here and nothing else', async () => {
    const ana = (await w.viewer('/', 'GET', undefined, await cookieFor('ana@example.com'))).text
    expect(ana).toContain('data-sv-account="in"')
    expect(ana).toContain('ana@example.com')
    const rows = (html: string, group: string): string[] => [...(html.split(`data-sv-index="${group}"`)[1] ?? '').split('</ol>')[0]!.matchAll(/data-sv-listed="([^"]+)"/g)].map((m) => m[1]!)
    expect(rows(ana, 'mine').sort()).toEqual([space, groupShare].sort())
    expect(rows(ana, 'listed')).toEqual([pub])
    const ben = (await w.viewer('/', 'GET', undefined, await cookieFor('ben@elsewhere.org'))).text
    expect(rows(ben, 'mine')).toEqual([people])
    const eve = (await w.viewer('/', 'GET', undefined, await cookieFor('eve@evil.example'))).text
    expect(rows(eve, 'mine')).toEqual([])
  })

  it('asks a visitor who is not signed in to sign in', async () => {
    const out = (await w.viewer('/')).text
    expect(out).toContain('data-sv-account="out"')
    expect(out).toContain('data-sv-form="signin-email"')
    expect(out).not.toContain('Workspace one')
  })
})

describe('the policy and the Open to workspace level', () => {
  it('is a default the workspace can set, and an agent may choose it', async () => {
    expect((await w.owner('/api/workspace/policy', 'PATCH', { defaultPrivacy: 'workspace' })).body.defaultPrivacy).toBe('workspace')
    const settings = await w.owner('/api/share/settings')
    expect(settings.body.settings.defaults.privacy).toBe('workspace')
    await w.recording('pv-2026-11-10-eeeeee', 'Defaulted')
    const made = await w.owner('/api/share/recordings/pv-2026-11-10-eeeeee', 'PUT', {})
    expect(made.body.share.privacy).toBe('workspace')
    expect((await w.owner('/api/workspace/policy', 'PATCH', { defaultPrivacy: 'private' })).status).toBe(200)
  })

  it('is refused by the share API for an unknown level', async () => {
    expect((await w.owner('/api/share/recordings/pv-2026-11-10-aaaaaa', 'PUT', { privacy: 'everyone' })).status).toBe(400)
  })
})

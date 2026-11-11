/**
 * Invitations and domain join (R4-23, R4-24): an owner invites by email with a role and spaces; the token is stored
 * only as a hash, works once, for 7 days, can be revoked; the link is answered by the share request handler, accepting
 * needs the invitee signed in as the invited email (a different email is refused and the invitation stays open); with
 * no sign-in method on the server the emailed link alone is the proof. The invitation mail says plainly when mail is
 * not set up and gives a link to copy. Domain join: off, with admin approval, or instant for new creators.
 * Real app, real public share server, files in a temp folder. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { createSession } from '../src/features/share/auth-store.js'
import { listInvitations, mailInvitation } from '../src/features/workspace/invitations.js'
import { readPeople } from '../src/features/workspace/people.js'
import { world, type World } from './viewer-auth-helpers.js'

const JSON_ACCEPT = { Accept: 'application/json' }
let w: World
const as = async (email: string, name = 'Signed In'): Promise<string> => `frs_sess=${await createSession(w.dataDir, { email, name, via: 'email' }, new Date(w.clock.now))}`
const invite = async (body: Record<string, unknown>): Promise<{ token: string; id: string; link: string; mail: any }> => {
  const made = await w.owner('/api/workspace/invitations', 'POST', body)
  expect(made.status, made.text).toBe(201)
  return { token: /\/s-api\/invite\/([A-Za-z0-9_-]+)$/.exec(made.body.link)![1]!, id: made.body.invitation.id, link: made.body.link, mail: made.body.mail }
}
const open = (token: string, cookie?: string) => w.viewer(`/s-api/invite/${token}`, 'GET', undefined, cookie, JSON_ACCEPT)
const accept = (token: string, cookie?: string) => w.viewer(`/s-api/invite/${token}`, 'POST', undefined, cookie, JSON_ACCEPT)

beforeAll(async () => {
  w = await world()
}, 120_000)
afterAll(async () => { await w?.close() })

describe('the invitation lifecycle', () => {
  it('makes an invitation with a role and spaces; the token is hashed at rest; with no mail set up the answer says so and carries the link', async () => {
    const space = (await w.owner('/api/library/spaces', 'POST', { name: 'Design', visibility: 'closed', kind: 'local' })).body
    const inv = await invite({ email: 'Ana@Example.com', role: 'creator', spaces: [space.id] })
    expect(inv.mail.sent).toBe(false)
    expect(inv.mail.problem).toMatch(/Email is not set up/)
    expect(inv.mail.problem).toMatch(/copy the link/)
    expect(inv.link).toMatch(/^\/s-api\/invite\/[A-Za-z0-9_-]{32}$/)
    const file = await readFile(path.join(w.dataDir, 'workspace', 'people.json'), 'utf8')
    expect(file).not.toContain(inv.token)
    const stored = (await readPeople(w.dataDir)).invitations[0]!
    expect(stored).toMatchObject({ email: 'ana@example.com', role: 'creator', spaces: [space.id] })
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(Date.parse(stored.expiresAt) - Date.parse(stored.createdAt)).toBe(7 * 86_400_000)
    const listed = (await w.owner('/api/workspace/invitations')).body.invitations
    expect(listed[0]).toMatchObject({ email: 'ana@example.com', state: 'open' })
    expect(JSON.stringify(listed)).not.toContain('tokenHash')
  })

  it('is answered by the share request handler: it asks the invitee to sign in, and reading never accepts', async () => {
    const inv = await invite({ email: 'ben@example.com', role: 'viewer' })
    const info = await open(inv.token)
    expect(info.status).toBe(200)
    expect(info.body).toMatchObject({ email: 'ben@example.com', role: 'viewer', signIn: true, signedIn: null, canAccept: false })
    const page = await w.viewer(`/s-api/invite/${inv.token}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('ben@example.com')
    expect(page.text).toContain('data-sv-form="signin-email"')
    expect((await readPeople(w.dataDir)).people.find((p) => p.email === 'ben@example.com')).toBeUndefined()
    expect((await accept(inv.token)).status).toBe(401)
  })

  it('refuses a different signed-in email and leaves the invitation open; the invited email accepts once', async () => {
    const inv = await invite({ email: 'cy@example.com', role: 'admin' })
    const wrong = await accept(inv.token, await as('dee@example.com', 'Dee'))
    expect(wrong.status).toBe(403)
    expect(wrong.body.reason).toBe('wrong-email')
    expect((await readPeople(w.dataDir)).people.some((p) => p.email === 'dee@example.com' || p.email === 'cy@example.com')).toBe(false)
    const cookie = await as('cy@example.com', 'Cy Park')
    const page = await w.viewer(`/s-api/invite/${inv.token}`, 'GET', undefined, cookie)
    expect(page.text).toContain('data-invite-accept')
    const ok = await accept(inv.token, cookie)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ ok: true, email: 'cy@example.com', role: 'admin' })
    const cy = (await readPeople(w.dataDir)).people.find((p) => p.email === 'cy@example.com')!
    expect(cy).toMatchObject({ name: 'Cy Park', role: 'admin', via: 'invited', active: true })
    expect((await w.viewer('/s-api/admin/me', 'GET', undefined, cookie)).body.role).toBe('admin')
    const log = (await w.owner('/api/workspace/activity?action=invitation-accepted')).body.entries[0]
    expect(log).toMatchObject({ actor: 'cy@example.com', target: 'cy@example.com' })
  })

  it('works once: a second use is refused as used, even by the same signed-in person', async () => {
    const inv = await invite({ email: 'eve@example.com', role: 'viewer' })
    const cookie = await as('eve@example.com', 'Eve')
    expect((await accept(inv.token, cookie)).status).toBe(200)
    const again = await accept(inv.token, cookie)
    expect(again.status).toBe(410)
    expect(again.body.reason).toBe('used')
    const twice = await Promise.all([invite({ email: 'fay@example.com', role: 'viewer' })])
    const fay = await as('fay@example.com', 'Fay')
    const both = await Promise.all([accept(twice[0]!.token, fay), accept(twice[0]!.token, fay)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 410])
    expect((await readPeople(w.dataDir)).people.filter((p) => p.email === 'fay@example.com')).toHaveLength(1)
  })

  it('can be revoked: the link then answers revoked, and nothing is created', async () => {
    const inv = await invite({ email: 'gus@example.com', role: 'creator' })
    const revoked = await w.owner(`/api/workspace/invitations/${inv.id}`, 'DELETE')
    expect(revoked.body.state).toBe('revoked')
    const cookie = await as('gus@example.com', 'Gus')
    const r = await accept(inv.token, cookie)
    expect(r.status).toBe(410)
    expect(r.body.reason).toBe('revoked')
    expect((await open(inv.token)).body.reason).toBe('revoked')
    expect((await readPeople(w.dataDir)).people.some((p) => p.email === 'gus@example.com')).toBe(false)
    expect((await w.owner(`/api/workspace/invitations/${inv.id}`, 'DELETE')).status).toBe(200)
  })

  it('expires after 7 days', async () => {
    const inv = await invite({ email: 'hal@example.com', role: 'viewer' })
    w.clock.now += 6 * 86_400_000
    expect((await open(inv.token)).status).toBe(200)
    w.clock.now += 2 * 86_400_000
    const late = await accept(inv.token, await as('hal@example.com', 'Hal'))
    expect(late.status).toBe(410)
    expect(late.body.reason).toBe('expired')
    expect((await listInvitations(w.dataDir, new Date(w.clock.now))).find((i) => i.email === 'hal@example.com')?.state).toBe('expired')
    expect((await readPeople(w.dataDir)).people.some((p) => p.email === 'hal@example.com')).toBe(false)
    // The owner's app and the share server share one clock in real life; put the test's back.
    w.clock.now = Date.now()
  })

  it('an unknown token is a 404, and a new invitation to the same email replaces the open one', async () => {
    expect((await open('x'.repeat(32))).status).toBe(404)
    const first = await invite({ email: 'ivy@example.com', role: 'viewer' })
    const second = await invite({ email: 'ivy@example.com', role: 'creator' })
    expect((await open(first.token)).body.reason).toBe('revoked')
    expect((await accept(second.token, await as('ivy@example.com', 'Ivy'))).body.role).toBe('creator')
  })

  it('puts the invitee into the spaces it named', async () => {
    const space = (await w.owner('/api/library/spaces', 'POST', { name: 'Support', visibility: 'closed', kind: 'local' })).body
    const inv = await invite({ email: 'jo@example.com', role: 'creator', spaces: [space.id] })
    const done = await accept(inv.token, await as('jo@example.com', 'Jo'))
    expect(done.body.spaces).toEqual([space.id])
    const shown = (await w.owner('/api/workspace/spaces')).body.spaces
    expect(shown.find((s: { id: string }) => s.id === space.id).members).toContain('jo@example.com')
    const all = shown.find((s: { id: string }) => s.id === 'all')
    expect(all.allCompany).toBe(true)
    expect(all.members).toContain('jo@example.com')
  })
})

describe('the invitation mail', () => {
  it('says plainly when mail is not set up and sends nothing', async () => {
    const r = await mailInvitation(w.dataDir, { email: 'kim@example.com', role: 'viewer', expiresAt: '2026-11-17T00:00:00.000Z' }, 'https://x.test/s-api/invite/abc', 'Olive')
    expect(r.sent).toBe(false)
    expect(r.link).toBe('https://x.test/s-api/invite/abc')
    expect(r.problem).toContain('Email is not set up')
  })
})

describe('with no sign-in method on the server, the emailed link alone is the proof', () => {
  it('accepts from the link, once', async () => {
    const bare = await world({ noMail: true })
    try {
      const made = await bare.owner('/api/workspace/invitations', 'POST', { email: 'lee@example.com', role: 'creator' })
      const token = /\/s-api\/invite\/([A-Za-z0-9_-]+)$/.exec(made.body.link)![1]!
      const info = await bare.viewer(`/s-api/invite/${token}`, 'GET', undefined, undefined, JSON_ACCEPT)
      expect(info.body).toMatchObject({ signIn: false, canAccept: true })
      const ok = await bare.viewer(`/s-api/invite/${token}`, 'POST', undefined, undefined, JSON_ACCEPT)
      expect(ok.status).toBe(200)
      expect(ok.body).toMatchObject({ email: 'lee@example.com', role: 'creator' })
      expect((await bare.viewer(`/s-api/invite/${token}`, 'POST', undefined, undefined, JSON_ACCEPT)).status).toBe(410)
      const html = await bare.owner('/api/workspace/invitations', 'POST', { email: 'max@example.com', role: 'viewer' })
      const t2 = /\/s-api\/invite\/([A-Za-z0-9_-]+)$/.exec(html.body.link)![1]!
      const page = await bare.viewer(`/s-api/invite/${t2}`)
      expect(page.text).toContain('data-invite-accept')
      const posted = await bare.viewer(`/s-api/invite/${t2}`, 'POST')
      expect(posted.status).toBe(200)
      expect(posted.text).toContain('You joined')
    } finally {
      await bare.close()
    }
  })
})

describe('domain join', () => {
  it('refuses when it is off, queues a request for admin approval, and lets new creators in at once when instant', async () => {
    await w.owner('/api/workspace/policy', 'PATCH', { allowedDomains: ['acme.test'] })
    const nia = await as('nia@acme.test', 'Nia')
    const off = await w.viewer('/s-api/join', 'POST', undefined, nia, JSON_ACCEPT)
    expect(off.status).toBe(403)
    expect((await w.viewer('/s-api/join', 'GET', undefined, nia, JSON_ACCEPT)).body).toMatchObject({ mode: 'off', allowed: false })

    await w.owner('/api/workspace/policy', 'PATCH', { domainJoin: 'approval' })
    expect((await w.viewer('/s-api/join', 'POST', undefined, await as('out@elsewhere.test'), JSON_ACCEPT)).status).toBe(403)
    const asked = await w.viewer('/s-api/join', 'POST', undefined, nia, JSON_ACCEPT)
    expect(asked.body).toMatchObject({ status: 'pending' })
    expect((await w.viewer('/s-api/join', 'POST', undefined, nia, JSON_ACCEPT)).body.status).toBe('pending')
    const view = (await w.owner('/api/workspace/people')).body
    expect(view.requests).toHaveLength(1)
    expect(view.people.some((p: { email: string }) => p.email === 'nia@acme.test')).toBe(false)
    const approved = await w.owner(`/api/workspace/requests/${view.requests[0].id}/approve`, 'POST', { role: 'creator' })
    expect(approved.body).toMatchObject({ email: 'nia@acme.test', role: 'creator', via: 'domain' })
    expect((await w.viewer('/s-api/join', 'POST', undefined, nia, JSON_ACCEPT)).body.status).toBe('already')

    await w.owner('/api/workspace/policy', 'PATCH', { domainJoin: 'instant' })
    const oz = await w.viewer('/s-api/join', 'POST', undefined, await as('oz@acme.test', 'Oz'), JSON_ACCEPT)
    expect(oz.body).toMatchObject({ status: 'joined', role: 'creator' })
    expect((await readPeople(w.dataDir)).people.find((p) => p.email === 'oz@acme.test')).toMatchObject({ role: 'creator', via: 'domain' })
    expect((await w.owner('/api/workspace/activity?action=joined-by-domain')).body.entries[0].actor).toBe('oz@acme.test')

    await w.owner('/api/workspace/policy', 'PATCH', { domainJoin: 'approval' })
    const pat = await w.viewer('/s-api/join', 'POST', undefined, await as('pat@acme.test', 'Pat'), JSON_ACCEPT)
    expect(pat.body.status).toBe('pending')
    const pending = (await w.owner('/api/workspace/people')).body.requests
    expect((await w.owner(`/api/workspace/requests/${pending[0].id}/deny`, 'POST')).status).toBe(200)
    expect((await w.owner('/api/workspace/people')).body.requests).toHaveLength(0)
  })
})

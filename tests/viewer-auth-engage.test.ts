/**
 * Viewer accounts cross engage (R3-14, R4-30): a comment, reaction or reply from a signed-in viewer carries their
 * verified email and name, the owner is told by name, and the workspace's comment rules (commentsNeedEmail,
 * requirePasscode) now decide who may comment. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSession } from '../src/features/share/auth-store.js'
import { viewerIdFor } from '../src/features/engage/store.js'
import { readEvents } from '../src/features/share/store.js'
import { world, type World } from './viewer-auth-helpers.js'

const REC = 'en-2026-11-10-aaaaaa'
let w: World
let shareId: string
let ana: string
const comment = (cookie: string | undefined, text = 'Nice step') => w.viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text, atMs: 4000 }, cookie)

beforeAll(async () => {
  w = await world()
  await w.recording(REC, 'Engage tour')
  shareId = await w.share(REC, { privacy: 'link' })
  ana = `frs_sess=${await createSession(w.dataDir, { email: 'ana@example.com', name: 'Ana Lopez', via: 'oidc', provider: 'google' }, new Date(w.clock.now))}`
}, 120_000)
afterAll(async () => { await w?.close() })

describe('a signed-in viewer comments', () => {
  it('carries their verified identity into the comment, the reaction and the owner\'s notification', async () => {
    const made = await comment(ana)
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ authorName: 'Ana Lopez', authorId: viewerIdFor({ email: 'ana@example.com' }), atMs: 4000 })
    expect((await w.viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'clap', atMs: 5000 }, ana)).status).toBe(201)
    const state = (await w.owner(`/api/engage/rec/${REC}/state`)).body
    expect(state.comments[0]).toMatchObject({ text: 'Nice step', authorName: 'Ana Lopez', authorId: viewerIdFor({ email: 'ana@example.com' }) })
    expect(state.reactions[0]).toMatchObject({ kind: 'clap', authorName: 'Ana Lopez' })
    const notes = (await w.owner('/api/engage/notifications')).body
    expect(JSON.stringify(notes)).toContain('Ana Lopez commented on')
    const me = await w.viewer(`/s-api/${shareId}/engage/state`, 'GET', undefined, ana)
    expect(me.body.me).toMatchObject({ id: viewerIdFor({ email: 'ana@example.com' }), name: 'Ana Lopez', owner: false })
  })

  it('is the same person when they come back from another browser (by email), and cannot edit another\'s comment', async () => {
    const other = `frs_sess=${await createSession(w.dataDir, { email: 'bo@example.com', name: 'Bo', via: 'email' }, new Date(w.clock.now))}`
    const mine = (await comment(ana, 'Mine')).body
    expect((await w.viewer(`/s-api/${shareId}/engage/comments/${mine.id}`, 'PATCH', { text: 'Hijacked' }, other)).status).toBe(403)
    const again = `frs_sess=${await createSession(w.dataDir, { email: 'ana@example.com', name: 'Ana Lopez', via: 'email' }, new Date(w.clock.now))}`
    expect((await w.viewer(`/s-api/${shareId}/engage/comments/${mine.id}`, 'PATCH', { text: 'Mine, edited' }, again)).status).toBe(200)
  })

  it('records the verified email on view events', async () => {
    const r = await w.viewer(`/s-api/${shareId}/events`, 'POST', { type: 'view', visit: 'visit0000viewer' }, ana)
    expect(r.status).toBe(201)
    expect((await readEvents(w.app.features.library, REC)).find((e) => e.visit === 'visit0000viewer')?.email).toBe('ana@example.com')
  })
})

describe('the workspace comment rules', () => {
  it('commentsNeedEmail (on by default): an anonymous viewer cannot comment, react or reply', async () => {
    const r = await comment(undefined)
    expect(r.status).toBe(401)
    expect(r.body).toMatchObject({ signIn: true })
    expect((await w.viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'clap', atMs: 1 })).status).toBe(401)
    expect((await w.viewer(`/s-api/${shareId}/engage/replies`, 'POST', undefined)).status).toBe(401)
    // Reading is still open.
    expect((await w.viewer(`/s-api/${shareId}/engage/state`)).status).toBe(200)
  })

  it('draws the page with the sign-in prompt for them, and the account line for a signed-in viewer', async () => {
    const anon = (await w.viewer(`/v/${shareId}`)).text
    expect(anon).toContain('data-sv-signin-note')
    expect(anon).toContain(`href="/?return=${encodeURIComponent(`/v/${shareId}`)}"`)
    const signed = (await w.viewer(`/v/${shareId}`, 'GET', undefined, ana)).text
    expect(signed).toContain('Signed in as ana@example.com')
    expect(signed).toContain('data-sv-signout')
    expect(signed).not.toContain('Sign in</a> to comment')
  })

  it('switched off, an anonymous viewer comments as a guest again', async () => {
    expect((await w.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })).status).toBe(200)
    const r = await comment(undefined, 'As a guest')
    expect(r.status).toBe(201)
    expect(r.body.authorName).toBe('Guest')
    expect((await w.viewer(`/v/${shareId}`)).text).not.toContain('data-sv-signin-note')
    expect((await w.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: true })).status).toBe(200)
  })

  it('requirePasscode: only a signed-in viewer comments, even with commentsNeedEmail off', async () => {
    expect((await w.owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false, requirePasscode: true })).status).toBe(200)
    // An open link is closed by a required passcode; use a people share the viewer is named on.
    const id = await w.share(REC, { privacy: 'people', people: ['ana@example.com'] })
    shareId = id
    expect((await comment(ana, 'Signed in')).status).toBe(201)
    expect((await w.owner('/api/workspace/policy', 'PATCH', { requirePasscode: false })).status).toBe(200)
  })

  it('with no sign-in method set up, the email a viewer gave at the gate counts', async () => {
    shareId = await w.share(REC, { privacy: 'link', requireEmail: 'require' })
    const id = await w.viewer(`/s-api/${shareId}/identify`, 'POST', { email: 'given@example.com' })
    const given = String(id.headers['set-cookie']).split(';')[0]!
    expect((await comment(given, 'From the gate')).status).toBe(201)
    expect((await comment(undefined)).status).toBe(403)
  })
})

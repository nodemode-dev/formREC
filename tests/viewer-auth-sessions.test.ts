/**
 * Viewer sessions (R3-14, R4-30): hashed at rest, a 30-day sliding expiry, sign out from the viewer's side, and the
 * owner's list with sign out per viewer or per email (Settings, Viewer sign-in). Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createSession, findSession, listSessions } from '../src/features/share/auth-store.js'
import { viewerFrom } from '../src/features/share/viewer-auth.js'
import { cookieOf, world, type World } from './viewer-auth-helpers.js'

let w: World
let shareId: string
const DAY = 86_400_000
const sha = (v: string): string => createHash('sha256').update(v).digest('hex')
const at = (ms: number): Date => new Date(ms)

beforeAll(async () => {
  w = await world()
  await w.recording('sess-2026-11-10-aaaaaa', 'Session tour')
  shareId = await w.share('sess-2026-11-10-aaaaaa', { privacy: 'workspace' })
  await w.owner('/api/workspace/people', 'POST', { name: 'Ana Lopez', email: 'ana@example.com' })
}, 120_000)
afterAll(async () => { await w?.close() })

describe('sessions in the store', () => {
  it('keeps only a hash of the cookie id, in a private folder', async () => {
    const id = await createSession(w.dataDir, { email: 'ana@example.com', name: 'Ana', via: 'email' }, at(w.clock.now))
    const dir = path.join(w.dataDir, 'share', 'sessions')
    const files = await readdir(dir)
    expect(files).toContain(`${sha(id)}.json`)
    for (const f of files) {
      expect(f).not.toContain(id)
      expect(await readFile(path.join(dir, f), 'utf8')).not.toContain(id)
      expect((await stat(path.join(dir, f))).mode & 0o777).toBe(0o600)
    }
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })

  it('expires 30 days after the last visit, and a visit slides the expiry', async () => {
    const t0 = w.clock.now
    const id = await createSession(w.dataDir, { email: 'slide@example.com', name: 'Slide', via: 'email' }, at(t0))
    expect((await findSession(w.dataDir, id, at(t0 + 29 * DAY)))?.email).toBe('slide@example.com')
    // The visit on day 29 moved the expiry to day 59, so day 58 is still signed in (and that visit moves it to day 88).
    expect((await findSession(w.dataDir, id, at(t0 + 58 * DAY)))?.email).toBe('slide@example.com')
    expect((await findSession(w.dataDir, id, at(t0 + 58 * DAY + 31 * DAY)))).toBeUndefined()
    const idle = await createSession(w.dataDir, { email: 'idle@example.com', name: 'Idle', via: 'email' }, at(t0))
    expect(await findSession(w.dataDir, idle, at(t0 + 31 * DAY))).toBeUndefined()
    // An expired session's file is gone.
    expect(await readdir(path.join(w.dataDir, 'share', 'sessions'))).not.toContain(`${sha(idle)}.json`)
    expect(await findSession(w.dataDir, 'not-a-real-id', at(t0))).toBeUndefined()
  })

  it('does not rewrite a session on every request', async () => {
    const t0 = w.clock.now
    const id = await createSession(w.dataDir, { email: 'once@example.com', name: 'Once', via: 'email' }, at(t0))
    const file = path.join(w.dataDir, 'share', 'sessions', `${sha(id)}.json`)
    const first = await readFile(file, 'utf8')
    await findSession(w.dataDir, id, at(t0 + 10 * 60_000))
    expect(await readFile(file, 'utf8')).toBe(first)
  })
})

describe('viewerFrom', () => {
  it('answers who is signed in on a request: email, name, how, provider, when verified', async () => {
    const id = await createSession(w.dataDir, { email: 'who@example.com', name: 'Who Am', via: 'oidc', provider: 'google' }, at(w.clock.now))
    const deps = { dataDir: w.dataDir, now: () => at(w.clock.now) }
    expect(await viewerFrom(deps, { headers: { cookie: `a=b; frs_sess=${id}` } })).toEqual({
      email: 'who@example.com', name: 'Who Am', via: 'oidc', provider: 'google', verifiedAt: at(w.clock.now).toISOString(),
    })
    expect(await viewerFrom(deps, { headers: {} })).toBeUndefined()
    expect(await viewerFrom(deps, { headers: { cookie: 'frs_sess=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } })).toBeUndefined()
  })
})

describe('sign out and revocation over HTTP', () => {
  it('signs a viewer out from their own browser (same origin only) and the cookie stops working', async () => {
    const id = await createSession(w.dataDir, { email: 'ana@example.com', name: 'Ana', via: 'email' }, at(w.clock.now))
    const cookie = `frs_sess=${id}`
    expect((await w.viewer(`/v/${shareId}`, 'GET', undefined, cookie)).text).toContain('data-sv-title>Session tour')
    expect((await w.viewer('/s-api/auth/signout', 'POST', {}, cookie, { Origin: 'https://evil.example' })).status).toBe(403)
    const out = await w.viewer('/s-api/auth/signout', 'POST', {}, cookie)
    expect(out.status).toBe(200)
    expect(String(out.headers['set-cookie'])).toContain('frs_sess=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax')
    expect(cookieOf(out, 'frs_sess')).toBe('')
    expect((await w.viewer(`/v/${shareId}`, 'GET', undefined, cookie)).text).toContain('data-sv-gate="workspace"')
    expect((await w.viewer('/s-api/auth/me', 'GET', undefined, cookie)).body.viewer).toBeNull()
  })

  it('lists signed-in viewers for the owner and signs one out, or every session of an email', async () => {
    const a = await createSession(w.dataDir, { email: 'ana@example.com', name: 'Ana Lopez', via: 'email' }, at(w.clock.now))
    const a2 = await createSession(w.dataDir, { email: 'ana@example.com', name: 'Ana Lopez', via: 'oidc', provider: 'google' }, at(w.clock.now))
    const b = await createSession(w.dataDir, { email: 'bo@example.com', name: 'Bo', via: 'email' }, at(w.clock.now))
    expect((await w.owner('/api/share/viewers', 'GET')).status).toBe(200)
    // The viewers list is the owner's: the share server has no such route.
    expect((await w.viewer('/api/share/viewers')).status).toBe(404)
    const list = await w.owner('/api/share/viewers')
    expect(list.text).not.toContain(a)
    const mine = list.body.viewers.filter((v: { email: string }) => v.email === 'ana@example.com')
    expect(mine.length).toBeGreaterThanOrEqual(2)
    expect(mine.map((v: { name: string }) => v.name)).toContain('Ana Lopez')
    expect(mine[0].ref).toMatch(/^[0-9a-f]{16}$/)
    const one = list.body.viewers.find((v: { email: string }) => v.email === 'bo@example.com')
    expect((await w.owner(`/api/share/viewers/${one.ref}`, 'DELETE')).body.signedOut).toBe(1)
    expect(await findSession(w.dataDir, b, at(w.clock.now))).toBeUndefined()
    expect((await w.viewer(`/v/${shareId}`, 'GET', undefined, `frs_sess=${a}`)).text).toContain('data-sv-title>Session tour')
    const gone = await w.owner('/api/share/viewers?email=ana@example.com', 'DELETE')
    expect(gone.body.signedOut).toBeGreaterThanOrEqual(2)
    expect(await findSession(w.dataDir, a, at(w.clock.now))).toBeUndefined()
    expect(await findSession(w.dataDir, a2, at(w.clock.now))).toBeUndefined()
    expect((await w.viewer(`/v/${shareId}`, 'GET', undefined, `frs_sess=${a}`)).text).toContain('data-sv-gate="workspace"')
    expect((await w.owner('/api/share/viewers', 'DELETE')).status).toBe(400)
    expect((await listSessions(w.dataDir, at(w.clock.now))).some((s) => s.email === 'bo@example.com')).toBe(false)
  })
})

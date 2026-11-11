/**
 * Viewer sign-in on the relay (relay x viewer-auth x mail): the owner's share/auth.json (provider secrets included)
 * and mail settings reach the relay in the signed workspace push, sessions and email links stay in the relay's own
 * data folder, and an email link on the relay is mailed by the relay. A fake OpenID Connect provider answers the
 * sign-in; a local SMTP server (tests/mail-helpers.ts startSmtp) receives the relay's mail. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'
import { find, parseMime, startSmtp, type SmtpServer } from './mail-helpers.js'
import { fakeProvider, type FakeProvider } from './viewer-auth-helpers.js'

const ID = 'rsi-tour-2026-11-10-aaaaaa'
let r: TestRelay
let t: TestApp
let p: FakeProvider
let smtp: SmtpServer
let shareId = ''
const viewer = (path_: string, method = 'GET', body?: unknown, cookie?: string): Promise<Reply> => request(`${r.base}${path_}`, method, body, cookie ? { Cookie: cookie } : {})
const cookieOf = (x: Reply, name: string): string => (x.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`)) ?? ''
const local = (location: string): string => location.replace(/^https?:\/\/[^/]+/, '')

beforeAll(async () => {
  p = await fakeProvider()
  smtp = await startSmtp({ mode: 'plain', authMethods: ['PLAIN', 'LOGIN'], user: 'owner@example.com', password: 'pw' })
  r = await startTestRelay()
  t = await startTestApp()
  await makeRecording(t, ID, 'Sign-in tour')
  await connect(t, r)
  expect((await t.owner('/api/share/auth', 'PUT', {
    email: { enabled: true },
    providers: [{ id: 'fake', kind: 'oidc', name: 'Fake ID', issuer: p.issuer, clientId: p.clientId, clientSecret: p.clientSecret }],
  })).status).toBe(200)
  expect((await t.owner('/api/mail/settings', 'PUT', { provider: 'smtp', from: 'Owner <owner@example.com>', smtp: { host: '127.0.0.1', port: smtp.port, security: 'none', user: 'owner@example.com', password: 'pw' } })).body.configured).toBe(true)
  const made = await t.owner(`/api/share/recordings/${ID}`, 'PUT', { privacy: 'people', people: ['ana@example.com'], listed: true })
  shareId = made.body.share.shareId
  expect((await t.owner(`/api/relay/recordings/${ID}`, 'PUT')).status).toBe(200)
  expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
}, 120_000)
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
  await p?.close()
  await smtp?.close()
})

describe('the settings reach the relay', () => {
  it('writes share/auth.json with the secret (0600) and the mail settings on the relay, and offers both on the gate', async () => {
    const file = path.join(r.dataDir, 'share', 'auth.json')
    expect(JSON.parse(await readFile(file, 'utf8')).providers[0]).toMatchObject({ id: 'fake', clientSecret: p.clientSecret })
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(path.join(r.dataDir, 'mail', 'settings.json'), 'utf8')).provider).toBe('smtp')
    const gate = await viewer(`/v/${shareId}`)
    expect(gate.text).toContain('data-sv-provider="fake"')
    expect(gate.text).toContain('data-sv-form="signin-email"')
  })
})

describe('signing in on the relay', () => {
  it('signs a person in through the OpenID Connect provider; the session lives in the relay data folder only', async () => {
    const start = await viewer(`/s-api/auth/oidc/fake/start?return=${encodeURIComponent(`/v/${shareId}`)}`)
    expect(start.status).toBe(302)
    expect(new URL(start.headers.location!).searchParams.get('redirect_uri')).toBe(`${r.base}/s-api/auth/oidc/fake/callback`)
    const back = p.authorize(start.headers.location!, 'ana@example.com')
    const done = await viewer(local(back), 'GET', undefined, cookieOf(start, 'frs_oidc'))
    expect(done.status).toBe(302)
    const session = cookieOf(done, 'frs_sess')
    expect(session).not.toBe('')
    expect((await viewer(`/v/${shareId}`, 'GET', undefined, session)).text).toContain('Sign-in tour')
    expect((await readdir(path.join(r.dataDir, 'share', 'sessions'))).length).toBe(1)
    expect(await readdir(path.join(t.dataDir, 'share', 'sessions')).catch(() => [])).toEqual([])
    // The front page shows this viewer their own share, and shows a stranger none of it.
    const mine = await viewer('/', 'GET', undefined, session)
    expect(mine.text).toContain(`data-sv-listed="${shareId}"`)
    expect((await viewer('/')).text).not.toContain(shareId)
  })

  it('mails an email link from the relay, through the mail the owner pushed, and the link signs in on the relay', async () => {
    const before = smtp.messages.length
    const asked = await viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com', return: `/v/${shareId}` })
    expect(asked.status).toBe(200)
    const got = smtp.messages.slice(before)
    expect(got.map((m) => m.to.join())).toEqual(['ana@example.com'])
    expect(got[0]!.auth).toMatchObject({ user: 'owner@example.com' })
    expect(got[0]!.raw).toContain('From: Owner <owner@example.com>')
    const text = find(parseMime(got[0]!.raw), 'text/plain')!.body.toString('utf8')
    const link = /\/s-api\/auth\/magic\/([A-Za-z0-9_-]{43})/.exec(text)
    expect(link).not.toBeNull()
    expect(text).toContain(`${r.base}/s-api/auth/magic/`)
    const used = await viewer(`/s-api/auth/magic/${link![1]}`)
    expect(used.status).toBe(302)
    expect(cookieOf(used, 'frs_sess')).not.toBe('')
    // A stranger gets the same answer and no mail.
    const stranger = await viewer('/s-api/auth/email', 'POST', { email: 'zed@nowhere.org', return: `/v/${shareId}` })
    expect(stranger.body).toEqual(asked.body)
    expect(smtp.messages.length).toBe(before + 1)
  })

  it('stops offering the email link when the owner removes mail, and drops a provider the owner removes', async () => {
    await t.owner('/api/mail/settings', 'PUT', { provider: 'none' })
    await t.owner('/api/share/auth', 'PUT', { email: { enabled: true }, providers: [] })
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
    const gate = await viewer(`/v/${shareId}`)
    expect(gate.text).not.toContain('data-sv-provider="fake"')
    expect(gate.text).not.toContain('data-sv-form="signin-email"')
    const before = smtp.messages.length
    const asked = await viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com' })
    expect(asked.status).toBeGreaterThanOrEqual(400)
    expect(smtp.messages.length).toBe(before)
  })
})

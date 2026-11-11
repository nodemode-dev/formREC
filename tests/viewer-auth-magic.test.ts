/**
 * Email sign-in links (R3-14, R4-30): a link is mailed only to an address that could open something here, works once,
 * lives 15 minutes, is stored hashed, starts an HttpOnly Secure SameSite=Lax session and lands on the page. A stub
 * stands in for src/mail (the seam takes any sender); the not-set-up answer and the one-time-code fallback are checked.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { cookieOf, world, type World } from './viewer-auth-helpers.js'

let w: World
let shareId: string
const sha = (v: string): string => createHash('sha256').update(v).digest('hex')
const tokenOf = (text: string): string => /\/s-api\/auth\/magic\/([A-Za-z0-9_-]{43})/.exec(text)![1]!
const post = (email: string, ret?: string) => w.viewer('/s-api/auth/email', 'POST', { email, return: ret })

beforeAll(async () => {
  w = await world()
  await w.recording('magic-2026-11-10-aaaaaa', 'Magic tour')
  shareId = await w.share('magic-2026-11-10-aaaaaa', { privacy: 'people', people: ['ana@example.com'] })
}, 120_000)
afterAll(async () => { await w?.close() })

describe('email magic link', () => {
  it('mails a link only to an address that may watch something here, with the same answer for everyone', async () => {
    const yes = await post('ana@example.com', `/v/${shareId}`)
    const no = await post('zed@nowhere.org', `/v/${shareId}`)
    expect(yes.status).toBe(200)
    expect(no.body).toEqual(yes.body)
    expect(w.sent).toHaveLength(1)
    const mail = w.sent[0]!.message
    expect(mail.to).toEqual(['ana@example.com'])
    expect(mail.text).toContain(`${w.origin}/s-api/auth/magic/`)
    expect(mail.text).toContain('15 minutes')
  })

  it('stores the token only as a hash', async () => {
    const token = tokenOf(w.sent[0]!.message.text)
    const files = await readdir(path.join(w.dataDir, 'share', 'magic'))
    expect(files).toContain(`${sha(token)}.json`)
    for (const f of files) expect(await readFile(path.join(w.dataDir, 'share', 'magic', f), 'utf8')).not.toContain(token)
  })

  it('starts a session once, lands on the page, and the page opens with it', async () => {
    const token = tokenOf(w.sent[0]!.message.text)
    const used = await w.viewer(`/s-api/auth/magic/${token}`)
    expect(used.status).toBe(302)
    expect(used.headers.location).toBe(`/v/${shareId}`)
    expect(String(used.headers['set-cookie'])).toMatch(/frs_sess=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax/)
    const session = cookieOf(used, 'frs_sess')
    const stored = await readdir(path.join(w.dataDir, 'share', 'sessions'))
    expect(stored).toContain(`${sha(session.slice('frs_sess='.length))}.json`)
    expect((await w.viewer(`/v/${shareId}`)).text).toContain('data-sv-gate="people"')
    const page = await w.viewer(`/v/${shareId}`, 'GET', undefined, session)
    expect(page.text).toContain('data-sv-title>Magic tour')
    expect((await w.viewer(`/s-api/${shareId}/media/video`, 'GET', undefined, session)).status).toBe(200)
    // The second use of the same link is refused, and starts nothing.
    const again = await w.viewer(`/s-api/auth/magic/${token}`)
    expect(again.status).toBe(410)
    expect(again.headers['set-cookie']).toBeUndefined()
  })

  it('expires after 15 minutes', async () => {
    await post('ana@example.com', `/v/${shareId}`)
    const token = tokenOf(w.sent.at(-1)!.message.text)
    w.clock.now += 16 * 60_000
    expect((await w.viewer(`/s-api/auth/magic/${token}`)).status).toBe(410)
    await post('ana@example.com')
    const fresh = tokenOf(w.sent.at(-1)!.message.text)
    w.clock.now += 14 * 60_000
    expect((await w.viewer(`/s-api/auth/magic/${fresh}`)).status).toBe(302)
  })

  it('refuses a token that is not one of ours and a return that leaves this server', async () => {
    expect((await w.viewer('/s-api/auth/magic/not-a-token')).status).toBe(410)
    await post('ana@example.com', 'https://evil.example/steal')
    const used = await w.viewer(`/s-api/auth/magic/${tokenOf(w.sent.at(-1)!.message.text)}`)
    expect(used.headers.location).toBe('/')
  })

  it('refuses a cross-site POST and rate limits one address', async () => {
    expect((await w.viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com' }, undefined, { Origin: 'https://evil.example' })).status).toBe(403)
    const statuses: number[] = []
    for (let i = 0; i < 5; i++) statuses.push((await post('rate@example.com')).status)
    expect(statuses).toContain(429)
  })
})

describe('mail not set up', () => {
  it('answers "email sign-in is not set up" and shows the code form instead', async () => {
    w.mail.ready = false
    const r = await post('ana@example.com')
    expect(r.status).toBe(503)
    expect(r.body.error).toBe('email sign-in is not set up')
    const gate = await w.viewer(`/v/${shareId}`)
    expect(gate.text).toContain('data-sv-form="people-start"')
    expect(gate.text).not.toContain('data-sv-form="signin-email"')
    // One-time codes are made, and the owner reads them.
    expect((await w.viewer('/s-api/verify/start', 'POST', { shareId, email: 'ana@example.com' })).status).toBe(200)
    const code = w.access.pending(shareId)
    w.mail.ready = true
    expect(code).toHaveLength(1)
    expect(code[0]!.code).toMatch(/^\d{6}$/)
  })

  it('answers the same when src/mail is not on the build at all', async () => {
    const bare = await world({ noMail: true })
    try {
      const sender = await bare.viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com' })
      expect(sender.status).toBe(503)
      expect(sender.body.error).toBe('email sign-in is not set up')
    } finally {
      await bare.close()
    }
  })

  it('stops handing out codes once the email link is available', async () => {
    w.clock.now += 20 * 60_000
    expect(w.access.pending(shareId)).toHaveLength(0)
    expect((await w.viewer('/s-api/verify/start', 'POST', { shareId, email: 'ana@example.com' })).status).toBe(200)
    expect(w.access.pending(shareId)).toHaveLength(0)
    expect((await w.viewer(`/v/${shareId}`)).text).toContain('data-sv-form="signin-email"')
  })
})

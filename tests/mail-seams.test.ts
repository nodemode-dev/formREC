/**
 * The two places that reach src/mail from other features use its real types and status shape, with nothing guessed:
 * meetings' recap seam (mailSeam) and viewer sign-in's real mailer (an email link). Both run against the real module
 * and a local SMTP server (tests/mail-helpers.ts startSmtp): nothing configured says why in src/mail's own words,
 * configured sends the message through SMTP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mailSeam } from '../src/features/meetings/recap.js'
import { mailStatus } from '../src/mail/index.js'
import { find, parseMime, startSmtp, type SmtpServer } from './mail-helpers.js'
import { world, type World } from './viewer-auth-helpers.js'

let smtp: SmtpServer
let w: World
let shareId: string

const smtpSettings = (port: number) => ({ provider: 'smtp', from: 'Owner <owner@example.com>', smtp: { host: '127.0.0.1', port, security: 'none', user: 'owner@example.com', password: 'pw' } })

beforeAll(async () => {
  smtp = await startSmtp({ mode: 'plain', authMethods: ['PLAIN', 'LOGIN'], user: 'owner@example.com', password: 'pw' })
  w = await world({ realMail: true })
  await w.recording('seams-2026-11-10-aaaaaa', 'Seams tour')
  shareId = await w.share('seams-2026-11-10-aaaaaa', { privacy: 'people', people: ['ana@example.com'] })
}, 120_000)
afterAll(async () => {
  await w?.close()
  await smtp?.close()
})

describe('the mail seams use src/mail as it is', () => {
  it('say what is missing, in src/mail\'s words, while mail is not set up', async () => {
    const status = await mailStatus(w.dataDir)
    expect(status.configured).toBe(false)
    const seam = await mailSeam(w.dataDir)
    expect(seam.ok).toBe(false)
    if (!seam.ok) expect(seam.reason).toContain(status.problem ?? 'Settings')
    // Viewer sign-in offers no email link, and the form answers that it is not set up.
    const asked = await w.viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com' })
    expect(asked.status).toBeGreaterThanOrEqual(400)
    expect(smtp.messages).toHaveLength(0)
  })

  it('send through the real module once it is set up: the recap seam, then an email link', async () => {
    expect((await w.owner('/api/mail/settings', 'PUT', smtpSettings(smtp.port))).body.configured).toBe(true)

    const seam = await mailSeam(w.dataDir)
    expect(seam.ok).toBe(true)
    if (!seam.ok) return
    const sent = await seam.send({ to: ['team@example.com'], subject: 'Recap: Standup', text: 'Notes here' })
    expect(sent.via).toBe('smtp')
    expect(smtp.messages.map((m) => m.to.join())).toEqual(['team@example.com'])
    expect(smtp.messages[0]!.raw).toContain('Subject: Recap: Standup')

    const asked = await w.viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com', return: `/v/${shareId}` })
    expect(asked.status).toBe(200)
    const link = smtp.messages.find((m) => m.to.join() === 'ana@example.com')
    expect(link).toBeDefined()
    expect(find(parseMime(link!.raw), 'text/plain')!.body.toString('utf8')).toContain(`${w.origin}/s-api/auth/magic/`)
    expect(link!.auth).toMatchObject({ user: 'owner@example.com' })
    // A stranger gets the same answer and no mail.
    const before = smtp.messages.length
    const stranger = await w.viewer('/s-api/auth/email', 'POST', { email: 'zed@nowhere.org', return: `/v/${shareId}` })
    expect(stranger.body).toEqual(asked.body)
    expect(smtp.messages).toHaveLength(before)
  })
})

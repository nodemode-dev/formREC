/**
 * Mail crossed with the features that send it, in a real app (createApp), with a real SMTP server on node:net:
 *   mail x share   a 'people' share is made -> each person gets the invitation with the share's animated GIF inline
 *                  (Content-ID, linked to the share page, width and height set); people added later get theirs once
 *   mail x share   a viewer asks for a one-time code on the share page -> the code is emailed to the viewer, and works
 *   mail x engage  a viewer's comment -> the owner is emailed the notification
 *   mail x integrations  webhooks still get the same events (an option, not the way)
 * The GIF is made by the share feature's own FFmpeg step from a real recording.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import https from 'node:https'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { engageStore } from '../src/features/engage/index.js'
import { addComment } from '../src/features/engage/handlers.js'
import { addWebhook } from '../src/features/integrations/connections.js'
import { hasFfmpeg } from '../src/features/share/media.js'
import { appendEvent } from '../src/features/share/store.js'
import { gifSize } from '../src/mail/templates.js'
import { fakeHttp, find, parseMime, startSmtp, type FakeHttp, type MimePart, type SmtpServer } from './mail-helpers.js'
import { tempDir } from './helpers.js'

const run = promisify(execFile)
const TOKEN = 'x'.repeat(40)
const REC = 'mail-take-2026-11-10'
const ffmpeg = await hasFfmpeg()
let app: App
let base: string
let shareBase: string
let smtp: SmtpServer
let hook: FakeHttp

const owner = async (p: string, method = 'GET', body?: unknown) => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
}

function viewer(p: string, body: unknown): Promise<{ status: number; body: any }> {
  const u = new URL(`${shareBase}${p}`)
  const payload = Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method: 'POST', rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', Origin: u.origin, 'Content-Length': payload.length } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const mailTo = (address: string) => smtp.messages.filter((m) => m.to.includes(address))
const textOf = (part: MimePart) => find(part, 'text/plain')!.body.toString('utf8')
const htmlOf = (part: MimePart) => find(part, 'text/html')!.body.toString('utf8')

beforeAll(async () => {
  smtp = await startSmtp({ mode: 'plain', authMethods: ['PLAIN'], user: 'owner@example.com', password: 'pw' })
  hook = await fakeHttp()
  hook.on('POST /hook', () => ({ status: 204 }))
  app = createApp({ dataDir: await tempDir('formrec-mail-cross-'), token: TOKEN, webDir: path.resolve('dist/web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const dir = await app.features.library.prepare(REC)
  if (ffmpeg) await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=10', '-c:v', 'libvpx', '-b:v', '300k', path.join(dir, 'video.webm')])
  await app.features.library.save({ formrec: 1, id: REC, title: 'Checkout walkthrough', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 3000, chapters: [] })
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.body.listener.port}`
  await addWebhook(app.features.dataDir, { label: 'All', url: `${hook.base}/hook`, events: ['notification', 'code'] })
  await engageStore(app.features).setSettings({ ownerEmail: 'owner@example.com' })
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
  await smtp.close()
  await hook.close()
})

describe('without mail set up', () => {
  it('sends nothing, and the viewer is told the person who shared has the code', async () => {
    const made = await owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'people', people: ['early@example.com'] })
    expect(made.status).toBe(200)
    const asked = await viewer('/s-api/verify/start', { shareId: made.body.share.shareId, email: 'early@example.com' })
    expect(asked.body.note).toMatch(/person who shared it now has a code/)
    await expect.poll(() => hook.hits.filter((h) => h.url === '/hook').length, { timeout: 5000 }).toBeGreaterThanOrEqual(1)
    expect(smtp.messages).toHaveLength(0)
  })
})

describe.skipIf(!ffmpeg)('with mail set up', () => {
  let shareId: string
  let link: string

  it('emails the invitation of a people share with the animated GIF inline, linked to the page', async () => {
    const set = await owner('/api/mail/settings', 'PUT', { provider: 'smtp', from: 'Owner <owner@example.com>', smtp: { host: '127.0.0.1', port: smtp.port, security: 'none', user: 'owner@example.com', password: 'pw' } })
    expect(set.body.configured).toBe(true)
    const made = await owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'people', people: ['ana@example.com', 'bo@example.com'], message: 'Please look at the total on step two.' })
    expect(made.status).toBe(200)
    shareId = made.body.share.shareId
    link = made.body.links[0]
    expect(link).toMatch(new RegExp(`^https://[^/]+:${new URL(shareBase).port}/v/${shareId}$`))

    await expect.poll(() => mailTo('ana@example.com').length + mailTo('bo@example.com').length, { timeout: 60_000, interval: 200 }).toBe(2)
    const got = mailTo('ana@example.com')[0]!
    expect(got.to).toEqual(['ana@example.com'])
    const mime = parseMime(got.raw)
    expect(mime.headers['from']).toBe('Owner <owner@example.com>')
    expect(mime.headers['subject']).toBe('"Checkout walkthrough" was shared with you')
    expect(mime.type).toBe('multipart/alternative')

    // The GIF is attached inline by Content-ID, and the html shows it as a picture that links to the share page.
    const related = mime.parts.find((p) => p.type === 'multipart/related')!
    const gif = related.parts.find((p) => p.type === 'image/gif')!
    const cid = /^<(.+)>$/.exec(gif.headers['content-id']!)![1]!
    expect(gif.headers['content-disposition']).toMatch(/^inline;/)
    expect(gif.body.subarray(0, 6).toString('latin1')).toBe('GIF89a')
    const size = gifSize(gif.body)!
    expect(size.width).toBe(480)
    const html = htmlOf(mime)
    expect(html).toContain(`<a href="${link}" target="_blank" style="text-decoration:none"><img src="cid:${cid}" width="${size.width}" height="${size.height}"`)
    expect(html).toContain('Please look at the total on step two.')
    // Table layout; the only picture is the inline one; nothing remote.
    expect(html).toContain('role="presentation"')
    expect([...html.matchAll(/<img [^>]*src="([^"]+)"/g)].map((m) => m[1])).toEqual([`cid:${cid}`])
    expect(html).not.toMatch(/src="https?:/)
    // The plain text alternative has the link too.
    expect(textOf(mime)).toContain(link)
    expect(textOf(mime)).toContain('Please look at the total on step two.')
  })

  it('invites a person once, and only the people added later when the share changes', async () => {
    const before = smtp.messages.length
    await owner(`/api/share/recordings/${REC}`, 'PUT', { people: ['ana@example.com', 'bo@example.com', 'cy@example.com'] })
    await expect.poll(() => mailTo('cy@example.com').length, { timeout: 30_000, interval: 200 }).toBe(1)
    await new Promise((r) => setTimeout(r, 500))
    expect(smtp.messages.slice(before).map((m) => m.to.join())).toEqual(['cy@example.com'])
    // The recent list in Settings has them.
    const status = await owner('/api/mail')
    expect(status.body.recent.filter((r: { subject: string }) => r.subject.includes('was shared with you')).length).toBeGreaterThanOrEqual(3)
  })

  it('emails the one-time code to the viewer, who can use it; a stranger gets nothing', async () => {
    // With mail set up, viewers sign in by an emailed link; one-time codes are what remains when the owner turns that off.
    expect((await owner('/api/share/auth', 'PUT', { email: { enabled: false } })).status).toBe(200)
    const before = smtp.messages.length
    const asked = await viewer('/s-api/verify/start', { shareId, email: 'ana@example.com' })
    expect(asked.status).toBe(200)
    expect(asked.body.note).toBe('If this email may watch, a code was just sent to it.')
    await expect.poll(() => mailTo('ana@example.com').length, { timeout: 10_000, interval: 100 }).toBe(2)
    const mail = mailTo('ana@example.com')[1]!
    const mime = parseMime(mail.raw)
    expect(mime.headers['subject']).toBe('Your code to watch "Checkout walkthrough"')
    const code = /\b(\d{6})\b/.exec(textOf(mime))![1]!
    expect(htmlOf(mime)).toContain(code)
    expect(htmlOf(mime)).toContain('letter-spacing')
    const owners = await owner(`/api/share/recordings/${REC}/codes`)
    expect(owners.body.codes.find((c: { email: string }) => c.email === 'ana@example.com')).toMatchObject({ code })
    const wrong = await viewer('/s-api/verify/finish', { email: 'ana@example.com', code: code === '000000' ? '000001' : '000000' })
    expect(wrong.status).toBe(401)
    expect((await viewer('/s-api/verify/finish', { email: 'ana@example.com', code })).status).toBe(200)

    // Someone who is not on the list: the same answer, and no email.
    const stranger = await viewer('/s-api/verify/start', { shareId, email: 'stranger@example.com' })
    expect(stranger.body.note).toBe(asked.body.note)
    await new Promise((r) => setTimeout(r, 500))
    expect(mailTo('stranger@example.com')).toHaveLength(0)
    expect(smtp.messages.length).toBe(before + 1)
    // The webhook is still told (an option, not the way).
    expect(hook.hits.filter((h) => h.headers['x-formrec-event'] === 'code').length).toBeGreaterThanOrEqual(2)
  })

  it('emails the owner the first time a viewer watches, once', async () => {
    const before = mailTo('owner@example.com').length
    const at = () => new Date().toISOString()
    await appendEvent(app.features.library, REC, { type: 'view', atMs: 0, visit: 'visit-first-view', ts: at(), shareId, email: 'ana@example.com' })
    await owner('/api/engage/notifications')
    await expect.poll(() => mailTo('owner@example.com').length, { timeout: 10_000, interval: 100 }).toBeGreaterThan(before)
    const mail = mailTo('owner@example.com').at(-1)!
    expect(textOf(parseMime(mail.raw))).toContain('ana@example.com')
    const after = mailTo('owner@example.com').length
    await appendEvent(app.features.library, REC, { type: 'view', atMs: 0, visit: 'visit-second-view', ts: at(), shareId, email: 'ana@example.com' })
    await owner('/api/engage/notifications')
    await new Promise((r) => setTimeout(r, 400))
    expect(mailTo('owner@example.com').length).toBe(after)
  })

  it('emails the owner when a viewer comments', async () => {
    const before = mailTo('owner@example.com').length
    await addComment(engageStore(app.features), { id: 'v-ana', name: 'Ana', email: 'ana@example.com', owner: false }, REC, { text: 'The total is wrong here', atMs: 4000 })
    await expect.poll(() => mailTo('owner@example.com').length, { timeout: 10_000, interval: 100 }).toBeGreaterThan(before)
    const mail = mailTo('owner@example.com').at(-1)!
    const mime = parseMime(mail.raw)
    expect(mime.headers['subject']).toMatch(/comment/i)
    expect(textOf(mime)).toContain('The total is wrong here')
    const html = htmlOf(mime)
    expect(html).toContain('The total is wrong here')
    expect(html).toContain('Open in FormRec')
    expect(html).toContain(`href="${link}"`)
  })
})

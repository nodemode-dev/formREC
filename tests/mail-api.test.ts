/**
 * Gmail and Outlook (Microsoft Graph) sending, the OAuth authorization code flow with PKCE and a loopback redirect, and
 * the /api/mail routes, against local fake HTTP servers that check the request shapes Google and Microsoft document
 * (base URLs replaced through FORMREC_MAIL_* variables), plus the formrec_mail_test MCP tool.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApp, type App } from '../src/app.js'
import { feature } from '../src/features/mail/index.js'
import { Library } from '../src/store/library.js'
import { loadTls } from '../src/guests/tls.js'
import { sendMail } from '../src/mail/index.js'
import { parseMime, startSmtp, fakeHttp, type FakeHttp, type SmtpServer } from './mail-helpers.js'
import { tempDir } from './helpers.js'

const TOKEN = 'm'.repeat(40)
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([2, 0, 2, 0, 0, 0, 0, 0x3b])])
let fake: FakeHttp
let app: App
let base: string
let smtp: SmtpServer
let cert: { key: string; cert: string }
const saved: Record<string, string | undefined> = {}

const owner = async (p: string, method = 'GET', body?: unknown) => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: any = text
  try { json = JSON.parse(text) } catch { /* text */ }
  return { status: res.status, body: json }
}
const form = (body: string) => Object.fromEntries(new URLSearchParams(body))
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`
const b64url = (b: Buffer) => b.toString('base64url')

beforeAll(async () => {
  fake = await fakeHttp()
  const env: Record<string, string> = {
    FORMREC_MAIL_GOOGLE_AUTH: `${fake.base}/google/auth`, FORMREC_MAIL_GOOGLE_TOKEN: `${fake.base}/google/token`, FORMREC_MAIL_GMAIL_API: fake.base,
    FORMREC_MAIL_MS_LOGIN: `${fake.base}/ms`, FORMREC_MAIL_GRAPH_API: fake.base,
  }
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v }
  const t = await loadTls(await tempDir('formrec-mail-api-cert-'), [])
  cert = { key: t.key, cert: t.cert }
  smtp = await startSmtp({ mode: 'tls', cert, authMethods: ['PLAIN'], user: 'me@example.com', password: 's3cret' })
  app = createApp({ dataDir: await tempDir('formrec-mail-api-'), token: TOKEN, webDir: path.resolve('web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  await app.close()
  await smtp.close()
  await fake.close()
})

describe('/api/mail', () => {
  it('needs the token, keeps secrets write-only, and files the settings 0600', async () => {
    expect((await fetch(`${base}/api/mail`)).status).toBe(401)
    expect((await owner('/api/mail')).body).toMatchObject({ configured: false, settings: { provider: 'none' }, recent: [] })
    const saved = await owner('/api/mail/settings', 'PUT', { provider: 'smtp', from: 'Me <me@example.com>', smtp: { host: '127.0.0.1', port: smtp.port, security: 'tls', user: 'me@example.com', password: 's3cret', ca: cert.cert } })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ configured: true, via: 'smtp', settings: { smtp: { passwordSet: true, caSet: true, host: '127.0.0.1' } } })
    expect(JSON.stringify(saved.body)).not.toContain('s3cret')
    expect(JSON.stringify((await owner('/api/mail')).body)).not.toContain('s3cret')
    // An empty secret keeps the saved one.
    await owner('/api/mail/settings', 'PUT', { smtp: { password: '' } })
    const file = path.join(app.features.dataDir, 'mail', 'settings.json')
    expect(JSON.parse(await readFile(file, 'utf8')).smtp.password).toBe('s3cret')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    expect((await owner('/api/mail/settings', 'PUT', { smtp: { port: 0 } })).status).toBe(400)
    expect((await owner('/api/mail/settings', 'PUT', { surprise: 1 })).status).toBe(400)
  })

  it('sends a test email through SMTP and reports a failure with its reason', async () => {
    const ok = await owner('/api/mail/test', 'POST', { to: 'ana@example.com' })
    expect(ok.body).toMatchObject({ ok: true, via: 'smtp', to: 'ana@example.com' })
    expect(ok.status).toBe(200)
    const got = smtp.messages.at(-1)!
    expect(got.to).toEqual(['ana@example.com'])
    const mime = parseMime(got.raw)
    expect(mime.type).toBe('multipart/alternative')
    expect(mime.headers['subject']).toBe('FormREC test email')
    expect((await owner('/api/mail/test', 'POST', { to: 'not an address' })).status).toBe(502)
    expect((await owner('/api/mail')).body.recent[0]).toMatchObject({ to: ['ana@example.com'], ok: true, via: 'smtp' })
    await owner('/api/mail/settings', 'PUT', { smtp: { password: 'wrong' } })
    const bad = await owner('/api/mail/test', 'POST', { to: 'ana@example.com' })
    expect(bad.status).toBe(502)
    expect(bad.body.error).toMatch(/AUTH was refused/)
    expect(JSON.stringify(bad.body)).not.toContain('wrong')
    await owner('/api/mail/settings', 'PUT', { smtp: { password: 's3cret' } })
  })

  it('formrec_mail_test is a titled, annotated MCP tool with an output schema', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    const server = new McpServer({ name: 'test', version: '1' })
    feature.mcp!(server, { library: new Library(app.features.dataDir), dataDir: app.features.dataDir, playerBase: async () => undefined })
    await server.connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tool = (await client.listTools()).tools.find((t) => t.name === 'formrec_mail_test')!
    expect(tool.title).toBe('Send a test email')
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
    expect(Object.keys(tool.outputSchema!.properties!)).toEqual(['ok', 'via', 'to'])
    const before = smtp.messages.length
    const done = await client.callTool({ name: 'formrec_mail_test', arguments: { to: 'agent@example.com' } })
    expect(done.structuredContent).toMatchObject({ ok: true, via: 'smtp', to: 'agent@example.com' })
    expect(smtp.messages.length).toBe(before + 1)
    const refused = await client.callTool({ name: 'formrec_mail_test', arguments: { to: 'nope' } })
    expect(refused.isError).toBe(true)
    await client.close()
  })
})

describe('Gmail', () => {
  it('signs in with PKCE through the loopback redirect and sends with users.messages.send', async () => {
    await owner('/api/mail/settings', 'PUT', { provider: 'gmail', from: '', gmail: { clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'g-secret' } })
    expect((await owner('/api/mail')).body).toMatchObject({ configured: false, problem: expect.stringMatching(/connect Gmail/) })
    const started = await owner('/api/mail/oauth/start', 'POST', { provider: 'gmail' })
    expect(started.status).toBe(200)
    const url = new URL(started.body.url)
    expect(`${url.origin}${url.pathname}`).toBe(`${fake.base}/google/auth`)
    const q = url.searchParams
    expect(Object.fromEntries(q)).toMatchObject({
      client_id: 'client-123.apps.googleusercontent.com', response_type: 'code', code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent',
      redirect_uri: `http://127.0.0.1:${new URL(base).port}/api/mail/oauth/callback`,
    })
    expect(q.get('scope')).toContain('https://www.googleapis.com/auth/gmail.send')
    expect(q.get('state')!.length).toBeGreaterThanOrEqual(20)
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)

    fake.on('POST /google/token', (hit) => {
      const f = form(hit.body)
      if (f['grant_type'] === 'authorization_code') return { json: { access_token: 'g-access-1', expires_in: 3599, refresh_token: 'g-refresh-1', id_token: idToken('me@gmail.example') } }
      return { json: { access_token: 'g-access-2', expires_in: 3599 } }
    })
    // A callback with a state FormRec did not make is refused.
    expect((await fetch(`${base}/api/mail/oauth/callback?code=x&state=forged`)).status).toBe(400)
    // The browser comes back, with no token header.
    const back = await fetch(`${base}/api/mail/oauth/callback?code=the-code&state=${encodeURIComponent(q.get('state')!)}`)
    expect(back.status).toBe(200)
    expect(await back.text()).toContain('Gmail is connected as me@gmail.example')
    // The state works once.
    expect((await fetch(`${base}/api/mail/oauth/callback?code=the-code&state=${encodeURIComponent(q.get('state')!)}`)).status).toBe(400)

    const exchange = form(fake.hits.find((h) => h.url === '/google/token')!.body)
    expect(exchange).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', client_id: 'client-123.apps.googleusercontent.com', client_secret: 'g-secret', redirect_uri: q.get('redirect_uri') })
    expect(b64url(createHash('sha256').update(exchange['code_verifier']!).digest())).toBe(q.get('code_challenge'))
    expect((await owner('/api/mail')).body).toMatchObject({ configured: true, via: 'gmail', from: 'me@gmail.example', settings: { gmail: { connected: true, email: 'me@gmail.example' } } })
    expect(JSON.stringify((await owner('/api/mail')).body)).not.toContain('g-refresh-1')
    expect(JSON.parse(await readFile(path.join(app.features.dataDir, 'mail', 'settings.json'), 'utf8')).gmail.refreshToken).toBe('g-refresh-1')

    fake.on('POST /gmail/v1/users/me/messages/send', () => ({ json: { id: 'gm-1', threadId: 't', labelIds: ['SENT'] } }))
    const sent = await sendMail(app.features.dataDir, {
      to: ['ana@example.com'], subject: 'Gmail subject é', text: 'plain', html: '<img src="cid:g@x">',
      attachments: [{ filename: 'preview.gif', contentType: 'image/gif', content: GIF, cid: 'g@x' }],
    })
    expect(sent).toEqual({ id: 'gm-1', via: 'gmail' })
    const hit = fake.hits.find((h) => h.url === '/gmail/v1/users/me/messages/send')!
    expect(hit.method).toBe('POST')
    expect(hit.headers['authorization']).toBe('Bearer g-access-1')
    expect(hit.headers['content-type']).toBe('application/json')
    const payload = JSON.parse(hit.body)
    expect(Object.keys(payload)).toEqual(['raw'])
    expect(payload.raw).toMatch(/^[A-Za-z0-9_-]+$/)
    const mime = parseMime(Buffer.from(payload.raw, 'base64url').toString('latin1'))
    expect(mime.headers['to']).toBe('ana@example.com')
    expect(mime.headers['from']).toBe('me@gmail.example')
    expect(mime.type).toBe('multipart/alternative')
    expect(mime.parts[1]!.parts[1]!.headers['content-id']).toBe('<g@x>')
    // The access token is reused until it expires; no second token call.
    await sendMail(app.features.dataDir, { to: ['ana@example.com'], subject: 'again', text: 't' })
    expect(fake.hits.filter((h) => h.url === '/google/token')).toHaveLength(1)
  })

  it('refreshes an expired token with grant_type=refresh_token and reports Google\'s refusal without a secret', async () => {
    const dir = app.features.dataDir
    const { forgetTokens } = await import('../src/mail/oauth.js')
    forgetTokens(dir)
    await sendMail(dir, { to: ['ana@example.com'], subject: 'after refresh', text: 't' })
    const refresh = form(fake.hits.filter((h) => h.url === '/google/token').at(-1)!.body)
    expect(refresh).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'g-refresh-1', client_id: 'client-123.apps.googleusercontent.com', client_secret: 'g-secret' })
    expect(fake.hits.at(-1)!.headers['authorization']).toBe('Bearer g-access-2')
    fake.on('POST /gmail/v1/users/me/messages/send', () => ({ status: 403, json: { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED' } } }))
    await expect(sendMail(dir, { to: ['ana@example.com'], subject: 'x', text: 't' })).rejects.toThrow(/Gmail answered 403: Request had insufficient authentication scopes/)
    forgetTokens(dir)
    fake.on('POST /google/token', () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }))
    await expect(sendMail(dir, { to: ['ana@example.com'], subject: 'x', text: 't' })).rejects.toThrow(/Google refused the sign-in \(400\): invalid_grant/)
    const disconnected = await owner('/api/mail/oauth/gmail', 'DELETE')
    expect(disconnected.body).toMatchObject({ configured: false, settings: { gmail: { connected: false } } })
    expect(await readFile(path.join(dir, 'mail', 'settings.json'), 'utf8')).not.toContain('g-refresh-1')
  })
})

describe('Outlook (Microsoft Graph)', () => {
  it('signs in with PKCE, rotates the refresh token and sends with POST /me/sendMail', async () => {
    await owner('/api/mail/settings', 'PUT', { provider: 'outlook', outlook: { clientId: 'ms-app-id', tenant: 'consumers' } })
    const started = await owner('/api/mail/oauth/start', 'POST', { provider: 'outlook' })
    const url = new URL(started.body.url)
    expect(`${url.origin}${url.pathname}`).toBe(`${fake.base}/ms/consumers/oauth2/v2.0/authorize`)
    const q = url.searchParams
    expect(Object.fromEntries(q)).toMatchObject({
      client_id: 'ms-app-id', response_type: 'code', response_mode: 'query', code_challenge_method: 'S256',
      redirect_uri: `http://localhost:${new URL(base).port}/api/mail/oauth/callback`,
    })
    expect(q.get('scope')).toBe('https://graph.microsoft.com/Mail.Send offline_access openid email')
    fake.on('POST /ms/consumers/oauth2/v2.0/token', (hit) => {
      const f = form(hit.body)
      return f['grant_type'] === 'authorization_code'
        ? { json: { access_token: 'ms-access-1', expires_in: 3599, refresh_token: 'ms-refresh-1', id_token: idToken('me@outlook.example') } }
        : { json: { access_token: 'ms-access-2', expires_in: 3599, refresh_token: 'ms-refresh-2' } }
    })
    const back = await fetch(`${base}/api/mail/oauth/callback?code=ms-code&state=${encodeURIComponent(q.get('state')!)}`)
    expect(back.status).toBe(200)
    const exchange = form(fake.hits.find((h) => h.url === '/ms/consumers/oauth2/v2.0/token')!.body)
    expect(exchange).toMatchObject({ grant_type: 'authorization_code', code: 'ms-code', client_id: 'ms-app-id', redirect_uri: q.get('redirect_uri') })
    expect(exchange).not.toHaveProperty('client_secret')
    expect(b64url(createHash('sha256').update(exchange['code_verifier']!).digest())).toBe(q.get('code_challenge'))

    fake.on('POST /v1.0/me/sendMail', () => ({ status: 202 }))
    const sent = await sendMail(app.features.dataDir, {
      to: ['ana@example.com', 'bo@example.com'], subject: 'Outlook subject', text: 'plain', html: '<p><img src="cid:o@x"></p>',
      attachments: [{ filename: 'preview.gif', contentType: 'image/gif', content: GIF, cid: 'o@x' }, { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('hi') }],
    })
    expect(sent.via).toBe('outlook')
    const hit = fake.hits.find((h) => h.url === '/v1.0/me/sendMail')!
    expect(hit.method).toBe('POST')
    expect(hit.headers['authorization']).toBe('Bearer ms-access-1')
    expect(hit.headers['content-type']).toBe('application/json')
    expect(JSON.parse(hit.body)).toEqual({
      message: {
        subject: 'Outlook subject',
        body: { contentType: 'HTML', content: '<p><img src="cid:o@x"></p>' },
        toRecipients: [{ emailAddress: { address: 'ana@example.com' } }, { emailAddress: { address: 'bo@example.com' } }],
        attachments: [
          { '@odata.type': '#microsoft.graph.fileAttachment', name: 'preview.gif', contentType: 'image/gif', contentBytes: GIF.toString('base64'), isInline: true, contentId: 'o@x' },
          { '@odata.type': '#microsoft.graph.fileAttachment', name: 'a.txt', contentType: 'text/plain', contentBytes: Buffer.from('hi').toString('base64'), isInline: false },
        ],
      },
      saveToSentItems: true,
    })
    // Microsoft rotates refresh tokens: the new one replaces the old.
    const { forgetTokens } = await import('../src/mail/oauth.js')
    forgetTokens(app.features.dataDir)
    await sendMail(app.features.dataDir, { to: ['ana@example.com'], subject: 't', text: 'text only' })
    const refresh = form(fake.hits.filter((h) => h.url === '/ms/consumers/oauth2/v2.0/token').at(-1)!.body)
    expect(refresh).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'ms-refresh-1', client_id: 'ms-app-id' })
    expect(JSON.parse(await readFile(path.join(app.features.dataDir, 'mail', 'settings.json'), 'utf8')).outlook.refreshToken).toBe('ms-refresh-2')
    expect(JSON.parse(fake.hits.at(-1)!.body).message.body).toEqual({ contentType: 'Text', content: 'text only' })
  })

  it('reports Graph errors and refuses an attachment over 3 MB', async () => {
    const dir = app.features.dataDir
    fake.on('POST /v1.0/me/sendMail', () => ({ status: 401, json: { error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired.' } } }))
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 't' })).rejects.toThrow(/Outlook answered 401: Access token has expired/)
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 't', attachments: [{ filename: 'big.bin', contentType: 'application/octet-stream', content: Buffer.alloc(3 * 1024 * 1024) }] })).rejects.toThrow(/over 3 MB/)
  })
})

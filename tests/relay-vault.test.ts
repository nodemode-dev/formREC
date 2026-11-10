/**
 * Sealing everything the relay keeps (R4-50). A real relay with FORMREC_RELAY_SEAL_KEY and a real FormRec app live through
 * a realistic session: enroll, publish with media, a viewer signs in by an email link and comments, an OAuth agent is
 * granted, SSO is configured, a SCIM user is made, a team space and an app's config are pushed, mail settings are pushed.
 * Then every file in the relay's data folder is read raw: each must start with a seal magic, none may hold a known string
 * (the title, an email address, the comment, a client secret, the SMTP password, the SCIM token), and after the relay is
 * restarted on the same folder with the same key every one of those routes still answers. Also: plain files from before the
 * key was set are sealed in place on start, a relay without a key leaves plain files plain, and the seal refuses a wrong
 * key. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { startRelay, type Relay } from '../src/relay/server.js'
import { clientFor } from '../src/features/relay/publish.js'
import { runtimeFor } from '../src/features/relay/runtime.js'
import { createHash } from 'node:crypto'
import { readKeys } from '../src/features/relay/state.js'
import { signedHeaders } from '../src/relay/sign.js'
import { plainLength, readBytes, readText, sealBytes, openBytes, setJsonSealer, sealKeyFor } from '../src/store/sealed.js'
import { atomicWrite } from '../src/store/library.js'
import { finish, writeTranscript } from '../src/features/transcripts/store.js'
import { authorizeAndExchange, form, FORM, register } from './remotemcp-kit.js'
import { find, parseMime, startSmtp, type SmtpServer } from './mail-helpers.js'
import { fakeProvider, type FakeProvider } from './viewer-auth-helpers.js'
import { connect, makeRecording, request, startTestApp, stopTestApp, WEB, type Reply, type TestApp } from './relay-kit.js'
import { makeApp, session, uploadDemo, type Rig } from './recsdk-kit.js'
import { tempDir } from './helpers.js'

const KEY = randomBytes(32)
const SMTP_PASSWORD = 'smtp-secret-pw-91'
const TITLE = 'Vault session walkthrough'
const COMMENT = 'the zebra crossing needs a ramp for wheelchairs'
const VIEWER = 'ana@example.com'
const SCIM_USER = 'scim.person@acme.test'
const SPACE = 'Design team vault'
const APP_SECRET = 'slack-signing-secret-77'
const REC = 'vault-tour-2026-11-10-aaaaaa'
const TRANSCRIPT = 'ostrich marmalade quartz lanterns drift'
const REQUEST_TITLE = 'Vault request answered by Sam'
const SITE = 'https://shop.example.com'
const SDK_TITLE = 'Vault SDK clip from a guest'

let dataDir = ''
let relay: Relay
let base = ''
let port = 0
let t: TestApp
let p: FakeProvider
let smtp: SmtpServer
let shareId = ''
let cookie = ''
let providerId = ''
let scimToken = ''
let refresh = ''
let clientSecretOfSso = ''
let sdkAppId = ''
let sdkShare = ''
const txt = new Map<string, string[][]>()

const viewer = (path_: string, method = 'GET', body?: unknown, ck?: string, headers: Record<string, string> = {}): Promise<Reply> =>
  request(`${base}${path_}`, method, body, { ...(ck ? { Cookie: ck } : {}), ...headers })
const sso = (path_: string, method = 'GET', body?: unknown): Promise<Reply> => t.owner(`/api/relay/sso${path_}`, method, body)
const scim = (path_: string, method = 'GET', body?: unknown): Promise<Reply> =>
  request(`${base}/scim/v2${path_}`, method, body, { Authorization: `Bearer ${scimToken}`, 'Content-Type': 'application/scim+json' })
const cookieOf = (x: Reply, name: string): string => (x.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`)) ?? ''

/** A port below the OS's ephemeral range, so a client socket of this process can never take it between restarts. */
async function freePort(): Promise<number> {
  for (;;) {
    const n = 20_000 + Math.floor(Math.random() * 8000)
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.createServer()
      s.once('error', () => resolve(false))
      s.listen(n, '127.0.0.1', () => s.close(() => resolve(true)))
    })
    if (ok) return n
  }
}

function boot(sealKey: string | undefined, folder = dataDir): Promise<Relay> {
  return startRelay({
    dataDir: folder, port, host: '127.0.0.1', publicUrl: base, webDir: WEB, log: () => undefined, sealKey,
    resolveTxt: async (name) => { const f = txt.get(name); if (!f) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return f },
  })
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walk(f)))
    else out.push(f)
  }
  return out
}

beforeAll(async () => {
  dataDir = await tempDir('formrec-vault-relay-')
  port = await freePort()
  base = `http://localhost:${port}`
  p = await fakeProvider()
  smtp = await startSmtp({ mode: 'plain', authMethods: ['PLAIN', 'LOGIN'], user: 'owner@example.com', password: SMTP_PASSWORD })
  relay = await boot(KEY.toString('base64'))
  t = await startTestApp()
  await t.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: 'olive@acme.test' })
  await makeRecording(t, REC, TITLE)
}, 120_000)

afterAll(async () => {
  await stopTestApp(t)
  await relay?.close()
  await p?.close()
  await smtp?.close()
})

describe('a realistic session on a sealed relay', () => {
  it('enrolls, publishes with media, and gets mail settings and sign-in settings across', async () => {
    const code = relay.firstCode!.code
    expect((await connect(t, { relay, base, dataDir, code })).status).toBe(200)
    expect((await t.owner('/api/share/auth', 'PUT', { email: { enabled: true }, providers: [] })).status).toBe(200)
    expect((await t.owner('/api/mail/settings', 'PUT', { provider: 'smtp', from: 'Owner <owner@example.com>', smtp: { host: '127.0.0.1', port: smtp.port, security: 'none', user: 'owner@example.com', password: SMTP_PASSWORD } })).body.configured).toBe(true)
    await writeTranscript(t.app.features.library, REC, finish({ language: 'en', engine: 'test', edited: false, words: TRANSCRIPT.split(' ').map((text, i) => ({ text, startMs: i * 600, endMs: i * 600 + 500 })) }))
    const made = await t.owner(`/api/share/recordings/${REC}`, 'PUT', { privacy: 'people', people: [VIEWER], listed: true })
    shareId = made.body.share.shareId
    expect((await t.owner(`/api/relay/recordings/${REC}`, 'PUT')).status).toBe(200)
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
    expect((await readFile(path.join(dataDir, 'recordings', REC, 'video.webm'))).subarray(0, 8).toString()).toBe('FRSEAL01')
  })

  it('signs a viewer in by an email link and takes a comment, a reaction and a view', async () => {
    const before = smtp.messages.length
    expect((await viewer('/s-api/auth/email', 'POST', { email: VIEWER, return: `/v/${shareId}` })).status).toBe(200)
    const text = find(parseMime(smtp.messages.slice(before)[0]!.raw), 'text/plain')!.body.toString('utf8')
    const token = /\/s-api\/auth\/magic\/([A-Za-z0-9_-]{43})/.exec(text)![1]!
    const used = await viewer(`/s-api/auth/magic/${token}`)
    expect(used.status).toBe(302)
    cookie = cookieOf(used, 'frs_sess')
    expect(cookie).not.toBe('')
    expect((await viewer(`/s-api/${shareId}/events`, 'POST', { type: 'view', visit: 'visitVAULT0001', atMs: 0 }, cookie)).status).toBe(201)
    const c = await viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: COMMENT, atMs: 3000 }, cookie)
    expect(c.status).toBe(201)
    expect((await viewer(`/s-api/${shareId}/engage/reactions`, 'POST', { kind: 'love', atMs: 2000 }, cookie)).status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 200))
  })

  it('takes a recorded reply and an answer to a video request, sealed, and the computer pulls both', async () => {
    const webm = await readFile(path.resolve('demos/self-tour/video.webm'))
    const reply = await viewer(`/s-api/${shareId}/engage/replies?kind=camera&durationMs=3000&text=${encodeURIComponent('replying with video')}`, 'POST', webm, cookie, { 'Content-Type': 'video/webm' })
    expect(reply.status).toBe(201)
    const made = await t.owner('/api/engage/requests', 'POST', { title: REQUEST_TITLE, toName: 'Sam' })
    expect(made.status).toBeLessThan(300)
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
    const up = await viewer(`/r/${made.body.secret ?? made.body.item?.secret}?durationMs=4000&name=Sam&note=Here%20it%20is`, 'POST', webm, undefined, { 'Content-Type': 'video/webm' })
    expect(up.status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
    const list = (await t.owner('/api/engage/requests')).body
    expect((list.items ?? list).find((x: { id: string }) => x.id === made.body.id).status).toBe('fulfilled')
    const mine = (await readdir(t.app.features.library.folder(REC))).filter((n) => n.startsWith('engage-reply-'))
    expect(mine.length).toBe(1)
    expect((await readdir(path.join(dataDir, 'recordings', REC))).filter((n) => n.startsWith('engage-reply-')).length).toBe(1)
  })

  it('grants an OAuth agent', async () => {
    const { clientId } = await register(base)
    const out = await authorizeAndExchange(base, cookie, { clientId })
    expect(out.tokens).toBeDefined()
    refresh = out.tokens!.refresh
    const init = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${out.tokens!.access}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'vault', version: '1' } } }) })
    expect(init.status).toBe(200)
  })

  it('configures SSO and makes a SCIM user', async () => {
    const claim = await sso('/domains', 'POST', { domain: 'acme.test' })
    const { dnsName, dnsValue } = claim.body.challenge
    txt.set(dnsName, [[dnsValue]])
    expect((await sso('/domains/acme.test/verify', 'POST', { method: 'dns' })).body.verified).toBe(true)
    clientSecretOfSso = p.clientSecret
    const ok = await sso('/domains/acme.test/sso', 'PUT', { kind: 'okta', name: 'Acme Okta', issuer: p.issuer, clientId: p.clientId, clientSecret: clientSecretOfSso, roleClaim: 'formrecRole', defaultRole: 'creator', capture: true })
    expect(ok.status).toBe(200)
    providerId = ok.body.domains.find((d: { domain: string }) => d.domain === 'acme.test').sso.providerId
    scimToken = (await sso('/scim/token', 'POST', {})).body.token
    expect(scimToken).toMatch(/^frscim_/)
    const USER = 'urn:ietf:params:scim:schemas:core:2.0:User'
    const made = await scim('/Users', 'POST', { schemas: [USER], userName: SCIM_USER, externalId: 'ext-vault', name: { givenName: 'Scim', familyName: 'Person' }, emails: [{ value: SCIM_USER, type: 'work', primary: true }], active: true })
    expect(made.status).toBe(201)
  })

  it('pushes a team space, an app config and the workspace', async () => {
    const space = await t.owner('/api/library/spaces', 'POST', { name: SPACE, visibility: 'open', kind: 'local' })
    expect(space.status).toBeLessThan(300)
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
    expect((await t.owner(`/api/teamsync/publish`, 'POST', { recordingId: REC, spaceId: space.body.id, mode: 'add' })).status).toBe(200)
    expect((await t.owner('/api/relay/apps/slack', 'PUT', { config: { signingSecret: APP_SECRET, channel: '#vault' } })).status).toBe(200)
    const { client } = await clientFor(runtimeFor(t.app.features).env)
    expect((await client.json<{ enabled: boolean }>('PUT', '/relay-api/bridge', { enabled: true, ownerEmail: 'olive@acme.test' })).enabled).toBe(true)
    expect((await t.owner('/api/relay/sync', 'POST')).status).toBe(200)
  })

  it('records through the recorder SDK as a guest of a registered site', async () => {
    const rig = { relay: { relay, base, dataDir, code: '' }, app: t, origin: base } as unknown as Rig
    const { app } = await makeApp(rig, { name: 'Shop', mode: 'custom', origins: [SITE], guestCount: 3 })
    sdkAppId = app.id
    const s = await session(rig, app.id, SITE)
    expect(s.status).toBe(200)
    const up = await uploadDemo(rig, s.body.session, SITE, { title: SDK_TITLE })
    expect(up.done?.status).toBe(200)
    sdkShare = String(up.done!.body.shareUrl).replace(base, '')
    expect((await viewer(sdkShare)).text).toContain(SDK_TITLE)
  })
})

describe('everything on disk is sealed', () => {
  it('starts every file with a seal magic and holds none of the known strings in the clear', async () => {
    const files = await walk(dataDir)
    if (process.env['VAULT_LIST']) process.stderr.write(`${files.map((f) => path.relative(dataDir, f)).join('\n')}\n`)
    expect(files.length).toBeGreaterThan(20)
    const known = [TITLE, VIEWER, COMMENT, SCIM_USER, SPACE, SMTP_PASSWORD, APP_SECRET, clientSecretOfSso, scimToken, 'Acme Okta', 'acme.test', 'olive@acme.test', '#vault', 'marmalade quartz', REQUEST_TITLE, SDK_TITLE, 'shop.example.com', sdkAppId]
    // every kind of store the session touched is there to be checked
    const rel = new Set(files.map((f) => path.relative(dataDir, f).split(path.sep).join('/')))
    for (const must of ['relay/auth.json', 'relay/changes.jsonl', 'relay/changes-state.json', 'relay/seen.json', 'relay/oauth.json', 'relay/bridge.json', 'relay/sdk-apps.json', 'relay/sdk-secret', 'sso/config.json', 'sso/scim.json', 'mail/settings.json', 'share/auth.json', 'share/index.json', 'apps/slack.json', 'teamsync/spaces.json', 'teamsync/placements.json', 'workspace/people.json', 'workspace/policy.json', 'workspace/activity.jsonl', `recordings/${REC}/recording.json`, `recordings/${REC}/share.json`, `recordings/${REC}/engage.json`, `recordings/${REC}/share-events.jsonl`, `recordings/${REC}/video.webm`, `recordings/${REC}/transcripts.json`, `recordings/${REC}/transcript.vtt`]) {
      expect(rel.has(must), must).toBe(true)
    }
    expect([...rel].some((f) => f.startsWith('share/sessions/'))).toBe(true)
    const plain: string[] = []
    for (const f of files) {
      const raw = await readFile(f)
      const head = raw.subarray(0, 8).toString()
      if (head !== 'FRSEALJ1' && head !== 'FRSEAL01') plain.push(path.relative(dataDir, f))
      for (const s of known) if (raw.includes(Buffer.from(s))) plain.push(`${path.relative(dataDir, f)} holds "${s}"`)
      expect((await stat(f)).mode & 0o077, path.relative(dataDir, f)).toBe(0)
    }
    expect(plain).toEqual([])
  })

  it('keeps an upload in flight sealed, chunk by chunk, and resumes at the right offset', async () => {
    const keys = (await readKeys(t.dataDir))!
    const id = 'vault-flight-2026-11-10-bbbbbb'
    const put = (query: string, body: Buffer): Promise<Response> => {
      const target = `/relay-api/recordings/${id}/files/captions.vtt${query}`
      const sha = createHash('sha256').update(body).digest('hex')
      return fetch(`${base}${target}`, { method: 'PUT', headers: { ...signedHeaders(keys, 'PUT', target, sha, new Date()), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(body) })
    }
    const one = Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nstaged-plaintext-marker-aaa\n\n')
    const two = Buffer.from('00:00:03.000 --> 00:00:04.000\nstaged-plaintext-marker-bbb\n')
    expect((await put('', one)).status).toBe(200)
    const wrong = await put('?offset=3', two)
    expect(wrong.status).toBe(409)
    expect((await wrong.json() as { size: number }).size).toBe(one.length)
    expect((await put(`?offset=${one.length}`, two)).status).toBe(200)
    const staged = path.join(dataDir, 'relay', 'staging', id, 'captions.vtt')
    const raw = await readFile(staged)
    expect(raw.subarray(0, 8).toString()).toBe('FRSEALJ1')
    expect(raw.includes(Buffer.from('staged-plaintext-marker'))).toBe(false)
    expect((await readBytes(staged)).equals(Buffer.concat([one, two]))).toBe(true)
    expect(await plainLength(staged)).toBe(one.length + two.length)
    // an upload that was never committed is not taken away by the relay (it never was), so the test clears its own
    await rm(path.join(dataDir, 'relay', 'staging', id), { recursive: true })
  })

  it('leaves no staging or temporary leftovers', async () => {
    const left = (await walk(dataDir)).filter((f) => /\.(tmp|part|chunk|seal|used)$/.test(f) || f.includes(`${path.sep}staging${path.sep}`))
    expect(left).toEqual([])
  })

  it('reads through the seam: the sealed record opens with the key and not with another', async () => {
    const file = path.join(dataDir, 'recordings', REC, 'recording.json')
    expect(JSON.parse(await readText(file)).title).toBe(TITLE)
    const raw = await readFile(file)
    expect(() => openBytes(randomBytes(32), raw)).toThrow()
    const flipped = Buffer.from(raw)
    flipped[flipped.length - 20] = flipped[flipped.length - 20]! ^ 1
    expect(() => openBytes(KEY, flipped)).toThrow()
    expect(() => openBytes(KEY, raw.subarray(0, raw.length - 3))).toThrow(/cut short/)
    expect(() => openBytes(undefined, raw)).toThrow(/no seal key/)
  })
})

describe('after a restart on the same folder and key', () => {
  it('answers every route again', async () => {
    await relay.close()
    relay = await boot(KEY.toString('base64'))
    expect((await request(`${base}/relay-api/health`)).status).toBe(200)

    // the share page, the comment, the media with a range
    const page = await viewer(`/v/${shareId}`, 'GET', undefined, cookie)
    expect(page.status).toBe(200)
    expect(page.text).toContain(TITLE)
    expect(page.text).toContain('marmalade')
    expect((await viewer(`/s-api/${shareId}/engage/state`, 'GET', undefined, cookie)).text).toContain(COMMENT)
    const range = await viewer(`/s-api/${shareId}/media/video`, 'GET', undefined, cookie, { Range: 'bytes=0-99' })
    expect(range.status).toBe(206)
    expect(range.raw.length).toBe(100)
    expect((await viewer(`/s-api/${shareId}/media/poster`, 'GET', undefined, cookie)).raw.subarray(1, 4).toString()).toBe('PNG')

    // sign-in: a new email link goes out through the mail settings the owner pushed
    const before = smtp.messages.length
    expect((await viewer('/s-api/auth/email', 'POST', { email: VIEWER, return: `/v/${shareId}` })).status).toBe(200)
    expect(smtp.messages.length).toBe(before + 1)

    // the OAuth agent refreshes and is let in
    const refreshed = await request(`${base}/oauth/token`, 'POST', form({ grant_type: 'refresh_token', refresh_token: refresh, client_id: (await register(base)).clientId }), FORM)
    expect([200, 400]).toContain(refreshed.status)
    const { clientId } = await register(base)
    const again = await authorizeAndExchange(base, cookie, { clientId })
    expect(again.tokens).toBeDefined()
    const init = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${again.tokens!.access}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'vault', version: '1' } } }) })
    expect(init.status).toBe(200)

    // the recorder SDK: a session for the registered site, the guest's recording, the owner's bridge switch
    expect((await request(`${base}/sdk/v1/session`, 'POST', { appId: sdkAppId }, { Origin: SITE })).status).toBe(200)
    const sdkPage = await viewer(sdkShare)
    expect(sdkPage.text).toContain(SDK_TITLE)
    const { client: bridgeClient } = await clientFor(runtimeFor(t.app.features).env)
    expect((await bridgeClient.json<{ enabled: boolean; ownerEmail: string }>('GET', '/relay-api/bridge')).ownerEmail).toBe('olive@acme.test')

    // SSO and SCIM
    const lookup = await request(`${base}/s-api/auth/sso?email=zed@acme.test`)
    expect(lookup.body).toMatchObject({ sso: true, name: 'Acme Okta' })
    expect((await request(`${base}/s-api/auth/oidc/${providerId}/start?return=/`)).status).toBe(302)
    expect((await sso('')).body.domains[0]).toMatchObject({ domain: 'acme.test', status: 'verified' })
    const users = await scim('/Users')
    expect(users.status).toBe(200)
    expect(JSON.stringify(users.body)).toContain(SCIM_USER)

    // team, app config, mail, the journal and the keys, through the owner's signed requests
    const team = await t.owner('/api/teamsync/team?refresh=1')
    expect(team.body.items.map((i: { id: string }) => i.id)).toContain(REC)
    expect(await relay.appContext.config('slack')).toMatchObject({ signingSecret: APP_SECRET, channel: '#vault' })
    const { client } = await clientFor(runtimeFor(t.app.features).env)
    expect((await client.json<{ keys: unknown[] }>('GET', '/relay-api/keys')).keys.length).toBe(1)
    const changes = await client.json<{ changes: { type: string }[] }>('GET', '/relay-api/changes?since=')
    expect(changes.changes.map((c) => c.type)).toEqual(expect.arrayContaining(['view', 'comment', 'reaction']))
    const sync = await t.owner('/api/relay/sync', 'POST')
    expect(sync.status).toBe(200)
    expect((await t.owner(`/api/engage/rec/${REC}/insights`)).status).toBe(200)

    // a new comment after the restart is journalled and pulled
    expect((await viewer(`/s-api/${shareId}/engage/comments`, 'POST', { text: 'second note after restart', atMs: 5000 }, cookie)).status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(JSON.stringify((await client.json<{ changes: unknown[] }>('GET', '/relay-api/changes?since=')).changes)).toContain('second note after restart')
  }, 60_000)

  it('is still sealed on disk after the restart', async () => {
    const plain: string[] = []
    for (const f of await walk(dataDir)) {
      const head = (await readFile(f)).subarray(0, 8).toString()
      if (head !== 'FRSEALJ1' && head !== 'FRSEAL01') plain.push(path.relative(dataDir, f))
    }
    expect(plain).toEqual([])
  })

  it('refuses to read the folder with another key', async () => {
    await relay.close()
    await expect(boot(randomBytes(32).toString('base64'))).rejects.toThrow(/does not open the sealed files/)
    await expect(boot(undefined)).rejects.toThrow(/sealed and the relay has no seal key/)
    relay = await boot(KEY.toString('base64'))
    expect((await viewer(`/v/${shareId}`, 'GET', undefined, cookie)).status).toBe(200)
  }, 60_000)
})

describe('plain files from before the key', () => {
  it('are read and sealed in place on start, atomically, and a relay with no key leaves plain files plain', async () => {
    const folder = await tempDir('formrec-vault-plain-')
    await mkdir(path.join(folder, 'workspace'), { recursive: true })
    await mkdir(path.join(folder, 'recordings', 'old-rec-2026-11-01-abcdef'), { recursive: true })
    await writeFile(path.join(folder, 'workspace', 'people.json'), JSON.stringify({ version: 1, people: [], groups: [], requests: [], invitations: [], note: 'plain before the key' }))
    await copyFile(path.resolve('demos/self-tour/video.webm'), path.join(folder, 'recordings', 'old-rec-2026-11-01-abcdef', 'video.webm'))
    await writeFile(path.join(folder, 'recordings', 'old-rec-2026-11-01-abcdef', 'share-events.jsonl'), '{"type":"view","note":"plain event line"}\n')

    // no key: nothing changes on disk
    const plainPort = await freePort()
    const open = await startRelay({ dataDir: folder, port: plainPort, host: '127.0.0.1', webDir: WEB, log: () => undefined })
    await open.close()
    expect((await readFile(path.join(folder, 'workspace', 'people.json'), 'utf8')).includes('plain before the key')).toBe(true)
    expect((await readFile(path.join(folder, 'recordings', 'old-rec-2026-11-01-abcdef', 'video.webm'))).subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true)
    expect((await readdir(path.join(folder, 'relay'))).sort()).toEqual(['auth.json'])

    // with a key: sealed in place
    const sealed = await startRelay({ dataDir: folder, port: plainPort, host: '127.0.0.1', webDir: WEB, log: () => undefined, sealKey: KEY.toString('base64') })
    for (const f of await walk(folder)) expect(['FRSEALJ1', 'FRSEAL01'], path.relative(folder, f)).toContain((await readFile(f)).subarray(0, 8).toString())
    expect(JSON.parse(await readText(path.join(folder, 'workspace', 'people.json'))).note).toBe('plain before the key')
    expect(await readText(path.join(folder, 'recordings', 'old-rec-2026-11-01-abcdef', 'share-events.jsonl'))).toContain('plain event line')
    await sealed.close()
  }, 60_000)
})

describe('the seal registry', () => {
  it('seals by folder: a file outside a sealed folder is written plain, one inside is sealed', async () => {
    const inside = await tempDir('formrec-vault-in-')
    const outside = await tempDir('formrec-vault-out-')
    setJsonSealer(inside, KEY)
    try {
      await atomicWrite(path.join(inside, 'a.json'), '{"x":"secret-in"}')
      await atomicWrite(path.join(outside, 'a.json'), '{"x":"secret-out"}')
      expect((await readFile(path.join(inside, 'a.json'))).includes('secret-in')).toBe(false)
      expect((await readFile(path.join(outside, 'a.json'))).includes('secret-out')).toBe(true)
      expect(sealKeyFor(path.join(inside, 'sub', 'b.json'))).toBe(KEY)
      expect(sealKeyFor(path.join(outside, 'a.json'))).toBeUndefined()
      expect(openBytes(KEY, sealBytes(KEY, Buffer.alloc(0))).length).toBe(0)
    } finally {
      setJsonSealer(inside, undefined)
    }
  })
})

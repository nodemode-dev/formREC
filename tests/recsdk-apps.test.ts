/**
 * The recorder SDK on a relay (R1-55, R4-81), at the HTTP seams: an app registered in the app's Settings reaches the
 * relay; origins are checked on every call; Standard and Custom UI apps keep to their modes; the hosted page is
 * embeddable only by the app's origins; chunks arrive in order; guest limits (count and length) hold when set and are
 * absent by default; a finished recording is shared on the relay at once and reaches the owner's library on the next
 * sync, where the computer is the source of truth (it can unshare it and the relay follows).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../src/mcp/server.js'
import { getShare } from '../src/features/share/store.js'
import { makeApp, rig, sdkCall, session, stopRig, uploadDemo, type Rig } from './recsdk-kit.js'

const SITE = 'https://shop.example.com'
let r: Rig

beforeAll(async () => { r = await rig() })
afterAll(async () => { await stopRig(r) })

describe('registering apps', () => {
  it('creates an app whose id is public, validates origins, and sends it to the relay', async () => {
    const bad = await r.app.owner('/api/integrations/recsdk/apps', 'POST', { name: 'Bad', origins: ['https://shop.example.com/checkout'] })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/origin/)
    const { app, reply } = await makeApp(r, { origins: [SITE, `${SITE}/`] })
    expect(app.id).toMatch(/^frapp_[A-Za-z0-9_-]{22}$/)
    expect(reply.body.push).toEqual({ pushed: true })
    expect(reply.body.relay.synced).toBe(true)
    expect(reply.body.apps[0].origins).toEqual([SITE])
    // The relay has it: an owner read returns the same list.
    const state = await r.app.owner('/api/integrations/recsdk')
    expect(state.body.apps.map((a: { id: string }) => a.id)).toContain(app.id)
    expect((await session(r, app.id, SITE)).status).toBe(200)
  })

  it('answers a session only for an allowed origin, and the hosted page only for its embedders', async () => {
    const { app } = await makeApp(r, { name: 'Shop', mode: 'custom', origins: [SITE] })
    const ok = await session(r, app.id, SITE)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ authed: false, limits: null, app: { id: app.id, mode: 'custom' } })
    expect(ok.headers['access-control-allow-origin']).toBe(SITE)
    expect((await session(r, app.id, 'https://evil.example.com')).status).toBe(403)
    expect((await session(r, app.id, 'http://shop.example.com')).status).toBe(403)
    expect((await sdkCall(r, 'POST', '/sdk/v1/session', undefined, { appId: app.id })).status).toBe(403)
    expect((await session(r, 'frapp_aaaaaaaaaaaaaaaaaaaaaa', SITE)).status).toBe(404)
    const pre = await sdkCall(r, 'OPTIONS', '/sdk/v1/session', SITE, undefined, { 'Access-Control-Request-Method': 'POST' })
    expect(pre.status).toBe(204)
    expect(pre.headers['access-control-allow-headers']).toContain('Authorization')
    // A preflight only lets the browser send; the call itself is what is refused (above), with a readable answer.
    expect((await sdkCall(r, 'OPTIONS', '/sdk/v1/session', 'https://evil.example.com')).status).toBe(204)
    const std = (await makeApp(r, { name: 'Hosted', mode: 'standard', origins: [SITE, 'http://localhost:3000'] })).app
    const page = await sdkCall(r, 'GET', `/sdk/record?app=${std.id}`, undefined)
    expect(page.status).toBe(200)
    expect(String(page.headers['content-security-policy'])).toContain(`frame-ancestors ${SITE} http://localhost:3000`)
    expect(page.text).toContain('data-rec')
    expect((await sdkCall(r, 'GET', `/sdk/record?app=${app.id}`, undefined)).status).toBe(404)
    expect((await sdkCall(r, 'GET', '/sdk/record?app=nope', undefined)).status).toBe(404)
    const none = (await makeApp(r, { name: 'No origins', mode: 'standard', origins: [] })).app
    expect(String((await sdkCall(r, 'GET', `/sdk/record?app=${none.id}`, undefined)).headers['content-security-policy'])).toContain("frame-ancestors 'none'")
  })

  it('serves the script and its types as public files', async () => {
    const js = await sdkCall(r, 'GET', '/sdk/formrec-record-sdk.js', undefined)
    expect(js.status).toBe(200)
    expect(js.headers['content-type']).toContain('javascript')
    expect(js.headers['cross-origin-resource-policy']).toBe('cross-origin')
    expect(js.text).toContain('configureButton')
    const dts = await sdkCall(r, 'GET', '/sdk/formrec-record-sdk.d.ts', undefined)
    expect(dts.status).toBe(200)
    expect(dts.text).toContain('interface FormRecSdk')
    expect((await sdkCall(r, 'GET', '/sdk/../relay-api/info', undefined)).status).not.toBe(200)
    expect((await sdkCall(r, 'GET', '/sdk/secret', undefined)).status).toBe(404)
  })
})

describe('modes and origins on every call', () => {
  it('keeps a Standard app to the hosted recorder and a Custom UI app to its own page', async () => {
    const std = (await makeApp(r, { name: 'Std', mode: 'standard', origins: [SITE] })).app
    const cus = (await makeApp(r, { name: 'Cus', mode: 'custom', origins: [SITE] })).app
    // The embedding site itself cannot record into a Standard app; its hosted page (the relay's origin) can.
    const direct = await session(r, std.id, SITE)
    expect(direct.status).toBe(200)
    const blocked = await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'screen' }, { Authorization: `Bearer ${direct.body.session}` })
    expect(blocked.status).toBe(403)
    expect(blocked.body.code).toBe('wrong-mode')
    expect((await session(r, std.id, r.origin, { hostOrigin: 'https://evil.example.com' })).status).toBe(403)
    const hosted = await session(r, std.id, r.origin, { hostOrigin: SITE })
    expect(hosted.status).toBe(200)
    const made = await sdkCall(r, 'POST', '/sdk/v1/recordings', r.origin, { kind: 'screen' }, { Authorization: `Bearer ${hosted.body.session}` })
    expect(made.status).toBe(201)
    // Another origin cannot use a token it did not get; a Custom app's token does not open a hosted recording either.
    expect((await sdkCall(r, 'POST', '/sdk/v1/recordings', 'https://evil.example.com', { kind: 'screen' }, { Authorization: `Bearer ${hosted.body.session}` })).status).toBe(403)
    const own = await session(r, cus.id, SITE)
    expect((await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'screen' }, { Authorization: `Bearer ${own.body.session}` })).status).toBe(201)
    expect((await sdkCall(r, 'POST', '/sdk/v1/recordings', 'https://evil.example.com', { kind: 'screen' }, { Authorization: `Bearer ${own.body.session}` })).status).toBe(403)
    expect((await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'screen' })).status).toBe(401)
    expect((await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'screen' }, { Authorization: `Bearer ${own.body.session}x` })).status).toBe(401)
    // Taking the origin out of the app closes it at once, tokens already issued included.
    await r.app.owner(`/api/integrations/recsdk/apps/${cus.id}`, 'PUT', { origins: ['https://other.example.com'] })
    expect((await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'screen' }, { Authorization: `Bearer ${own.body.session}` })).status).toBe(403)
    await r.app.owner(`/api/integrations/recsdk/apps/${cus.id}`, 'DELETE')
    expect((await session(r, cus.id, 'https://other.example.com')).status).toBe(404)
  })
})

describe('chunks, limits and the library', () => {
  it('takes chunks in order, refuses a wrong one and a bad hash, and discards on request', async () => {
    const { app } = await makeApp(r, { name: 'Chunks', mode: 'custom', origins: [SITE] })
    const s = (await session(r, app.id, SITE)).body.session as string
    const auth = { Authorization: `Bearer ${s}` }
    const id = (await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'camera' }, auth)).body.id as string
    expect((await sdkCall(r, 'PUT', `/sdk/v1/recordings/${id}/chunks/1`, SITE, Buffer.from('x'), auth)).status).toBe(409)
    expect((await sdkCall(r, 'PUT', `/sdk/v1/recordings/${id}/chunks/0`, SITE, Buffer.from('abc'), { ...auth, 'X-FormRec-Sha256': '0'.repeat(64) })).status).toBe(400)
    const first = await sdkCall(r, 'PUT', `/sdk/v1/recordings/${id}/chunks/0`, SITE, Buffer.from('abc'), auth)
    expect(first.body).toMatchObject({ bytes: 3, next: 1 })
    const again = await sdkCall(r, 'PUT', `/sdk/v1/recordings/${id}/chunks/0`, SITE, Buffer.from('abc'), auth)
    expect(again.body).toMatchObject({ bytes: 3, duplicate: true })
    // Bytes that are not a WebM are refused at complete.
    const bad = await sdkCall(r, 'POST', `/sdk/v1/recordings/${id}/complete`, SITE, { durationMs: 1000 }, auth)
    expect(bad.status).toBe(422)
    expect((await sdkCall(r, 'DELETE', `/sdk/v1/recordings/${id}`, SITE, undefined, auth)).status).toBe(200)
    expect((await sdkCall(r, 'PUT', `/sdk/v1/recordings/${id}/chunks/1`, SITE, Buffer.from('x'), auth)).status).toBe(404)
    // Another guest cannot touch a recording that is not theirs.
    const mine = (await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'camera' }, auth)).body.id as string
    const other = (await session(r, app.id, SITE, { guest: 'another-guest-id' })).body.session as string
    expect((await sdkCall(r, 'DELETE', `/sdk/v1/recordings/${mine}`, SITE, undefined, { Authorization: `Bearer ${other}` })).status).toBe(403)
  })

  it('has no guest limits unless the owner sets them, then holds count and length', async () => {
    const free = (await makeApp(r, { name: 'Free', mode: 'custom', origins: [SITE] })).app
    const s = await session(r, free.id, SITE)
    expect(s.body.limits).toBeNull()
    for (let i = 0; i < 3; i += 1) expect((await uploadDemo(r, s.body.session, SITE)).done?.status).toBe(200)

    const capped = (await makeApp(r, { name: 'Capped', mode: 'custom', origins: [SITE], guestCount: 1, guestSeconds: 5 })).app
    const c = await session(r, capped.id, SITE, { guest: 'guest-number-one' })
    expect(c.body.limits).toMatchObject({ guestCount: 1, guestSeconds: 5, remaining: 1 })
    const long = await uploadDemo(r, c.body.session, SITE, { durationMs: 60_000 })
    expect(long.created.body.maxMs).toBe(5000)
    expect(long.done?.status).toBe(422)
    expect(long.done?.body.code).toBe('too-long')
    // The count is spent when a recording starts (even a discarded one), so the next start is refused.
    const second = await sdkCall(r, 'POST', '/sdk/v1/recordings', SITE, { kind: 'screen' }, { Authorization: `Bearer ${c.body.session}` })
    expect(second.status).toBe(429)
    expect(second.body.code).toBe('guest-limit')
    // Another guest has its own count.
    const d = await session(r, capped.id, SITE, { guest: 'guest-number-two' })
    expect(d.body.limits.remaining).toBe(1)
    expect((await uploadDemo(r, d.body.session, SITE, { durationMs: 4000 })).done?.status).toBe(200)
  })

  it('shares a finished recording on the relay, brings it to the library on sync, and follows the owner after', async () => {
    const { app } = await makeApp(r, { name: 'Library', mode: 'custom', origins: [SITE] })
    const s = (await session(r, app.id, SITE)).body.session as string
    const { done } = await uploadDemo(r, s, SITE, { title: 'Bug in checkout', durationMs: 18_000 })
    expect(done?.status).toBe(200)
    const video = done!.body as { id: string; shareId: string; shareUrl: string; embedUrl: string; html: string; durationMs: number }
    expect(video.shareUrl).toBe(`${r.origin}/v/${video.shareId}`)
    expect(video.embedUrl).toBe(`${r.origin}/e/${video.shareId}`)
    expect(video.html).toContain(`src="${video.embedUrl}"`)
    // Public at once on the relay.
    expect((await sdkCall(r, 'GET', `/v/${video.shareId}`, undefined)).status).toBe(200)
    const played = await sdkCall(r, 'GET', `/s-api/${video.shareId}/media/video`, undefined)
    expect([200, 206]).toContain(played.status)
    // Not in the library until the sync.
    const lib = r.app.app.features.library
    expect(await lib.exists(video.id)).toBe(false)
    const synced = await r.app.owner('/api/relay/sync', 'POST', {})
    expect(synced.status).toBe(200)
    expect(synced.body.pulled).toBeGreaterThanOrEqual(1)
    const rec = await lib.get(video.id)
    expect(rec).toMatchObject({ title: 'Bug in checkout', durationMs: 18_000, video: 'video.webm' })
    expect(rec.summary).toContain(SITE)
    expect((await stat(path.join(lib.folder(video.id), 'video.webm'))).size).toBe((await readFile(path.resolve('demos/self-tour/video.webm'))).length)
    // The same share, now tracked as published from this computer.
    expect((await getShare(lib, video.id))?.shareId).toBe(video.shareId)
    const status = await r.app.owner('/api/relay')
    expect(status.body.published.map((p: { recordingId: string }) => p.recordingId)).toContain(video.id)
    // A second sync adds nothing twice.
    expect((await r.app.owner('/api/relay/sync', 'POST', {})).status).toBe(200)
    expect((await lib.list()).filter((x: { id: string }) => x.id === video.id)).toHaveLength(1)
    // The computer is the source of truth: stop sharing here and the relay link stops.
    const stop = await r.app.owner(`/api/share/recordings/${video.id}`, 'DELETE')
    expect(stop.status).toBe(200)
    await r.app.owner('/api/relay/sync', 'POST', {})
    expect((await sdkCall(r, 'GET', `/v/${video.shareId}`, undefined)).status).toBe(404)
  })

  it('reports the apps to agents in formrec_integrations without any private part', async () => {
    const keyed = (await makeApp(r, { name: 'For agents', mode: 'standard', origins: [SITE] })).app
    const made = await r.app.owner(`/api/integrations/recsdk/apps/${keyed.id}/keys`, 'POST', {})
    expect(made.status).toBe(201)
    expect(made.body.privateKey).toContain('BEGIN PRIVATE KEY')
    const library = r.app.app.features.library
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library, playerBase: 'http://127.0.0.1:8770/' }, '0.5.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const text = ((await client.callTool({ name: 'formrec_integrations', arguments: {} })) as { content: { text: string }[] }).content[0]!.text
    await client.close()
    const report = (JSON.parse(text) as { recorderSdk: { relay: string; script: string; apps: { id: string; name: string; mode: string; keys: { kid: string; alg: string }[]; origins: string[] }[] } }).recorderSdk
    expect(report.relay).toBe(r.origin)
    expect(report.script).toBe(`${r.origin}/sdk/formrec-record-sdk.js`)
    const mine = report.apps.find((x) => x.id === keyed.id)!
    expect(mine).toMatchObject({ name: 'For agents', mode: 'standard', origins: [SITE] })
    expect(mine.keys).toEqual([{ kid: made.body.key.kid, alg: 'ES256' }])
    expect(text).not.toContain('PRIVATE KEY')
    expect(text).not.toContain('BEGIN PUBLIC KEY')
  })
})

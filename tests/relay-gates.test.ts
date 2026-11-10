/** Password and people shares on the relay behave exactly as on the LAN listener (tests/share-listener.test.ts). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'

let r: TestRelay
let t: TestApp
const cookieOf = (x: Reply): string => String(x.headers['set-cookie']?.[0] ?? '').split(';')[0]!
const viewer = (p: string, method = 'GET', body?: unknown, cookie?: string): Promise<Reply> => request(`${r.base}${p}`, method, body, cookie ? { Cookie: cookie } : {})

beforeAll(async () => {
  r = await startTestRelay()
  t = await startTestApp()
  await makeRecording(t, 'gate-bravo-2026-11-10-aaaaaa', 'Bravo tour')
  await makeRecording(t, 'gate-charlie-2026-11-10-bbbbbb', 'Charlie tour')
  await connect(t, r)
})
afterAll(async () => {
  await stopTestApp(t)
  await r.relay.close()
})

describe('gates on the relay', () => {
  it('password shares: hashed on the relay, gated page and media, unlock, cookie', async () => {
    const id = 'gate-bravo-2026-11-10-aaaaaa'
    const made = await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'password', password: 'open sesame' })
    const shareId = made.body.share.shareId
    expect((await t.owner(`/api/relay/recordings/${id}`, 'PUT')).status).toBe(200)
    expect(await readFile(path.join(r.dataDir, 'recordings', id, 'share.json'), 'utf8')).not.toContain('open sesame')
    const gate = await viewer(`/v/${shareId}`)
    expect(gate.text).toContain('data-sv-gate="password"')
    expect(gate.text).not.toContain('The second part')
    expect((await viewer(`/s-api/${shareId}/media/video`)).status).toBe(403)
    expect((await viewer(`/s-api/${shareId}/media/poster`)).status).toBe(403)
    expect((await viewer(`/s-api/${shareId}/unlock`, 'POST', { password: 'wrong' })).status).toBe(401)
    const ok = await viewer(`/s-api/${shareId}/unlock`, 'POST', { password: 'open sesame' })
    expect(ok.status).toBe(200)
    expect(String(ok.headers['set-cookie'])).toMatch(/HttpOnly; Secure; SameSite=Lax/)
    const c = cookieOf(ok)
    expect((await viewer(`/v/${shareId}`, 'GET', undefined, c)).text).toContain('The second part')
    expect((await viewer(`/s-api/${shareId}/media/video`, 'GET', undefined, c)).status).toBe(200)
    expect((await viewer(`/oembed?url=${encodeURIComponent(`${r.base}/v/${shareId}`)}`)).status).toBe(401)
  })

  it('people shares: one-time codes are held by the relay and the owner reads them through the app', async () => {
    const id = 'gate-charlie-2026-11-10-bbbbbb'
    const made = await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'people', people: ['Ana@Example.com'], message: 'For Ana' })
    const shareId = made.body.share.shareId
    await t.owner(`/api/relay/recordings/${id}`, 'PUT')
    await t.owner('/api/relay/sync', 'POST')
    expect((await viewer(`/v/${shareId}`)).text).toContain('data-sv-gate="people"')
    // The people list is the workspace's, pushed: a stranger gets the same answer and no code.
    const stranger = await viewer('/s-api/verify/start', 'POST', { shareId, email: 'eve@evil.example' })
    expect((await t.owner(`/api/relay/recordings/${id}`)).body.codes).toEqual([])
    const start = await viewer('/s-api/verify/start', 'POST', { shareId, email: 'ana@example.com' })
    expect(start.body.note).toBe(stranger.body.note)
    const codes = (await t.owner(`/api/relay/recordings/${id}`)).body.codes
    expect(codes).toHaveLength(1)
    expect(codes[0].email).toBe('ana@example.com')
    expect((await viewer('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code === '000000' ? '111111' : '000000' })).status).toBe(401)
    const fin = await viewer('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code })
    expect(fin.status).toBe(200)
    const c = cookieOf(fin)
    expect((await viewer(`/v/${shareId}`, 'GET', undefined, c)).text).toContain('Charlie tour')
    expect((await viewer('/', 'GET', undefined, c)).text).toContain(`data-sv-listed="${shareId}"`)
    expect((await viewer('/')).text).not.toContain(`data-sv-listed="${shareId}"`)
    expect((await viewer('/s-api/verify/finish', 'POST', { email: 'ana@example.com', code: codes[0].code })).status).toBe(401)
  })

  it('the front page lists no recording to a stranger, listed or not: listed shares stay on the LAN', async () => {
    const id = 'gate-bravo-2026-11-10-aaaaaa'
    await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link', listed: true })
    await t.owner(`/api/relay/recordings/${id}`, 'PUT')
    const front = (await viewer('/')).text
    expect(front).toContain('data-sv-public')
    expect(front).not.toContain('Bravo tour')
    expect(front).not.toContain('Charlie tour')
  })
})

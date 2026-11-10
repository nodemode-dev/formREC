/**
 * The zoom feature's connection to Zoom, against a local fake that checks the shapes Zoom documents: the
 * Server-to-Server token request, the recordings list with paging (30 per page, next_page_token), token reuse and
 * token refresh (expiry, and a 401), the General app's PKCE sign-in through a loopback redirect, and secrets that are
 * private and write-only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { ACCOUNT, CLIENT, connectS2S, makeMedia, SECRET, startFakeZoom, startTestApp, stopTestApp, type FakeMeeting, type FakeZoom, type TestApp } from './zoom-kit.js'

const now = Date.now()
const iso = (daysAgo: number): string => new Date(now - daysAgo * 86_400_000).toISOString()
const meetings: FakeMeeting[] = Array.from({ length: 35 }, (_, i) => ({ uuid: `uuid-${i}`, id: 1000 + i, topic: `Meeting ${i}`, start: iso(i * 0.5 + 0.2), minutes: 30 }))

let z: FakeZoom
let t: TestApp

beforeAll(async () => {
  z = await startFakeZoom(await makeMedia(), meetings)
  t = await startTestApp()
}, 60_000)

afterAll(async () => {
  await stopTestApp(t)
  await z.close()
})

describe('Server-to-Server OAuth', () => {
  it('asks for a token the way Zoom documents and reports the connection without any secret', async () => {
    const r = await connectS2S(t, z)
    expect(r.status).toBe(200)
    expect(r.body.connected).toBe(true)
    expect(z.tokens.issued).toBe(1)
    expect(z.tokens.basic[0]).toBe(`Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString('base64')}`)
    expect(z.requests.some((q) => q.startsWith('POST /oauth/token'))).toBe(true)
    expect(r.text).not.toContain(SECRET)
    expect(r.body.hasSecret).toBe(true)
    expect(r.body.clientSecret).toBeUndefined()
    const again = await t.owner('/api/zoom')
    expect(again.text).not.toContain(SECRET)
    expect(again.text).not.toContain('access-1')
  })

  it('keeps the secret and the tokens private on disk (0600 in a 0700 folder)', async () => {
    const dir = path.join(t.dataDir, 'zoom')
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    for (const f of ['secrets.json', 'settings.json']) expect((await stat(path.join(dir, f))).mode & 0o777).toBe(0o600)
    expect(await readFile(path.join(dir, 'settings.json'), 'utf8')).not.toContain(SECRET)
    expect(await readFile(path.join(dir, 'secrets.json'), 'utf8')).toContain(SECRET)
  })

  it('lists 30 meetings a page and follows next_page_token for the rest', async () => {
    const issuedBefore = z.tokens.issued
    const from = iso(30).slice(0, 10)
    const to = iso(0).slice(0, 10)
    const first = await t.owner(`/api/zoom/recordings?from=${from}&to=${to}`)
    expect(first.status).toBe(200)
    expect(first.body.meetings).toHaveLength(30)
    expect(first.body.pageSize).toBe(30)
    expect(first.body.nextPageToken).toBeTruthy()
    expect(first.body.meetings[0]).toMatchObject({ topic: 'Meeting 0', hasVideo: true, imported: false })
    const second = await t.owner(`/api/zoom/recordings?from=${from}&to=${to}&next=${encodeURIComponent(first.body.nextPageToken)}`)
    expect(second.body.meetings).toHaveLength(5)
    expect(second.body.nextPageToken).toBeUndefined()
    const asked = z.requests.filter((q) => q.includes('/v2/users/host%40example.com/recordings'))
    expect(asked[0]).toContain(`from=${from}`)
    expect(asked[0]).toContain('page_size=30')
    expect(asked[1]).toContain('next_page_token=')
    expect(z.tokens.issued).toBe(issuedBefore)
  })

  it('asks for a new token when the stored one has expired, and again after a 401', async () => {
    z.expiresIn = 30
    expect((await t.owner('/api/zoom/test', 'POST')).status).toBe(200)
    const issued = z.tokens.issued
    expect((await t.owner('/api/zoom/recordings')).status).toBe(200)
    expect(z.tokens.issued).toBe(issued + 1)
    z.expiresIn = 3600
    expect((await t.owner('/api/zoom/test', 'POST')).status).toBe(200)
    const good = z.tokens.issued
    z.valid.clear()
    const r = await t.owner('/api/zoom/recordings')
    expect(r.status).toBe(200)
    expect(z.tokens.issued).toBe(good + 1)
  })

  it('says plainly when Zoom refuses the credentials', async () => {
    const bad = await t.owner('/api/zoom/settings', 'PUT', { clientSecret: 'wrong' })
    expect(bad.status).toBe(200)
    const r = await t.owner('/api/zoom/test', 'POST')
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/Zoom refused the sign-in: Invalid client_id or client_secret/)
    expect((await t.owner('/api/zoom')).body.connected).toBe(false)
    await connectS2S(t, z)
  })

  it('refuses a download link that is not on a Zoom address', async () => {
    const { downloadText } = await import('../src/features/zoom/client.js')
    await expect(downloadText(t.dataDir, 'https://evil.example.com/file')).rejects.toThrow(/not a Zoom address/)
    await expect(downloadText(t.dataDir, 'http://evil.example.com/file')).rejects.toThrow(/not https/)
  })
})

describe('General app with PKCE', () => {
  it('signs in through a loopback redirect, checks state, sends the verifier and refreshes with the rotated token', async () => {
    const put = await t.owner('/api/zoom/settings', 'PUT', { method: 'oauth', clientId: CLIENT, endpoints: { oauth: z.base, api: `${z.base}/v2` } })
    expect(put.status).toBe(200)
    expect((await t.owner('/api/zoom')).body.connected).toBe(false)
    const begun = await t.owner('/api/zoom/connect', 'POST')
    expect(begun.status).toBe(200)
    const auth = new URL(begun.body.authUrl)
    expect(auth.origin + auth.pathname).toBe(`${z.base}/oauth/authorize`)
    expect(auth.searchParams.get('response_type')).toBe('code')
    expect(auth.searchParams.get('client_id')).toBe(CLIENT)
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    const redirect = new URL(auth.searchParams.get('redirect_uri')!)
    expect(redirect.hostname).toBe('127.0.0.1')
    z.codes.set('the-code', { challenge: auth.searchParams.get('code_challenge')! })

    const wrong = await fetch(`${redirect.origin}/?code=the-code&state=nope`)
    expect(wrong.status).toBe(400)
    expect((await t.owner('/api/zoom/connect')).body.state).toBe('waiting')
    const done = await fetch(`${redirect.origin}/?code=the-code&state=${auth.searchParams.get('state')}`)
    expect(done.status).toBe(200)
    expect((await t.owner('/api/zoom/connect')).body.state).toBe('done')
    expect((await t.owner('/api/zoom')).body.connected).toBe(true)

    z.valid.clear()
    const r = await t.owner('/api/zoom/recordings')
    expect(r.status).toBe(200)
    expect(z.tokens.refreshes).toBe(1)
    const again = await t.owner('/api/zoom/test', 'POST')
    expect(again.status).toBe(200)
    expect(z.tokens.refreshes).toBe(2)
    expect(await readFile(path.join(t.dataDir, 'zoom', 'secrets.json'), 'utf8')).toContain('refresh-2')
  })

  it('turns away a redirect it did not start, and forgets everything on disconnect', async () => {
    const begun = await t.owner('/api/zoom/connect', 'POST')
    const redirect = new URL(new URL(begun.body.authUrl).searchParams.get('redirect_uri')!)
    expect((await fetch(`${redirect.origin}/?code=x&state=forged`)).status).toBe(400)
    expect((await t.owner('/api/zoom', 'DELETE')).body.connected).toBe(false)
    const secrets = JSON.parse(await readFile(path.join(t.dataDir, 'zoom', 'secrets.json'), 'utf8'))
    expect(secrets).toEqual({})
    expect(ACCOUNT).toBeTruthy()
  })
})

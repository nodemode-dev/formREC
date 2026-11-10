/**
 * Google Calendar and Microsoft Graph through the meetings feature, against a local fake that checks the request shapes
 * the vendors document: the PKCE authorization request through a loopback redirect (S256 challenge, state, scope), the
 * token exchange (code_verifier that matches the challenge, client secret for Google and none for Microsoft), the
 * refresh grant, events.list (timeMin, timeMax, singleEvents, orderBy, maxResults, pageToken) and calendarView
 * (startDateTime, endDateTime, $top, the Prefer header, @odata.nextLink), plus the merged list with auto-record decisions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const TOKEN = 'c'.repeat(40)
let app: App
let base: string
let fake: Fake
let challenges: Record<string, string> = {}
let tokenForms: URLSearchParams[] = []
let expiresIn = 3600
let refreshFails = false

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api/${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000)
const iso = (d: Date) => d.toISOString()
const graphTime = (d: Date) => `${d.toISOString().slice(0, 19)}.0000000`

/** Run the sign-in the way a browser would: open authUrl, then follow the redirect to the loopback listener. */
async function signIn(provider: 'google' | 'microsoft'): Promise<URL> {
  const started = await api('POST', `meetings/accounts/${provider}/connect`)
  expect(started.status).toBe(200)
  const auth = new URL(started.body.authUrl as string)
  const redirect = new URL(auth.searchParams.get('redirect_uri')!)
  challenges[provider] = auth.searchParams.get('code_challenge')!
  const back = await fetch(`${redirect.origin.replace('localhost', '127.0.0.1')}/?code=code-${provider}&state=${auth.searchParams.get('state')}`)
  expect(back.status).toBe(200)
  for (let i = 0; i < 30; i++) {
    const s = await api('GET', `meetings/accounts/${provider}/status`)
    if (s.body.state === 'done') return auth
    if (s.body.state === 'failed') throw new Error(s.body.error)
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('sign-in did not finish')
}

beforeAll(async () => {
  fake = await fakeServices()
  const dataDir = await tempDir('formrec-mc-')
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

  const token = (provider: 'google' | 'microsoft') => (s: { body: string }) => {
    const form = new URLSearchParams(s.body)
    tokenForms.push(form)
    if (form.get('grant_type') === 'refresh_token' && refreshFails) return { status: 400, json: { error: 'invalid_grant' } }
    if (form.get('grant_type') === 'authorization_code') {
      const verifier = form.get('code_verifier') ?? ''
      const ok = createHash('sha256').update(verifier).digest('base64url') === challenges[provider]
      if (!ok || form.get('code') !== `code-${provider}`) return { status: 400, json: { error: 'invalid_grant', error_description: 'bad verifier' } }
    }
    return { json: { access_token: `access-${provider}-${tokenForms.length}`, refresh_token: `refresh-${provider}`, expires_in: expiresIn, token_type: 'Bearer', scope: 'x' } }
  }
  fake.on('POST /google/token', token('google'))
  fake.on('POST /ms/token', token('microsoft'))
  const google = [
    { id: 'g1', status: 'confirmed', summary: 'Design review', start: { dateTime: iso(at(-10)) }, end: { dateTime: iso(at(20)) }, hangoutLink: 'https://meet.google.com/abc-defg-hij', organizer: { email: 'ada@acme.com', displayName: 'Ada' }, attendees: [{ email: 'ada@acme.com' }, { email: 'me@acme.com', self: true, responseStatus: 'accepted' }, { email: 'room-4@resource.calendar.google.com', resource: true }, { email: 'bob@acme.com' }] },
    { id: 'g2', status: 'confirmed', summary: 'One to one', start: { dateTime: iso(at(120)) }, end: { dateTime: iso(at(150)) }, conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+1' }, { entryPointType: 'video', uri: 'https://acme.zoom.us/j/123456789' }] }, attendees: [{ email: 'me@acme.com', self: true }, { email: 'carol@acme.com' }] },
    { id: 'g3', status: 'confirmed', summary: 'Customer call', start: { dateTime: iso(at(-60 * 24 * 3)) }, end: { dateTime: iso(at(-60 * 24 * 3 + 30)) }, description: 'Join https://teams.microsoft.com/l/meetup-join/xyz', attendees: [{ email: 'me@acme.com', self: true }, { email: 'dan@client.org' }] },
    { id: 'g4', status: 'cancelled', summary: 'Cancelled', start: { dateTime: iso(at(30)) }, end: { dateTime: iso(at(60)) } },
    { id: 'g5', status: 'confirmed', summary: 'Declined one', start: { dateTime: iso(at(200)) }, end: { dateTime: iso(at(230)) }, attendees: [{ email: 'me@acme.com', self: true, responseStatus: 'declined' }] },
  ]
  fake.on('GET /google/calendar/v3/calendars/primary/events', (s) => {
    const q = new URL(s.path, 'http://x').searchParams
    if (!q.get('pageToken')) return { json: { kind: 'calendar#events', items: google.slice(0, 2), nextPageToken: 'page-2' } }
    return { json: { kind: 'calendar#events', items: google.slice(2) } }
  })
  fake.on('GET /ms/v1.0/me/calendar/calendarView', (s) => {
    const q = new URL(s.path, 'http://x').searchParams
    if (!q.get('page')) {
      return { json: { value: [{ id: 'AAMk1', subject: 'Planning', isCancelled: false, isAllDay: false, start: { dateTime: graphTime(at(45)), timeZone: 'UTC' }, end: { dateTime: graphTime(at(75)), timeZone: 'UTC' }, isOnlineMeeting: true, onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/abc' }, organizer: { emailAddress: { name: 'Grace', address: 'grace@contoso.com' } }, attendees: [{ type: 'required', emailAddress: { address: 'grace@contoso.com' } }, { type: 'required', emailAddress: { address: 'me@contoso.com' } }, { type: 'required', emailAddress: { address: 'zed@contoso.com' } }] }], '@odata.nextLink': `${fake.base}/ms/v1.0/me/calendar/calendarView?page=2` } }
    }
    return { json: { value: [{ id: 'AAMk2', subject: 'Cancelled', isCancelled: true, start: { dateTime: graphTime(at(10)) }, end: { dateTime: graphTime(at(20)) } }, { id: 'AAMk3', subject: 'External', isCancelled: false, start: { dateTime: graphTime(at(300)) }, end: { dateTime: graphTime(at(330)) }, location: { displayName: 'https://acme.zoom.us/j/987654321' }, attendees: [{ type: 'required', emailAddress: { address: 'me@contoso.com' } }, { type: 'required', emailAddress: { address: 'x@other.com' } }] }] } }
  })
}, 60_000)
afterAll(async () => { await app?.close(); await fake?.close() })

describe('Google Calendar and Microsoft Graph', () => {
  it('signs in with PKCE through a loopback redirect, with the documented requests', async () => {
    await api('PUT', 'meetings/accounts/google', { clientId: 'google-client.apps.example', clientSecret: 'g-secret' })
    await api('PUT', 'meetings/accounts/microsoft', { clientId: '0000aaaa-1111-2222-bbbb-3333cccc4444', tenant: 'contoso.example' })
    await api('PUT', 'meetings/settings', { endpoints: {
      google: { authorize: `${fake.base}/google/authorize`, token: `${fake.base}/google/token`, api: `${fake.base}/google/calendar/v3` },
      microsoft: { authorize: `${fake.base}/ms/authorize`, token: `${fake.base}/ms/token`, api: `${fake.base}/ms/v1.0` },
    } })
    const g = await signIn('google')
    expect(g.pathname).toBe('/google/authorize')
    expect(Object.fromEntries(g.searchParams)).toMatchObject({ client_id: 'google-client.apps.example', response_type: 'code', scope: 'https://www.googleapis.com/auth/calendar.readonly', code_challenge_method: 'S256', access_type: 'offline' })
    expect(g.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(g.searchParams.get('state')!.length).toBeGreaterThanOrEqual(20)
    const gt = tokenForms[0]!
    expect(Object.fromEntries(gt)).toMatchObject({ client_id: 'google-client.apps.example', client_secret: 'g-secret', grant_type: 'authorization_code', code: 'code-google' })
    expect(gt.get('redirect_uri')).toBe(g.searchParams.get('redirect_uri'))

    const m = await signIn('microsoft')
    expect(Object.fromEntries(m.searchParams)).toMatchObject({ client_id: '0000aaaa-1111-2222-bbbb-3333cccc4444', response_type: 'code', scope: 'Calendars.Read offline_access', code_challenge_method: 'S256', response_mode: 'query' })
    expect(m.searchParams.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+$/)
    const mt = tokenForms[1]!
    expect(mt.get('client_secret')).toBeNull()
    expect(mt.get('scope')).toBe('Calendars.Read offline_access')
    const accounts = (await api('GET', 'meetings')).body.accounts
    expect(accounts.google).toMatchObject({ configured: true, connected: true, hasSecret: true })
    expect(JSON.stringify(accounts)).not.toMatch(/g-secret|access-google|refresh-google/)
  })

  it('refuses a redirect with the wrong state, and reports a refused sign-in plainly', async () => {
    const started = await api('POST', 'meetings/accounts/google/connect')
    const auth = new URL(started.body.authUrl)
    const redirect = auth.searchParams.get('redirect_uri')!
    expect((await fetch(`${redirect}/?code=evil&state=nope`)).status).toBe(400)
    await fetch(`${redirect}/?error=access_denied&state=${auth.searchParams.get('state')}`)
    const s = await api('GET', 'meetings/accounts/google/status')
    expect(s.body).toMatchObject({ state: 'failed', error: 'access was not given' })
  })

  it('lists events with the documented requests and merges both calendars with record decisions', async () => {
    fake.seen.length = 0
    await api('PUT', 'meetings/settings', { rule: 'internal-no-1on1' })
    const view = (await api('GET', 'meetings')).body
    expect(view.sources).toEqual(['google', 'microsoft'])
    expect(view.errors).toEqual({})

    const gcalls = fake.seen.filter((s) => s.path.startsWith('/google/calendar/v3/calendars/primary/events'))
    expect(gcalls).toHaveLength(2)
    const q = new URL(gcalls[0]!.path, 'http://x').searchParams
    expect(Object.fromEntries(q)).toMatchObject({ singleEvents: 'true', orderBy: 'startTime', maxResults: '250' })
    const span = (new Date(q.get('timeMax')!).getTime() - new Date(q.get('timeMin')!).getTime()) / 86_400_000
    expect(Math.round(span)).toBe(37)
    expect(gcalls[0]!.headers['authorization']).toMatch(/^Bearer access-google-/)
    expect(new URL(gcalls[1]!.path, 'http://x').searchParams.get('pageToken')).toBe('page-2')

    const mcalls = fake.seen.filter((s) => s.path.startsWith('/ms/v1.0/me/calendar/calendarView'))
    expect(mcalls).toHaveLength(2)
    const mq = new URL(mcalls[0]!.path, 'http://x').searchParams
    expect(mq.get('startDateTime')).toMatch(/Z$/)
    expect(mq.get('endDateTime')).toMatch(/Z$/)
    expect(mq.get('$top')).toBe('100')
    expect(mq.get('$select')).toContain('onlineMeeting')
    expect(mcalls[0]!.headers['prefer']).toBe('outlook.timezone="UTC"')
    expect(mcalls[0]!.headers['authorization']).toMatch(/^Bearer access-microsoft-/)

    const titles = view.meetings.map((m: any) => m.title)
    expect(titles).toEqual(expect.arrayContaining(['Design review', 'One to one', 'Customer call', 'Planning', 'External']))
    expect(titles).not.toContain('Cancelled')
    expect(titles).not.toContain('Declined one')
    const by = (t: string) => view.meetings.find((m: any) => m.title === t)
    expect(by('Design review')).toMatchObject({ joinUrl: 'https://meet.google.com/abc-defg-hij', source: 'google', marked: true, why: 'rule', record: expect.stringMatching(/^#\/record\/meeting\?meeting=m-/) })
    expect(by('One to one')).toMatchObject({ joinUrl: 'https://acme.zoom.us/j/123456789', marked: false })
    expect(by('Customer call')).toMatchObject({ joinUrl: expect.stringContaining('teams.microsoft.com'), marked: false })
    expect(by('Planning')).toMatchObject({ source: 'microsoft', joinUrl: 'https://teams.microsoft.com/l/meetup-join/abc' })
    expect(by('External').joinUrl).toBe('https://acme.zoom.us/j/987654321')
    expect(view.domains).toEqual(expect.arrayContaining(['acme.com']))
    // Everything in the last 30 days is listed, newest last.
    expect(view.meetings.map((m: any) => m.start)).toEqual([...view.meetings.map((m: any) => m.start)].sort())

    // A person's toggle beats the rule and survives a restart of the list.
    const id = by('One to one').id
    await api('PUT', `meetings/meeting/${id}`, { record: true })
    expect((await api('GET', 'meetings')).body.meetings.find((m: any) => m.id === id)).toMatchObject({ marked: true, why: 'toggle' })
    await api('PUT', `meetings/meeting/${id}`, { record: null })
    expect((await api('GET', 'meetings')).body.meetings.find((m: any) => m.id === id).why).toBe('none')
  })

  it('refreshes an expiring access token, and asks to connect again when the refresh is refused', async () => {
    expiresIn = 30
    await api('PUT', 'meetings/accounts/google', { clientId: 'google-client.apps.example' })
    await signIn('google')
    tokenForms = []
    await api('PUT', 'meetings/settings', { rule: 'all' })
    await api('GET', 'meetings')
    const refresh = tokenForms.find((f) => f.get('grant_type') === 'refresh_token')!
    expect(refresh).toBeDefined()
    expect(Object.fromEntries(refresh)).toMatchObject({ client_id: 'google-client.apps.example', client_secret: 'g-secret', refresh_token: 'refresh-google' })
    refreshFails = true
    await api('PUT', 'meetings/settings', { rule: 'internal' })
    const view = (await api('GET', 'meetings')).body
    expect(view.errors.google).toMatch(/connect the calendar again/)
    expect(view.meetings.some((m: any) => m.source === 'microsoft')).toBe(true)
    expect((await api('GET', 'meetings')).body.accounts.google.connected).toBe(false)
    refreshFails = false
  })
})

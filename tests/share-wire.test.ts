/**
 * The share listener's wiring to the other features (0.4.0 fix items 1, 2, 3, 6, 16, 17, 20): view events reach
 * engage's insights, engage answers through /s-api/<shareId>/engage/ as the viewer the page identified, video
 * requests are served at /r/<secret>, CTAs follow engage's switches and timing, the poster and captions come from
 * edit, documents and transcripts' real file names, and /v/<id>?embed=1 is the embeddable player.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { finish, writeTranscript } from '../src/features/transcripts/store.js'
import { viewerIdFor } from '../src/features/engage/store.js'
import { tempDir, TEST_WINDOW, WINDOW_HEADERS } from './helpers.js'

const TOKEN = 'w'.repeat(40)
const WEB = path.resolve('dist/web')
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)])
let app: App
let base: string
let shareBase: string

interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  if (u.protocol === 'https:' && method !== 'GET' && !('Origin' in headers)) headers = { ...headers, Origin: u.origin }
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}`, ...WINDOW_HEADERS })
const viewer = (p: string, method = 'GET', body?: unknown, cookie?: string, extra: Record<string, string> = {}) => request(`${shareBase}${p}`, method, body, { ...(cookie ? { Cookie: cookie } : {}), ...extra })
const cookieOf = (r: Reply, name: string): string => (r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`)) ?? ''

async function recording(id: string, title: string): Promise<string> {
  const dir = await app.features.library.prepare(id)
  await writeFile(path.join(dir, 'video.webm'), WEBM)
  await app.features.library.save({ formrec: 1, id, title, summary: 'About it', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 20_000, chapters: [] })
  // The recording's own captions (the library writes captions.vtt from chapters on save; these stand in for a take's).
  await writeFile(path.join(dir, 'captions.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nThe old captions\n')
  const made = await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })
  expect(made.status).toBe(200)
  return made.body.share.shareId as string
}

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir('formrec-share-wire-'), token: TOKEN, webDir: WEB, windowKey: TEST_WINDOW })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.body.listener.port}`
  // These tests are about guests: the workspace's "viewers sign in to comment" rule is off (viewer-auth-*.test.ts covers it on).
  expect((await owner('/api/workspace/policy', 'PATCH', { commentsNeedEmail: false })).status).toBe(200)
})
afterAll(async () => {
  await runtimeFor(app.features).stop()
  await app.close()
})

describe('share listener wiring', () => {
  it('item 1: view events posted to a share page are counted by engage insights', async () => {
    const id = await recording('ins-2026-11-10-aaaaaa', 'Insights')
    const visit = 'visit0000wire'
    for (const e of [{ type: 'view', atMs: 0 }, { type: 'play', atMs: 0 }, { type: 'progress', atMs: 10_000, percent: 50 }, { type: 'complete', atMs: 20_000, percent: 100 }]) {
      expect((await viewer(`/s-api/${id}/events`, 'POST', { ...e, visit })).status).toBe(201)
    }
    const ins = await owner('/api/engage/rec/ins-2026-11-10-aaaaaa/insights')
    expect(ins.status).toBe(200)
    expect(ins.body).toMatchObject({ views: 1, uniqueViewers: 1, completionRate: 1 })
  })

  it('item 2: comments, reactions, follow and people go through engage as the page identified the viewer', async () => {
    const recId = 'eg-2026-11-10-bbbbbb'
    const id = await recording(recId, 'Engage <b>tour</b>')
    const page = await viewer(`/v/${id}`)
    expect(page.text).toContain('href="/s/engage.css"')
    expect(page.text).toContain('data-sv-comments')
    expect(page.text).toContain(`"recordingId":"${recId}"`)
    // An anonymous visitor gets an id cookie on first use.
    const state = await viewer(`/s-api/${id}/engage/state`)
    expect(state.status).toBe(200)
    expect(state.body.me.owner).toBe(false)
    const vid = cookieOf(state, 'frs_vid')
    expect(vid).toMatch(/^frs_vid=[A-Za-z0-9_-]{16,40}$/)
    expect(String(state.headers['set-cookie'])).toContain('HttpOnly')
    const made = await viewer(`/s-api/${id}/engage/comments`, 'POST', { text: 'Nice step', atMs: 4000 }, vid)
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ authorName: 'Guest', atMs: 4000, authorId: viewerIdFor({ id: vid.slice('frs_vid='.length) }) })
    expect((await viewer(`/s-api/${id}/engage/reactions`, 'POST', { kind: 'clap', atMs: 5000 }, vid)).status).toBe(201)
    expect((await viewer(`/s-api/${id}/engage/follow`, 'PUT', undefined, vid)).body).toEqual({ following: true })
    expect((await viewer(`/s-api/${id}/engage/comments/${made.body.id}`, 'PATCH', { text: 'Nice step, really' }, vid)).status).toBe(200)
    // Another visitor may not delete it, nor do owner things.
    const other = cookieOf(await viewer(`/s-api/${id}/engage/state`), 'frs_vid')
    expect((await viewer(`/s-api/${id}/engage/comments/${made.body.id}`, 'DELETE', undefined, other)).status).toBe(403)
    expect([403, 404]).toContain((await viewer(`/s-api/${id}/engage/ctas`, 'POST', { label: 'x', url: 'https://example.com/' }, other)).status)
    expect((await viewer(`/s-api/${id}/engage/insights`, 'GET', undefined, other)).status).toBe(404)
    // A write from another site is refused before engage sees it.
    expect((await viewer(`/s-api/${id}/engage/comments`, 'POST', { text: 'x' }, vid, { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await viewer(`/s-api/${id}/engage/../../x`, 'GET')).status).toBe(404)
    // The owner sees it all.
    const own = await owner(`/api/engage/rec/${recId}/state`)
    expect(own.body.comments.map((c: { text: string }) => c.text)).toEqual(['Nice step, really'])
    expect(own.body.reactions[0]).toMatchObject({ kind: 'clap', atMs: 5000 })
    // The email gate: the viewer is the gated email, shown by its name part only.
    expect((await owner(`/api/share/recordings/${recId}`, 'PUT', { requireEmail: 'require' })).status).toBe(200)
    expect((await viewer(`/s-api/${id}/engage/state`)).status).toBe(403)
    const who = cookieOf(await viewer(`/s-api/${id}/identify`, 'POST', { email: 'Ana@Example.com' }), 'frs_id')
    const gated = await viewer(`/s-api/${id}/engage/comments`, 'POST', { text: 'From Ana' }, who)
    expect(gated.status).toBe(201)
    expect(gated.body).toMatchObject({ authorName: 'ana', authorId: viewerIdFor({ email: 'ana@example.com' }) })
    const people = await viewer(`/s-api/${id}/engage/people`, 'GET', undefined, who)
    expect(people.body.some((p: { name: string; email?: string }) => p.name === 'ana' && p.email === undefined)).toBe(true)
  })

  it('item 3: a video request is shown and answered at /r/<secret>', async () => {
    const made = await owner('/api/engage/requests', 'POST', { title: 'Show the <bug>', message: 'Please record it', toName: 'Bo' })
    expect(made.status).toBe(201)
    const secret = made.body.secret as string
    const page = await viewer(`/r/${secret}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('data-sv-request')
    expect(page.text).toContain('Show the &lt;bug&gt;')
    expect(page.text).not.toContain('<bug>')
    expect(String(page.headers['permissions-policy'])).toContain('camera=(self)')
    const json = await viewer(`/r/${secret}`, 'GET', undefined, undefined, { Accept: 'application/json' })
    expect(json.body).toEqual({ title: 'Show the <bug>', message: 'Please record it', toName: 'Bo', status: 'open' })
    expect((await viewer(`/r/${secret}?durationMs=1000`, 'POST', WEBM, undefined, { 'Content-Type': 'video/webm', Origin: 'https://evil.example' })).status).toBe(403)
    expect((await viewer(`/r/${secret}?durationMs=1000`, 'POST', Buffer.from('not a webm at all, sorry'), undefined, { 'Content-Type': 'video/webm' })).status).toBe(400)
    const sent = await viewer(`/r/${secret}?durationMs=1500&note=Here%20it%20is&name=Bo%20Smith`, 'POST', WEBM, undefined, { 'Content-Type': 'video/webm' })
    expect(sent.status).toBe(201)
    const rec = await app.features.library.get(sent.body.recordingId)
    expect(rec).toMatchObject({ title: 'Show the <bug>', summary: 'Here it is', durationMs: 1500 })
    const list = await owner('/api/engage/requests')
    expect(list.body.find((r: { id: string }) => r.id === made.body.id)).toMatchObject({ status: 'fulfilled', fulfilledBy: 'Bo Smith', recordingId: rec.id })
    // Answered once; unknown secrets are not found.
    expect((await viewer(`/r/${secret}`, 'POST', WEBM, undefined, { 'Content-Type': 'video/webm' })).status).toBe(404)
    const done = await viewer(`/r/${secret}`)
    expect(done.text).toContain('data-sv-request="fulfilled"')
    expect(done.text).not.toContain('data-sv-req-record')
    // A closed request is gone.
    const other = await owner('/api/engage/requests', 'POST', { title: 'Closed one' })
    expect((await owner(`/api/engage/requests/${other.body.id}`, 'DELETE')).status).toBe(200)
    expect((await viewer(`/r/${other.body.secret}`)).status).toBe(404)
    expect((await viewer('/r/short')).status).toBe(404)
  })

  it('item 6: only enabled, accepted CTAs reach the page, with their timing', async () => {
    const recId = 'cta-2026-11-10-cccccc'
    const id = await recording(recId, 'CTAs')
    const add = async (body: unknown) => (await owner(`/api/engage/rec/${recId}/ctas`, 'POST', body)).body
    await add({ label: 'Always', url: 'https://example.com/a' })
    await add({ label: 'Later', url: 'https://example.com/w', show: 'window', startMs: 5000, endMs: 9000 })
    await add({ label: 'Closing', url: 'https://example.com/e', show: 'end' })
    await add({ label: 'Off', url: 'https://example.com/off', enabled: false })
    // A suggested CTA (as engage's suggest makes them: source 'suggested', enabled false).
    const engageFile = path.join(app.features.library.folder(recId), 'engage.json')
    const value = JSON.parse(await readFile(engageFile, 'utf8'))
    value.ctas.push({ id: 'cta-suggested1', label: 'Suggested', url: 'https://example.com/s', show: 'whole', style: 'primary', source: 'suggested', enabled: false })
    await writeFile(engageFile, JSON.stringify(value))
    const page = (await viewer(`/v/${id}`)).text
    const ctas = [...page.matchAll(/<a class="sv-cta"[^>]*>([^<]*)<\/a>/g)].map((m) => ({ tag: m[0], label: m[1] }))
    expect(ctas.map((c) => c.label)).toEqual(['Always', 'Later', 'Closing'])
    expect(ctas[0]!.tag).not.toContain('data-sv-cta-off')
    expect(ctas[1]!.tag).toContain('data-sv-cta-show="window" data-sv-cta-start="5000" data-sv-cta-end="9000" data-sv-cta-off')
    expect(ctas[2]!.tag).toContain('data-sv-cta-show="end"')
    expect(ctas[2]!.tag).toContain('data-sv-cta-off')
    expect(ctas[0]!.tag).toMatch(/data-sv-cta-id="[A-Za-z0-9_-]+"/)
  })

  it('items 16 and 17: posters by their real names, no quality switch, transcripts.json and its captions', async () => {
    const recId = 'media-2026-11-10-dddddd'
    const id = await recording(recId, 'Media')
    const dir = app.features.library.folder(recId)
    expect((await viewer(`/s-api/${id}/media/poster`)).status).toBe(404)
    await writeFile(path.join(dir, 'documents-poster.png'), PNG)
    let poster = await viewer(`/s-api/${id}/media/poster`)
    expect(poster.status).toBe(200)
    expect(poster.headers['content-type']).toBe('image/png')
    await writeFile(path.join(dir, 'edit-thumb.png'), Buffer.concat([PNG, Buffer.from('edit')]))
    poster = await viewer(`/s-api/${id}/media/poster`)
    expect(poster.text.endsWith('edit')).toBe(true)
    let page = (await viewer(`/v/${id}`)).text
    expect(page).toContain('"qualities":[]')
    expect(page).toContain(`poster="/s-api/${id}/media/poster"`)
    expect((await viewer(`/s-api/${id}/media/proxy`)).status).toBe(404)
    // Before a transcript: the recording's own captions.
    expect(page).toContain('The old captions')
    // A transcript: its segments on the page, transcript.vtt as the caption track.
    await writeTranscript(app.features.library, recId, finish({
      language: 'en', engine: 'test', edited: false, durationMs: 20_000,
      words: [{ text: 'Hello', startMs: 2000, endMs: 2400 }, { text: 'transcribed', startMs: 2500, endMs: 3200 }, { text: 'world', startMs: 3300, endMs: 3800 }],
    }))
    page = (await viewer(`/v/${id}`)).text
    expect(page).toContain('Hello transcribed world')
    expect(page).not.toContain('The old captions')
    expect(page).toContain(`src="/s-api/${id}/media/captions.vtt"`)
    const vtt = await viewer(`/s-api/${id}/media/captions.vtt`)
    expect(vtt.text).toContain('Hello transcribed world')
    // "Show to viewers" off: no transcript panel; the captions stay for viewers who cannot hear.
    expect((await owner(`/api/transcripts/${recId}/visibility`, 'PUT', { hidden: true })).status).toBe(200)
    page = (await viewer(`/v/${id}`)).text
    expect(page).not.toContain('Hello transcribed world')
    expect(page).toContain('data-sv-track')
    expect((await viewer(`/s-api/${id}/media/captions.vtt`)).text).toContain('Hello transcribed world')
  })

  it('item 20: /v/<id>?embed=1 is the embed player, and formrec-embed.js is the one helper served', async () => {
    const id = await recording('embed-2026-11-10-eeeeee', 'Embed')
    const page = await viewer(`/v/${id}?embed=1`)
    expect(page.text).toContain('data-mode="embed"')
    expect(String(page.headers['content-security-policy'])).toContain('frame-ancestors *')
    expect((await viewer('/s/formrec-embed.js')).text).toContain('formrec-embed')
    expect((await viewer('/s/share-embed.js')).status).toBe(404)
    expect((await viewer('/s/engage.css')).status).toBe(200)
  })
})

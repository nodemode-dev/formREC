import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { insertSnippet, meetingId } from '../src/apps/google.js'
import { appById } from '../src/apps/index.js'
import { parseDeepLink } from '../src/features/documents/deeplink.js'
import { meetingsFrom } from '../src/features/integrations/calendar.js'
import { goodClaims, fakeJwks, makeCtx, makeSigner, shared, signToken, BASE, type Rig, type Signer } from './apps-google-ctx.js'

const NOW = new Date('2026-11-10T12:00:00Z')
const servers: Server[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))) })

async function start(): Promise<{ origin: string; signer: Signer; rig: Rig; token: string }> {
  const signer = makeSigner()
  const jwks = await fakeJwks([signer])
  const rig = await makeCtx(jwks.port, NOW)
  const app = appById('google')!
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const parts = url.pathname.split('/').filter(Boolean).slice(2)
    app.handle!(req, res, parts, url, rig.ctx).then((done) => { if (!done) { res.writeHead(404); res.end() } }, () => { res.writeHead(500); res.end() })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  servers.push(server, jwks.server)
  const addr = server.address()
  return { origin: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`, signer, rig, token: signToken(signer, goodClaims(NOW)) }
}

const get = (origin: string, path: string, token?: string) => fetch(origin + path, token ? { headers: { Authorization: `Bearer ${token}` } } : {})

describe('Google add-on endpoints over real shares', () => {
  it('is listed as an app with the audience and domain fields', () => {
    expect(appById('google')).toMatchObject({ id: 'google', folder: 'apps/google' })
    expect(appById('google')!.fields.map((f) => f.key)).toEqual(['audience', 'domain'])
  })

  it('refuses calls without a valid token', async () => {
    const t = await start()
    expect((await get(t.origin, '/apps/google/recent')).status).toBe(401)
    expect((await get(t.origin, '/apps/google/recent', 'a.b.c')).status).toBe(401)
    expect((await get(t.origin, '/apps/google/nothing', t.token)).status).toBe(404)
  })

  it('previews an open share fully and hides a protected share', async () => {
    const t = await start()
    const open = await shared(t.rig.library, 'tour', 'Quarterly plan', 'link')
    const closed = await shared(t.rig.library, 'secret', 'Salary talks', 'password')
    const a = await (await get(t.origin, `/apps/google/preview?url=${encodeURIComponent(`${BASE}/v/${open}`)}`, t.token)).json()
    expect(a).toMatchObject({ preview: true, title: 'Quarterly plan', summary: 'About Quarterly plan', durationMs: 65_000, posterUrl: `${BASE}/v/${open}/poster.jpg` })
    const b = await (await get(t.origin, `/apps/google/preview?url=${encodeURIComponent(`${BASE}/v/${closed}`)}`, t.token)).json()
    expect(b).toMatchObject({ preview: false, title: 'FormRec recording', summary: '' })
    expect(JSON.stringify(b)).not.toContain('Salary')
    expect(b.posterUrl).toBeUndefined()
    expect(b.gifUrl).toBeUndefined()
    expect((await get(t.origin, `/apps/google/preview?url=${encodeURIComponent('https://elsewhere.example.com/v/' + open)}`, t.token)).status).toBe(404)
    const list = await (await get(t.origin, '/apps/google/recent?limit=5', t.token)).json()
    expect(list.recorder).toBe('formrec://record')
    expect(list.recordings.map((r: { title: string }) => r.title).sort()).toEqual(['FormRec recording', 'Quarterly plan'])
  })

  it('builds the email snippet with the GIF sized and linked to the page', async () => {
    const t = await start()
    const id = await shared(t.rig.library, 'tour', 'Fish & <chips>', 'link')
    const closed = await shared(t.rig.library, 'secret', 'Hidden', 'password')
    const r = await (await get(t.origin, `/apps/google/insert?shareId=${id}`, t.token)).json()
    expect(r.html).toContain(`<a href="${BASE}/v/${id}" target="_blank"><img src="${BASE}/v/${id}/preview.gif" alt="Fish &amp; &lt;chips&gt;" width="480" height="270"`)
    expect(r.html).toContain('(1:05)')
    expect(r.html).not.toContain('<chips>')
    expect(r.text).toBe(`Fish & <chips> (1:05): ${BASE}/v/${id}`)
    const hidden = await (await get(t.origin, `/apps/google/insert?shareId=${closed}`, t.token)).json()
    expect(hidden.html).toBe(`<p><a href="${BASE}/v/${closed}">FormRec recording</a></p>`)
    expect((await get(t.origin, '/apps/google/insert?shareId=nope', t.token)).status).toBe(400)
    expect((await get(t.origin, `/apps/google/insert?shareId=${'a'.repeat(22)}`, t.token)).status).toBe(404)
    expect(insertSnippet({ url: 'https://x/v/1', shareId: '1', embedUrl: '', preview: true, title: 'T', summary: '', durationMs: 0, width: 300, height: 100, createdAt: '' }).html).not.toContain('<img')
  })

  it('gives a calendar event the deep link the studio and the calendar feed agree on', async () => {
    const t = await start()
    const start_ = Date.parse('2026-11-12T15:00:00Z')
    const r = await (await get(t.origin, `/apps/google/event?eventId=abc123def&start=${start_}&title=Design%20review`, t.token)).json()
    expect(r.title).toBe('Design review')
    expect(parseDeepLink(r.deepLink)).toEqual({ action: 'route', hash: `#/record/meeting?meeting=${r.meeting}`, target: 'record', id: r.meeting })
    const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:abc123def@google.com', 'DTSTART:20261112T150000Z', 'DTEND:20261112T160000Z', 'SUMMARY:Design review', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const [m] = meetingsFrom(ics, new Date('2026-11-10T00:00:00Z'), new Date('2026-11-30T00:00:00Z'))
    expect(m!.id).toBe(meetingId('abc123def', start_))
    expect(m!.record).toBe(parseDeepLink(r.deepLink).action === 'route' ? (parseDeepLink(r.deepLink) as { hash: string }).hash : '')
    const open = await get(t.origin, `/apps/google/open?link=${encodeURIComponent(r.deepLink)}`)
    expect(open.status).toBe(200)
    expect(await open.text()).toContain(`href="${r.deepLink}"`)
    expect((await get(t.origin, `/apps/google/open?link=${encodeURIComponent('javascript:alert(1)')}`)).status).toBe(400)
    expect((await get(t.origin, '/apps/google/event?eventId=../x', t.token)).status).toBe(400)
  })
})

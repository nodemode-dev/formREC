import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { notionApp, unfurlAttributes } from '../src/apps/notion.js'
import { appById } from '../src/apps/index.js'
import { embedLink, notionBlocks, publishPage } from '../src/features/integrations/pages.js'
import { ConnectionsSchema, type Connections } from '../src/features/integrations/connections.js'
import { subjectOf } from '../src/features/integrations/subject.js'
import { publishListener } from '../src/features/share/store.js'
import { get, makeWorld, type World } from './apps-embeds-world.js'

const CLIENT_ID = 'formrec-notion-client-0001'
const SECRET = 'notion-client-secret-0123456789abcdef0123'
const REDIRECT = 'https://www.notion.so/oauth/callback-for-tests'
let w: World
let app: http.Server
let api: string
let open: string
let locked: string

beforeAll(async () => {
  w = await makeWorld()
  open = await w.make('n-open', 'Release notes tour', { privacy: 'link' })
  locked = await w.make('n-lock', 'Locked tour', { privacy: 'password', password: 'correct horse battery' })
  w.config['notion'] = { clientId: CLIENT_ID, clientSecret: SECRET, redirectUri: REDIRECT }
  app = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'https://x.invalid')
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'apps' || parts[1] !== 'notion') return void res.writeHead(404).end()
    notionApp.handle!(req, res, parts.slice(2), url, w.ctx).then((answered) => { if (!answered) res.writeHead(404).end() }, () => res.writeHead(500).end())
  })
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(app.address() as AddressInfo).port}/apps/notion`
})
afterAll(async () => {
  app.close()
  await w.close()
})

const form = (body: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST', body: new URLSearchParams(body).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
})
const basic = (id: string, secret: string) => ({ Authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}` })

async function code(state = 'st4te'): Promise<string> {
  const r = await get(`${api}/oauth/authorize?response_type=code&client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT)}&state=${state}`)
  expect(r.status).toBe(302)
  const to = new URL(r.headers.get('location')!)
  expect(`${to.origin}${to.pathname}`).toBe(REDIRECT)
  expect(to.searchParams.get('state')).toBe(state)
  return to.searchParams.get('code')!
}

async function token(): Promise<string> {
  const r = await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: await code(), redirect_uri: REDIRECT }, basic(CLIENT_ID, SECRET)))
  expect(r.status).toBe(200)
  return r.json.access_token
}

describe('Notion OAuth for the Link Preview (RFC 6749 authorization code)', () => {
  it('is listed with its settings fields and folder', () => {
    expect(appById('notion')).toBe(notionApp)
    expect(notionApp.fields.map((f) => [f.key, Boolean(f.secret)])).toEqual([['clientId', false], ['clientSecret', true], ['redirectUri', false]])
    expect(notionApp.folder).toBe('apps/notion')
  })

  it('authorize verifies the client and the exact redirect URI before redirecting anywhere', async () => {
    const bad = async (q: string) => get(`${api}/oauth/authorize?${q}`)
    const wrongClient = await bad(`response_type=code&client_id=other&redirect_uri=${encodeURIComponent(REDIRECT)}`)
    expect(wrongClient.status).toBe(400)
    expect(wrongClient.headers.get('location')).toBeNull()
    const wrongRedirect = await bad(`response_type=code&client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`)
    expect(wrongRedirect.status).toBe(400)
    expect(wrongRedirect.headers.get('location')).toBeNull()
    expect((await bad(`response_type=code&client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(`${REDIRECT}/x`)}`)).status).toBe(400)
    const wrongType = await bad(`response_type=token&client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT)}&state=s`)
    expect(wrongType.status).toBe(302)
    expect(new URL(wrongType.headers.get('location')!).searchParams.get('error')).toBe('unsupported_response_type')
  })

  it('the token endpoint checks the client secret, the grant type, the redirect URI, and spends the code once', async () => {
    const c = await code()
    const wrongSecret = await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: c, redirect_uri: REDIRECT }, basic(CLIENT_ID, 'wrong-secret')))
    expect(wrongSecret.status).toBe(401)
    expect(wrongSecret.json.error).toBe('invalid_client')
    const wrongClient = await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: c, redirect_uri: REDIRECT }, basic('nobody', SECRET)))
    expect(wrongClient.json).toEqual(wrongSecret.json)
    const wrongGrant = await get(`${api}/oauth/token`, form({ grant_type: 'password', code: c, redirect_uri: REDIRECT }, basic(CLIENT_ID, SECRET)))
    expect(wrongGrant.status).toBe(400)
    expect(wrongGrant.json.error).toBe('unsupported_grant_type')
    const wrongRedirect = await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: c, redirect_uri: 'https://evil.example/cb' }, basic(CLIENT_ID, SECRET)))
    expect(wrongRedirect.json.error).toBe('invalid_grant')
    // A failed exchange spends the code (RFC 6749 section 4.1.2).
    const spent = await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: c, redirect_uri: REDIRECT }, basic(CLIENT_ID, SECRET)))
    expect(spent.json.error).toBe('invalid_grant')
    // The client may also authenticate in the body; a code works once.
    const c2 = await code()
    const ok = await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: c2, redirect_uri: REDIRECT, client_id: CLIENT_ID, client_secret: SECRET }))
    expect(ok.status).toBe(200)
    expect(ok.json).toMatchObject({ token_type: 'bearer' })
    expect(ok.json.access_token).toMatch(/^frn_/)
    expect(ok.json.expires_in).toBeGreaterThan(0)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect((await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: c2, redirect_uri: REDIRECT, client_id: CLIENT_ID, client_secret: SECRET }))).json.error).toBe('invalid_grant')
    expect((await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: 'frc_made-up', redirect_uri: REDIRECT }, basic(CLIENT_ID, SECRET)))).json.error).toBe('invalid_grant')
  })

  it('stores only hashes of codes and tokens', async () => {
    const t = await token()
    const saved = await readFile(`${w.dataDir}/apps/notion/oauth.json`, 'utf8')
    expect(saved).not.toContain(t)
    expect(saved).toContain(createHash('sha256').update(t).digest('hex'))
  })

  it('an app that is not set up refuses rather than redirecting', async () => {
    const saved = w.config['notion']
    w.config['notion'] = {}
    try {
      expect((await get(`${api}/oauth/authorize?response_type=code&client_id=&redirect_uri=`)).status).toBe(503)
      expect((await get(`${api}/oauth/token`, form({ grant_type: 'authorization_code', code: 'x' }))).status).toBe(401)
    } finally {
      w.config['notion'] = saved!
    }
  })
})

describe('Notion unfurl attributes (developers.notion.com/reference/unfurl-attribute-object)', () => {
  it('needs a bearer token from the token endpoint', async () => {
    const link = encodeURIComponent(`${w.base}/v/${open}`)
    const none = await get(`${api}/unfurl?url=${link}`)
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toContain('Bearer')
    expect((await get(`${api}/unfurl?url=${link}`, { headers: { Authorization: 'Bearer frn_made-up' } })).status).toBe(401)
    expect((await get(`${api}/preview-deleted`, { method: 'POST' })).status).toBe(401)
  })

  it('answers the documented array: a title and a dev attribute, a primary plain_text length, embeds with a src_url', async () => {
    const t = await token()
    const auth = { Authorization: `Bearer ${t}` }
    const r = await get(`${api}/unfurl?url=${encodeURIComponent(`${w.base}/e/${open}?t=3s`)}`, { headers: auth })
    expect(r.status).toBe(200)
    const attrs: any[] = r.json.attributes
    const byId = new Map(attrs.map((a) => [a.id, a]))
    expect(new Set(attrs.map((a) => a.id)).size).toBe(attrs.length)
    expect(byId.get('title')).toEqual({ id: 'title', name: 'Title', type: 'inline', inline: { title: { value: 'Release notes tour', section: 'title' } } })
    expect(byId.get('dev')).toEqual({ id: 'dev', name: 'Developer Name', type: 'inline', inline: { plain_text: { value: 'FormRec', section: 'secondary' } } })
    expect(byId.get('duration')).toMatchObject({ type: 'inline', inline: { plain_text: { value: '0:09', section: 'primary' } } })
    expect(byId.get('summary').inline.plain_text).toMatchObject({ section: 'body' })
    expect(byId.get('poster')).toMatchObject({ type: 'embed', embed: { src_url: `${w.base}/s-api/${open}/media/poster`, image: { section: 'entity' } } })
    expect(byId.get('player')).toEqual({ id: 'player', name: 'Player', type: 'embed', embed: { src_url: `${w.base}/e/${open}`, html: { section: 'embed' } } })
    // Only documented types and sections.
    const inlineTypes = ['color', 'date', 'datetime', 'enum', 'plain_text', 'title']
    const embedTypes = ['audio', 'html', 'image', 'video']
    const sections = ['title', 'avatar', 'background', 'body', 'embed', 'entity', 'identifier', 'primary', 'secondary']
    for (const a of attrs) {
      expect(['inline', 'embed']).toContain(a.type)
      const body = a[a.type]
      if (a.type === 'inline') {
        const [kind] = Object.keys(body)
        expect(inlineTypes).toContain(kind)
        expect(sections).toContain(body[kind].section)
      } else {
        expect(typeof body.src_url).toBe('string')
        const kind = Object.keys(body).find((k) => k !== 'src_url')!
        expect(embedTypes).toContain(kind)
        expect(sections).toContain(body[kind].section)
      }
    }
    // A POST with the link in the body is the same call.
    const post = await get(`${api}/unfurl`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `${w.base}/v/${open}` }) })
    expect(post.json.attributes).toEqual(attrs)
    expect((await get(`${api}/unfurl`, { method: 'POST', headers: auth, body: 'not json' })).status).toBe(400)
    expect((await get(`${api}/preview-deleted`, { method: 'POST', headers: auth })).status).toBe(204)
  })

  it('a share with previews hidden unfurls to the generic title only', async () => {
    const t = await token()
    const r = await get(`${api}/unfurl?url=${encodeURIComponent(`${w.base}/v/${locked}`)}`, { headers: { Authorization: `Bearer ${t}` } })
    expect(r.status).toBe(200)
    expect(r.json.attributes.map((a: any) => a.id)).toEqual(['title', 'dev'])
    expect(r.json.attributes[0].inline.title.value).toBe('A FormRec recording')
    expect(r.text).not.toContain('Locked tour')
    expect(r.text).not.toContain('poster')
  })

  it('unknown links and ones that are not ours are 404', async () => {
    const t = await token()
    const h = { headers: { Authorization: `Bearer ${t}` } }
    expect((await get(`${api}/unfurl?url=${encodeURIComponent(`${w.base}/v/AAAAAAAAAAAAAAAAAAAAAA`)}`, h)).status).toBe(404)
    expect((await get(`${api}/unfurl?url=https%3A%2F%2Fexample.com%2F`, h)).status).toBe(404)
    expect((await get(`${api}/unfurl`, h)).status).toBe(404)
  })

  it('uses a video embed when the share offers the MP4, and drops media without a poster', () => {
    const base = { url: 'https://r.test/v/x', shareId: 'x', embedUrl: 'https://r.test/e/x', preview: true, title: 'T', summary: '', durationMs: 3_725_000, width: 1, height: 1, createdAt: '2026-11-01T00:00:00Z' }
    const withVideo = unfurlAttributes({ ...base, videoUrl: 'https://r.test/s-api/x/media/download' })
    expect(withVideo.find((a) => a['id'] === 'player')).toMatchObject({ embed: { src_url: 'https://r.test/s-api/x/media/download', video: { section: 'embed' } } })
    expect(withVideo.map((a) => a['id'])).toEqual(['title', 'dev', 'duration', 'player'])
    expect((withVideo.find((a) => a['id'] === 'duration') as any).inline.plain_text.value).toBe('1:02:05')
  })

  it('the integration configuration folder describes the connection', async () => {
    const c = JSON.parse(await readFile('apps/notion/integration.json', 'utf8'))
    expect(c.oauth.formrecEndpoints.authorize).toContain('/apps/notion/oauth/authorize')
    expect(c.linkPreview.unfurl).toContain('/apps/notion/unfurl')
    expect(await readFile('apps/notion/README.md', 'utf8')).toContain("partner")
  })
})

describe('publishing to Notion puts the share player on the page (integrations crossing share)', () => {
  it('embedLink turns a share page into its player and leaves other links alone', () => {
    const id = 'A'.repeat(22)
    expect(embedLink(`https://r.test/v/${id}`)).toBe(`https://r.test/e/${id}`)
    expect(embedLink(`https://r.test:8773/v/${id}?t=1m20s`)).toBe(`https://r.test:8773/e/${id}?t=1m20s`)
    expect(embedLink(`https://r.test/e/${id}`)).toBe(`https://r.test/e/${id}`)
    expect(embedLink('http://127.0.0.1:8770/#/f/abc')).toBe('http://127.0.0.1:8770/#/f/abc')
    expect(embedLink('https://videos.example.com/demo/')).toBe('https://videos.example.com/demo/')
    expect(embedLink('not a url')).toBe('not a url')
  })

  it('a real share becomes an embed block on its /e/ URL that plays inline, sent to the Notion API shape', async () => {
    await publishListener(w.dataDir, { port: 8773, addresses: ['127.0.0.1'], pid: process.pid })
    const rec = await w.library.get('n-open')
    const subject = await subjectOf(w.library, rec, {})
    expect(subject.link).toBe(`https://127.0.0.1:8773/v/${open}`)
    const blocks = notionBlocks(subject)
    expect(blocks[0]).toEqual({ object: 'block', type: 'embed', embed: { url: `https://127.0.0.1:8773/e/${open}` } })
    // The page link stays the share page, as text.
    expect(JSON.stringify(blocks[1])).toContain(`/v/${open}`)

    // The embed URL is what the share server serves as a frameable player.
    const player = await get(`${w.base}/e/${open}`)
    expect(player.status).toBe(200)
    expect(player.headers.get('content-security-policy')).toContain('frame-ancestors *')

    // And the publish call carries it to the Notion API (a fake of api.notion.com, checked against the documented shapes).
    const seen: { url?: string; headers: http.IncomingHttpHeaders; body?: any }[] = []
    const notion = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'page-1', url: 'https://www.notion.so/page-1' }))
      })
    })
    await new Promise<void>((r) => notion.listen(0, '127.0.0.1', r))
    try {
      const connections: Connections = ConnectionsSchema.parse({
        services: { notion: { token: 'secret_abc', parentPageId: '0123456789abcdef0123456789abcdef', apiBase: `http://127.0.0.1:${(notion.address() as AddressInfo).port}` } },
      })
      const done = await publishPage(connections, 'notion', subject)
      expect(done).toMatchObject({ service: 'notion', url: 'https://www.notion.so/page-1' })
      expect(seen[0]!.url).toBe('/v1/pages')
      expect(seen[0]!.headers['notion-version']).toBe('2022-06-28')
      expect(seen[0]!.body.parent).toEqual({ page_id: '0123456789abcdef0123456789abcdef' })
      expect(seen[0]!.body.children[0]).toEqual({ object: 'block', type: 'embed', embed: { url: `https://127.0.0.1:8773/e/${open}` } })
    } finally {
      notion.close()
      await publishListener(w.dataDir, undefined)
    }
  })
})

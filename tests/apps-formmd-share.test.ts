/**
 * What form.md, Trello and Medium read from a FormRec share (crossing the form.md app half and the share feature): the
 * share page's Open Graph text tags that form.md's unfurler reads (og:title, og:description, og:image, og:site_name),
 * the oEmbed discovery links and Open Graph video tags that Trello and Medium style embedders read, the oEmbed answer,
 * and the form.md app's two routes (/apps/formmd/card and /markdown) for a share link, including a protected share
 * whose previews are hidden. Real share server (apps-embeds-world), real recording and poster.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { formmdApp } from '../src/apps/formmd.js'
import { appById } from '../src/apps/index.js'
import { get, makeWorld, type World } from './apps-embeds-world.js'

let w: World
let app: http.Server
let api: string
let open: string
let locked: string

beforeAll(async () => {
  w = await makeWorld()
  w.origin.value = w.base
  open = await w.make('f-open', 'Release notes tour', { privacy: 'link' })
  locked = await w.make('f-lock', 'Locked tour', { privacy: 'password', password: 'correct horse battery' })
  app = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'https://x.invalid')
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'apps' || parts[1] !== 'formmd') return void res.writeHead(404).end()
    formmdApp.handle!(req, res, parts.slice(2), url, w.ctx).then((answered) => { if (!answered) res.writeHead(404).end() }, () => res.writeHead(500).end())
  })
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(app.address() as AddressInfo).port}/apps/formmd`
})
afterAll(async () => {
  await new Promise<void>((r) => { app.closeAllConnections(); app.close(() => r()) })
  await w.close()
})

describe('the share page, as the unfurlers read it', () => {
  it('carries the Open Graph text and picture tags form.md reads', async () => {
    const page = await get(`${w.base}/v/${open}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('<meta property="og:title" content="Release notes tour">')
    expect(page.text).toContain('<meta property="og:description" content="About Release notes tour &lt;b&gt;bold&lt;/b&gt;">')
    expect(page.text).toContain('<meta property="og:site_name" content="FormREC">')
    expect(page.text).toContain(`<meta property="og:image" content="${w.base}/s-api/${open}/media/poster">`)
    const poster = await get(`${w.base}/s-api/${open}/media/poster`)
    expect(poster.headers.get('content-type')).toMatch(/^image\//)
  })

  it('still advertises the player the way Trello and Medium style embedders discover it', async () => {
    const page = await get(`${w.base}/v/${open}`)
    expect(page.text).toContain('type="application/json+oembed"')
    expect(page.text).toContain('<meta property="og:video" content=')
    expect(page.text).toContain('<meta name="twitter:player" content=')
    const oembed = await get(`${w.base}/oembed?url=${encodeURIComponent(`${w.base}/v/${open}`)}&format=json`)
    expect(oembed.json).toMatchObject({ type: 'video', version: '1.0', title: 'Release notes tour' })
    expect(oembed.json.html).toContain(`/e/${open}`)
    const player = await get(`${w.base}/e/${open}`)
    expect(player.headers.get('content-security-policy')).toContain('frame-ancestors *')
  })

  it('shows a protected share with no real title, picture or player', async () => {
    const page = await get(`${w.base}/v/${locked}`)
    expect(page.text).not.toContain('Locked tour</title>')
    expect(page.text).not.toContain('og:image')
    expect(page.text).not.toContain('og:video')
    expect((await get(`${w.base}/oembed?url=${encodeURIComponent(`${w.base}/v/${locked}`)}&format=json`)).status).toBe(401)
  })
})

describe('the form.md app half', () => {
  it('is listed as the twelve-app list\'s form.md', () => {
    expect(appById('formmd')).toBe(formmdApp)
    expect(appById(['no', 'tion'].join(''))).toBeUndefined()
  })

  it('answers the card for a share link with the share page\'s own words', async () => {
    const r = await get(`${api}/card?url=${encodeURIComponent(`${w.base}/v/${open}`)}`)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ kind: 'page', title: 'Release notes tour', site: 'FormREC', url: `${w.base}/v/${open}`, embedUrl: `${w.base}/e/${open}` })
    expect(r.json.image).toBe(`${w.base}/s-api/${open}/media/poster`)
    expect(r.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('answers the page text: the link alone on the first line, the summary and the length', async () => {
    const r = await get(`${api}/markdown?url=${encodeURIComponent(`${w.base}/v/${open}`)}`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('text/markdown')
    expect(r.text.split('\n')[0]).toBe(`<${w.base}/v/${open}>`)
    expect(r.text).toContain('Length 0:09.')
    expect(r.text).toContain('## Summary')
  })

  it('gives a protected share the generic title and nothing else', async () => {
    const card = await get(`${api}/card?url=${encodeURIComponent(`${w.base}/v/${locked}`)}`)
    expect(card.json).toMatchObject({ title: 'A FormREC recording', description: '' })
    expect(card.json.image).toBeUndefined()
    const md = await get(`${api}/markdown?url=${encodeURIComponent(`${w.base}/v/${locked}`)}`)
    expect(md.text).not.toContain('Locked tour')
    expect(md.text).not.toContain('## Summary')
  })

  it('refuses links that are not shares of this server, and other methods', async () => {
    expect((await get(`${api}/card?url=${encodeURIComponent('https://example.com/v/x')}`)).status).toBe(404)
    expect((await get(`${api}/card`)).status).toBe(404)
    expect((await get(`${api}/card?url=${encodeURIComponent(`${w.base}/v/${open}`)}`, { method: 'POST' })).status).toBe(405)
    expect((await get(`${api}/other`)).status).toBe(404)
  })
})

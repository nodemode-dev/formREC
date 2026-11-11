import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { aspectOf, buildOembed, oembedXml, playerSize } from '../src/features/share/oembed.js'
import { get, makeWorld, type World } from './apps-embeds-world.js'

let w: World
let open: string
let locked: string

beforeAll(async () => {
  w = await makeWorld()
  open = await w.make('open1', 'Billing "tour" & <more>', { privacy: 'link' })
  locked = await w.make('locked1', 'Secret roadmap', { privacy: 'password', password: 'correct horse battery' })
})
afterAll(async () => {
  await w.close()
})

const enc = encodeURIComponent
const link = (id: string) => `${w.origin.value}/v/${id}`

describe('oEmbed per the specification (oembed.com)', () => {
  it('JSON: a video with html, width and height, and thumbnails all together', async () => {
    const r = await get(`${w.base}/oembed?format=json&url=${enc(link(open))}`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('application/json')
    expect(r.json).toMatchObject({ version: '1.0', type: 'video', provider_name: 'FormRec', provider_url: 'https://share.test', title: 'Billing "tour" & <more>', width: 960, height: 540, duration: 9 })
    expect(r.json.html).toBe(`<iframe src="https://share.test/e/${open}" width="960" height="540" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen title="Billing &quot;tour&quot; &amp; &lt;more&gt;"></iframe>`)
    expect(r.json.thumbnail_url).toBe(`https://share.test/s-api/${open}/media/poster`)
    expect(r.json.thumbnail_width).toBeGreaterThan(0)
    expect(r.json.thumbnail_height).toBeGreaterThan(0)
    expect(r.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('XML: text/xml, a root "oembed" and one escaped element per field', async () => {
    const r = await get(`${w.base}/oembed?format=xml&url=${enc(link(open))}`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toMatch(/^text\/xml/)
    expect(r.text.startsWith('<?xml version="1.0" encoding="utf-8" standalone="yes"?>')).toBe(true)
    expect(r.text).toContain('<oembed>')
    expect(r.text.trimEnd().endsWith('</oembed>')).toBe(true)
    expect(r.text).toContain('<type>video</type>')
    expect(r.text).toContain('<version>1.0</version>')
    expect(r.text).toContain('<title>Billing &quot;tour&quot; &amp; &lt;more&gt;</title>')
    // The iframe html is escaped PCDATA, not markup.
    expect(r.text).toContain(`<html>&lt;iframe src=&quot;https://share.test/e/${open}&quot;`)
    expect(r.text).not.toContain('<iframe')
    expect(r.text).toContain('<thumbnail_width>')
  })

  it('the format parameter: json by default, xml on request, 501 for anything else, 404 for a link that is not ours', async () => {
    expect((await get(`${w.base}/oembed?url=${enc(link(open))}`)).json.type).toBe('video')
    expect((await get(`${w.base}/oembed?format=yaml&url=${enc(link(open))}`)).status).toBe(501)
    expect((await get(`${w.base}/oembed?url=${enc(`${w.origin.value}/v/AAAAAAAAAAAAAAAAAAAAAA`)}`)).status).toBe(404)
    expect((await get(`${w.base}/oembed?url=not-a-url`)).status).toBe(404)
    // /e/ links answer too.
    expect((await get(`${w.base}/oembed?url=${enc(`${w.origin.value}/e/${open}`)}`)).status).toBe(200)
  })

  it('maxwidth and maxheight are never exceeded, the aspect kept, thumbnails inside them', async () => {
    const a = await get(`${w.base}/oembed?maxwidth=480&url=${enc(link(open))}`)
    expect(a.json).toMatchObject({ width: 480, height: 270 })
    const b = await get(`${w.base}/oembed?maxwidth=1600&maxheight=300&url=${enc(link(open))}`)
    expect(b.json.height).toBeLessThanOrEqual(300)
    expect(b.json.width).toBeLessThanOrEqual(1600)
    expect(Math.abs(b.json.width / b.json.height - 16 / 9)).toBeLessThan(0.05)
    expect(b.json.thumbnail_height).toBeLessThanOrEqual(300)
    expect(b.json.thumbnail_width).toBeLessThanOrEqual(b.json.width)
    const small = await get(`${w.base}/oembed?maxwidth=120&url=${enc(link(open))}`)
    expect(small.json.width).toBeLessThanOrEqual(120)
    expect(small.json.html).toContain(`width="${small.json.width}"`)
    // Junk bounds are ignored, not trusted.
    const junk = await get(`${w.base}/oembed?maxwidth=abc&maxheight=-5&url=${enc(link(open))}`)
    expect(junk.json).toMatchObject({ width: 960, height: 540 })
  })

  it('a protected share answers 401 (link to it, do not embed it); a gone share 404', async () => {
    const r = await get(`${w.base}/oembed?format=xml&url=${enc(link(locked))}`)
    expect(r.status).toBe(401)
    expect(r.text).not.toContain('Secret roadmap')
  })

  it('the builders: thumbnails only with a poster, the viewport sets the aspect', () => {
    const base = { title: 'T', origin: 'https://r.test', shareId: 'S'.repeat(22), durationMs: 61_500 }
    const plain = buildOembed({ ...base, player: playerSize(aspectOf(undefined), null, null) })
    expect(Object.keys(plain).some((k) => k.startsWith('thumbnail'))).toBe(false)
    expect(plain['duration']).toBe(62)
    const tall = playerSize(aspectOf({ width: 1000, height: 2000 }), '400', '300')
    expect(tall.height).toBeLessThanOrEqual(300)
    expect(tall.width).toBeLessThanOrEqual(400)
    expect(oembedXml({ a: '<&>' })).toContain('<a>&lt;&amp;&gt;</a>')
  })
})

describe('discovery and Open Graph on share pages (oembed.com section 4, ogp.me)', () => {
  it('advertises both oEmbed formats with the full endpoint and url only', async () => {
    const page = await get(`${w.base}/v/${open}`)
    expect(page.status).toBe(200)
    const target = enc(link(open))
    expect(page.text).toContain(`<link rel="alternate" type="application/json+oembed" href="https://share.test/oembed?format=json&amp;url=${target}" title="Billing &quot;tour&quot; &amp; &lt;more&gt;">`)
    expect(page.text).toContain(`<link rel="alternate" type="text/xml+oembed" href="https://share.test/oembed?format=xml&amp;url=${target}" title="Billing &quot;tour&quot; &amp; &lt;more&gt;">`)
    // Following the advertised href (unescaped) works.
    const href = /type="application\/json\+oembed" href="([^"]+)"/.exec(page.text)![1]!.replaceAll('&amp;', '&')
    expect((await get(href.replace('https://share.test', w.base))).json.type).toBe('video')
  })

  it('escapes the title, description and every attribute', async () => {
    const page = await get(`${w.base}/v/${open}`)
    expect(page.text).toContain('<meta property="og:title" content="Billing &quot;tour&quot; &amp; &lt;more&gt;">')
    expect(page.text).toContain('About Billing &quot;tour&quot; &amp; &lt;more&gt; &lt;b&gt;bold&lt;/b&gt;')
    expect(page.text).not.toContain('<b>bold</b>')
    expect(page.text).not.toMatch(/content="[^"]*<[^"]*"/)
  })

  it('Open Graph video tags and the twitter player carry the /e/ player and its size', async () => {
    const page = await get(`${w.base}/v/${open}`)
    const player = `https://share.test/e/${open}`
    for (const tag of [
      `<meta property="og:video" content="${player}">`,
      `<meta property="og:video:url" content="${player}">`,
      `<meta property="og:video:secure_url" content="${player}">`,
      '<meta property="og:video:type" content="text/html">',
      '<meta property="og:video:width" content="960">',
      '<meta property="og:video:height" content="540">',
      '<meta property="og:type" content="video.other">',
      `<meta property="og:image" content="https://share.test/s-api/${open}/media/poster">`,
      '<meta name="twitter:card" content="player">',
      `<meta name="twitter:player" content="${player}">`,
      '<meta name="twitter:player:width" content="960">',
      '<meta name="twitter:player:height" content="540">',
    ]) expect(page.text, tag).toContain(tag)
    const poster = await get(`${w.base}/s-api/${open}/media/poster`)
    expect(poster.status).toBe(200)
  })

  it('on a plain http origin there is no secure_url', async () => {
    w.origin.value = 'http://lan.test:8773'
    try {
      const page = await get(`${w.base}/v/${open}`)
      expect(page.text).toContain('<meta property="og:video" content="http://lan.test:8773/e/')
      expect(page.text).not.toContain('og:video:secure_url')
    } finally {
      w.origin.value = 'https://share.test'
    }
  })

  it('preview false (a password share) shows no title, picture or video tags, but still advertises oEmbed', async () => {
    const page = await get(`${w.base}/v/${locked}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('<meta property="og:title" content="A FormRec recording">')
    expect(page.text).not.toContain('Secret roadmap')
    expect(page.text).not.toContain('og:image')
    expect(page.text).not.toContain('og:video')
    expect(page.text).not.toContain('twitter:player')
    expect(page.text).toContain('<meta name="twitter:card" content="summary">')
    expect(page.text).toContain('application/json+oembed')
    // The poster itself is refused without the password.
    expect((await get(`${w.base}/s-api/${locked}/media/poster`)).status).toBe(403)
  })

  it('the /e/ player carries the same tags', async () => {
    const page = await get(`${w.base}/e/${open}`)
    expect(page.text).toContain('og:video:type')
    expect(page.headers.get('content-security-policy')).toContain('frame-ancestors *')
  })
})

describe('the providers fragment', () => {
  it('is registry-shaped and uses the relay URL scheme', async () => {
    const providers = JSON.parse(await readFile('apps/oembed/providers.json', 'utf8')) as any[]
    expect(providers).toHaveLength(1)
    const p = providers[0]
    expect(p).toMatchObject({ provider_name: 'FormRec' })
    expect(new URL(p.provider_url).protocol).toBe('https:')
    const e = p.endpoints[0]
    const host = new URL(p.provider_url).host
    expect(e.schemes).toEqual([`https://${host}/v/*`, `https://${host}/e/*`])
    expect(e.url).toBe(`https://${host}/oembed`)
    expect(e.discovery).toBe(true)
    expect(e.formats).toEqual(['json', 'xml'])
    expect(await readFile('apps/oembed/INSTALL.md', 'utf8')).toContain('https://github.com/iamcal/oembed')
  })
})

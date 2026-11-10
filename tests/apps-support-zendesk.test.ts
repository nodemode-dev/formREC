import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { zendeskApp, commentHtml, SECRET_HEADER } from '../src/apps/zendesk.js'
import type { AppShareInfo } from '../src/apps/types.js'
import { contextFor, makeLibrary, PUBLIC_BASE, serve, shared, type Served } from './apps-support-helpers.js'

const DIR = path.resolve('apps/zendesk')
const readJson = async (rel: string): Promise<any> => JSON.parse(await readFile(path.join(DIR, rel), 'utf8'))

/** ZAF's documented manifest fields (developer.zendesk.com/documentation/apps/app-developer-guide/manifest/). */
const TOP = ['name', 'author', 'version', 'frameworkVersion', 'location', 'gaID', 'defaultLocale', 'parameters', 'domainWhitelist', 'private', 'requirementsOnly', 'singleInstall', 'signedUrls', 'termsConditionsURL', 'experiments', 'marketingOnly', 'oauth']
const SIDEBAR = ['url', 'autoHide', 'autoLoad', 'flexible', 'signed', 'size']
const PARAM = ['name', 'type', 'required', 'secure', 'default', 'scopes']
const PARAM_TYPES = ['text', 'checkbox', 'url', 'number', 'multiline', 'hidden', 'oauth']
const SCOPES = ['header', 'body', 'url', 'jwt_secret_key', 'jwt_claim', 'basic_auth_username', 'basic_auth_password']

describe('manifest.json against ZAF', () => {
  it('uses only documented fields and has the required ones', async () => {
    const m = await readJson('manifest.json')
    expect(Object.keys(m).filter((k) => !TOP.includes(k))).toEqual([])
    for (const required of ['author', 'frameworkVersion', 'location', 'defaultLocale']) expect(m).toHaveProperty(required)
    expect(m.frameworkVersion).toBe('2.0')
    expect(m.author).toEqual({ name: expect.any(String), email: expect.stringMatching(/@/), url: expect.stringMatching(/^https:\/\//) })
    expect(m.defaultLocale).toMatch(/^[a-z]{2,3}$/)
    expect(typeof m.private).toBe('boolean')
  })

  it('puts the app in the support ticket sidebar with a page that exists', async () => {
    const m = await readJson('manifest.json')
    expect(Object.keys(m.location)).toEqual(['support'])
    expect(Object.keys(m.location.support)).toEqual(['ticket_sidebar'])
    const sidebar = m.location.support.ticket_sidebar
    expect(Object.keys(sidebar).filter((k) => !SIDEBAR.includes(k))).toEqual([])
    expect(sidebar.url).toBe('assets/iframe.html')
    expect((await stat(path.join(DIR, sidebar.url))).isFile()).toBe(true)
    expect(sidebar.url).not.toMatch(/sharedSecret/)
  })

  it('declares the relay address and a secure shared secret limited to headers, whitelisted by domain', async () => {
    const m = await readJson('manifest.json')
    for (const p of m.parameters) {
      expect(Object.keys(p).filter((k) => !PARAM.includes(k))).toEqual([])
      expect(PARAM_TYPES).toContain(p.type)
      for (const s of p.scopes ?? []) expect(SCOPES).toContain(s)
    }
    const byName = Object.fromEntries(m.parameters.map((p: any) => [p.name, p]))
    expect(byName.sharedSecret).toMatchObject({ secure: true, required: true, scopes: ['header'] })
    expect(byName.relayHost.secure).toBeUndefined()
    expect(m.domainWhitelist).toEqual(['{{setting.relayHost}}'])
  })

  it('has translations/en.json with the required app keys within their limits and a label for every parameter', async () => {
    const m = await readJson('manifest.json')
    const en = await readJson('translations/en.json')
    for (const k of ['name', 'short_description', 'long_description', 'installation_instructions']) expect(typeof en.app[k]).toBe('string')
    expect(en.app.short_description.length).toBeLessThanOrEqual(80)
    expect(en.app.long_description.length).toBeLessThanOrEqual(3000)
    expect(en.app.installation_instructions.length).toBeLessThanOrEqual(3000)
    for (const p of m.parameters) expect(en.app.parameters[p.name].label).toEqual(expect.any(String))
  })

  it('keeps the secret out of the browser code: only the placeholder, sent as a secure header', async () => {
    const js = await readFile(path.join(DIR, 'assets/main.js'), 'utf8')
    const html = await readFile(path.join(DIR, 'assets/iframe.html'), 'utf8')
    expect(js).toContain('{{setting.sharedSecret}}')
    expect(js).toContain('secure: true')
    expect(js).toContain("client.invoke('comment.appendHtml'")
    expect(html).toContain('formrec://record')
    expect(html).toContain('https://static.zdassets.com/zendesk_app_framework_sdk/2.0/zaf_sdk.min.js')
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/)
  })
})

describe('main.js helpers', () => {
  async function helpers(): Promise<any> {
    const sandbox: any = { module: { exports: {} }, URL, String, Math, Object }
    vm.runInNewContext(await readFile(path.join(DIR, 'assets/main.js'), 'utf8'), sandbox)
    return sandbox.module.exports
  }

  it('builds a secure request with the placeholder and never a value', async () => {
    const h = await helpers()
    const base = h.relayBase('rec.example.com')
    expect(base).toBe('https://rec.example.com')
    const recent = h.requestOptions(base, 'recent?limit=10')
    expect(recent).toMatchObject({ url: 'https://rec.example.com/apps/zendesk/recent?limit=10', type: 'GET', secure: true, headers: { 'X-FormRec-Secret': '{{setting.sharedSecret}}' } })
    const post = h.requestOptions(base, 'insert', { shareId: 'abc' })
    expect(post).toMatchObject({ type: 'POST', contentType: 'application/json', data: '{"shareId":"abc"}', secure: true })
  })

  it('accepts only a plain host as the relay setting', async () => {
    const h = await helpers()
    for (const bad of ['', 'https://rec.example.com', 'rec.example.com/path', 'a b', 'javascript:alert(1)']) expect(h.relayBase(bad)).toBe('')
    expect(h.relayBase('rec.example.com:8443/')).toBe('https://rec.example.com:8443')
  })

  it('finds this relay\'s share links in comment HTML and ignores others', async () => {
    const h = await helpers()
    const id = 'A'.repeat(22)
    const links = h.shareLinks('https://rec.example.com', [
      `<p><a href="https://rec.example.com/v/${id}"><img src="x"></a></p><a href='https://rec.example.com/e/${id}?t=5'>again</a>`,
      '<a href="https://evil.example.net/v/' + id + '">no</a><a href="https://rec.example.com/api/x">no</a><a href="javascript:1">no</a>',
    ])
    expect(links).toEqual([`https://rec.example.com/v/${id}`, `https://rec.example.com/e/${id}?t=5`])
    expect(h.onRelay('https://rec.example.com', `https://rec.example.com/e/${id}`)).toBe(true)
    expect(h.onRelay('https://rec.example.com', `https://evil.example.net/e/${id}`)).toBe(false)
  })
})

describe('the shared secret', () => {
  let lib: Awaited<ReturnType<typeof makeLibrary>>
  let open: Served
  let unset: Served
  beforeAll(async () => {
    lib = await makeLibrary()
    await shared(lib, 'one', 'First tour')
    open = await serve(zendeskApp, contextFor(lib, { zendesk: { sharedSecret: 's3cret-value' } }))
    unset = await serve(zendeskApp, contextFor(lib))
  })
  afterAll(async () => {
    await open.close()
    await unset.close()
  })
  const secret = { [SECRET_HEADER]: 's3cret-value' }

  it('refuses a missing or wrong secret on every route', async () => {
    for (const [p, method] of [['/apps/zendesk/recent', 'GET'], ['/apps/zendesk/insert', 'POST'], ['/apps/zendesk/resolve', 'POST']] as const) {
      expect((await open.call(p, { method })).status).toBe(401)
      expect((await open.call(p, { method, headers: { [SECRET_HEADER]: 's3cret-valuE' } })).status).toBe(401)
      expect((await open.call(p, { method, headers: { [SECRET_HEADER]: '' } })).status).toBe(401)
      expect((await open.call(p, { method, headers: { authorization: 's3cret-value' } })).status).toBe(401)
    }
  })

  it('answers 503 when no secret is saved, even to a request with an empty one', async () => {
    expect((await unset.call('/apps/zendesk/recent', { headers: secret })).status).toBe(503)
    expect((await unset.call('/apps/zendesk/recent', { headers: { [SECRET_HEADER]: '' } })).status).toBe(503)
  })

  it('answers the right secret, and leaves other paths and methods to the relay', async () => {
    const ok = await open.call('/apps/zendesk/recent?limit=3', { headers: secret })
    expect(ok.status).toBe(200)
    expect(ok.body.recordings).toHaveLength(1)
    expect((await open.call('/apps/zendesk/recent', { method: 'POST', headers: secret })).status).toBe(404)
    expect((await open.call('/apps/zendesk/other', { headers: secret })).status).toBe(404)
  })

  it('rejects bad bodies', async () => {
    expect((await open.call('/apps/zendesk/insert', { method: 'POST', headers: secret, body: '{nope' })).status).toBe(400)
    expect((await open.call('/apps/zendesk/insert', { method: 'POST', headers: secret, body: '{}' })).status).toBe(400)
    expect((await open.call('/apps/zendesk/insert', { method: 'POST', headers: secret, body: JSON.stringify({ shareId: 'Z'.repeat(22) }) })).status).toBe(404)
    expect((await open.call('/apps/zendesk/resolve', { method: 'POST', headers: secret, body: '{"links":"x"}' })).status).toBe(400)
    expect((await open.call('/apps/zendesk/insert', { method: 'POST', headers: secret, body: 'x'.repeat(300_000) })).status).toBe(413)
  })
})

describe('insert HTML', () => {
  const base: AppShareInfo = {
    url: `${PUBLIC_BASE}/v/${'A'.repeat(22)}`, shareId: 'A'.repeat(22), embedUrl: `${PUBLIC_BASE}/e/${'A'.repeat(22)}`, preview: true,
    title: 'Fix <the> "login" & more', summary: '', durationMs: 83_000, width: 1280, height: 720, gifUrl: `${PUBLIC_BASE}/v/x/preview.gif`, createdAt: '2026-11-01T00:00:00Z',
  }

  it('links the GIF thumbnail to the share, with an escaped title and the length', () => {
    const html = commentHtml(base)
    expect(html).toBe(`<p><a href="${base.url}"><img src="${base.gifUrl}" alt="Fix &lt;the&gt; &quot;login&quot; &amp; more" width="320" height="180"></a></p><p><a href="${base.url}">Fix &lt;the&gt; &quot;login&quot; &amp; more (1:23)</a></p>`)
  })

  it('is only the link when preview is false, whatever the share carries', () => {
    const html = commentHtml({ ...base, preview: false })
    expect(html).toBe(`<p><a href="${base.url}">${base.url}</a></p>`)
    expect(html).not.toMatch(/img|login|preview\.gif/)
  })

  it('falls back to the link when there is no https picture', () => {
    expect(commentHtml({ ...base, gifUrl: undefined })).toBe(`<p><a href="${base.url}">${base.url}</a></p>`)
    expect(commentHtml({ ...base, gifUrl: 'http://rec.example.com/p.gif' })).not.toContain('<img')
  })
})

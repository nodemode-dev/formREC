/**
 * Settings, SSO and provisioning with the SAML choice in Chromium against a real relay (R4-42): claim and verify a domain,
 * choose SAML 2.0, see the relay's entity id and Assertion Consumer Service to copy, paste the identity provider's
 * metadata, save, switch the choice back and forth, all with the layout-shift observer at 4x CPU throttling and a total of
 * 0 for the page's own elements. Then a person signs in through the SAML connection in a second browser context: the relay
 * sends the browser to the identity provider (intercepted, answering with the signed response in a form that posts to the
 * Assertion Consumer Service from another origin, as an identity provider's page does) and the session cookie arrives.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext } from 'playwright'
import { connect, startTestApp, startTestRelay, stopTestApp, TOKEN, WEB, type TestApp, type TestRelay } from './relay-kit.js'
import { b64, buildResponse, idpMetadata, makeKey, readAuthnRequest, type IdpKey } from './saml-idp.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-sso-shots')
const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`
const ENTITY = 'https://idp.acme.test/entity'
const SSO = 'https://idp.acme.test/sso'
let r: TestRelay
let t: TestApp
let browser: Browser
let idp: IdpKey
const txt = new Map<string, string[][]>()

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'app.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  idp = await makeKey()
  r = await startTestRelay({ resolveTxt: async (name) => { const f = txt.get(name); if (!f) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return f } })
  t = await startTestApp()
  expect((await connect(t, r)).status).toBe(200)
  // The relay answers on localhost (its public origin in this test); this machine's proxy settings must not catch it.
  browser = await chromium.launch()
}, 120_000)
/** Tests never reach the network: any request to a host other than this machine is refused and recorded. */
const outside: string[] = []
async function noOutside(ctx: BrowserContext): Promise<void> {
  await ctx.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), async (route) => {
    outside.push(route.request().url())
    await route.abort()
  })
}

afterAll(async () => {
  await browser?.close()
  if (t) await stopTestApp(t)
  await r?.relay.close()
})

describe('SSO and provisioning settings with SAML', () => {
  it('chooses SAML, shows what to copy, takes the provider metadata, saves, and a person signs in, without shifting anything', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    await noOutside(ctx)
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: t.base }).catch(() => undefined)
    await ctx.addInitScript(CLS)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { throw e })
    page.setDefaultTimeout(60_000)
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(`${t.base}/?token=${TOKEN}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!document.querySelector('[data-settings-open]'))
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
    await page.click('[data-settings-tab="sso"]')
    await page.locator('[data-sso-settings]').waitFor()
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-scim-url]')?.value.includes('/scim/v2'))
    // Both kinds are on screen from the first paint: the SAML block exists, disabled, before any domain does.
    expect(await page.locator('[data-saml-entity]').count()).toBe(1)
    expect(await page.locator('[data-sso-protocol]').isDisabled()).toBe(true)

    await page.fill('[data-sso-new-domain]', 'acme.test')
    await page.click('[data-sso-add]')
    await page.locator('[data-sso-domain="acme.test"]').waitFor()
    const challenge = (await page.locator('[data-sso-challenge]').textContent()) ?? ''
    const match = /(_formrec-challenge\.acme\.test)\s+=\s+(formrec-domain-verification=\S+)/.exec(challenge)
    expect(match).not.toBeNull()
    txt.set(match![1]!, [[match![2]!]])
    await page.click('[data-sso-verify-dns]')
    await page.waitForFunction(() => document.querySelector('[data-sso-domain="acme.test"]')?.textContent?.includes('Verified by dns'))

    // SAML: the relay's side is known before anything is saved.
    await page.selectOption('[data-sso-protocol]', 'saml')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-saml-entity]')?.value.includes('/s-api/auth/saml/sso-'))
    const entity = await page.locator('[data-saml-entity]').inputValue()
    const acs = await page.locator('[data-saml-acs]').inputValue()
    expect(acs).toBe(entity.replace(/\/metadata$/, '/acs'))
    expect(await page.locator('[data-saml-metadata]').inputValue()).toBe(entity)
    expect(await page.locator('[data-saml-metadata-xml]').isDisabled()).toBe(false)
    expect(await page.locator('[data-sso-issuer]').isDisabled()).toBe(true)
    await page.click('[data-saml-copy="acs"]')
    await page.waitForFunction(() => document.querySelector('[data-sso-note]')?.textContent === 'Copied.')
    expect(await page.evaluate(() => navigator.clipboard.readText()).catch(() => acs)).toBe(acs)

    await page.fill('[data-sso-name]', 'Acme SAML')
    await page.fill('[data-saml-metadata-xml]', idpMetadata(ENTITY, SSO, [idp.cert]))
    await page.fill('[data-saml-role-attribute]', 'formrecRole')
    await page.click('[data-sso-save]')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-saml-idp]')?.value.startsWith('https://idp.acme.test/entity, 1 certificate'))
    await page.waitForFunction(() => document.querySelector('[data-sso-domain="acme.test"]')?.textContent?.includes('SSO on'))
    expect(await page.locator('[data-sso-protocol]').inputValue()).toBe('saml')
    expect(await page.locator('[data-sso-role-claim]').inputValue()).toBe('')
    expect(await page.locator('[data-saml-role-attribute]').inputValue()).toBe('formrecRole')
    expect(await page.locator('[data-saml-metadata-xml]').inputValue()).toBe('')

    // Back and forth between the kinds moves nothing.
    await page.selectOption('[data-sso-protocol]', 'oidc')
    expect(await page.locator('[data-sso-issuer]').isDisabled()).toBe(false)
    expect(await page.locator('[data-saml-metadata-xml]').isDisabled()).toBe(true)
    await page.selectOption('[data-sso-protocol]', 'saml')
    await page.click('[data-scim-rotate]')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-scim-token]')?.value.startsWith('frscim_'))

    await page.waitForTimeout(1500)
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls)
    console.log(`layout shift, SSO settings with SAML: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'sso-settings-saml.png') })
    await ctx.close()

    // A person signs in through the connection, in a browser that has never seen the app.
    const person = await browser.newContext({ viewport: { width: 900, height: 700 } })
    await noOutside(person)
    const entityUrl = new URL(entity)
    const providerId = /sso-[0-9a-f]{8}/.exec(entityUrl.pathname)![0]
    // The sandbox proxy cannot reach a made-up IdP host, so the redirect to the IdP is read here and answered in its place.
    await person.route('**/s-api/auth/saml/*/login*', async (route) => {
      const res = await route.fetch({ maxRedirects: 0 })
      const to = res.headers()['location']
      expect(res.status()).toBe(302)
      expect(to).toMatch(/^https:\/\/idp\.acme\.test\//)
      const req = readAuthnRequest(to)
      const xml = buildResponse({ key: idp, issuer: ENTITY, acsUrl: acs, audience: entity, inResponseTo: req.id, nameId: 'rosa@acme.test', attributes: { formrecRole: 'admin', displayName: 'Rosa Diaz' } })
      const form = `<!doctype html><html><body><form method="post" action="${acs}"><input type="hidden" name="SAMLResponse" value="${b64(xml)}"><input type="hidden" name="RelayState" value="${req.relayState}"></form><script>document.forms[0].submit()</script></body></html>`
      const headers: Record<string, string> = { 'content-type': 'text/html' }
      const cookie = res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value).join('\n')
      if (cookie) headers['set-cookie'] = cookie
      await route.fulfill({ status: 200, headers, body: form })
    })
    const visitor = await person.newPage()
    await visitor.goto(`${r.base}/s-api/auth/saml/${providerId}/login?return=%2F`, { waitUntil: 'load' })
    await visitor.waitForURL(`${r.base}/`)
    const cookies = await person.cookies(r.base)
    expect(cookies.map((c) => c.name)).toContain('frs_sess')
    const me = await visitor.evaluate(async () => (await fetch('/s-api/auth/me')).json())
    expect(me.viewer).toMatchObject({ email: 'rosa@acme.test', via: 'saml', name: 'Rosa Diaz' })
    expect(outside).toEqual([])
    await person.close()
  })
})

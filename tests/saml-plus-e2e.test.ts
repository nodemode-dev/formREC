/**
 * The Settings switch for sign-in started at the identity provider and the sign-out link of a SAML session, in Chromium
 * against a real relay (R4-42). Settings, SSO and provisioning: the single logout address to copy is on screen from the
 * first paint, the switch is off by default, turning it on and off is saved through the owner's API, and each state is
 * what the relay reports. Then a person signs in from the identity provider's tile (a page standing in for it posts the
 * signed response to the Assertion Consumer Service from another origin, with no cookie), lands on the front page, and
 * Sign out ends the session and takes the browser to the provider's single logout address with a LogoutRequest signed by
 * the key whose certificate is in the SP metadata. The layout-shift observer at 4x CPU throttling must total 0 for the
 * page's own elements on both pages. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext } from 'playwright'
import { connect, request, startTestApp, startTestRelay, stopTestApp, TOKEN, WEB, type TestApp, type TestRelay } from './relay-kit.js'
import { b64, buildResponse, idpMetadata, makeKey, readSpLogout, verifyRedirectSignature, type IdpKey } from './saml-idp.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-sso-shots')
const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`
const ENTITY = 'https://idp.acme.test/entity'
const SSO = 'https://idp.acme.test/sso'
const SLO = 'https://idp.acme.test/slo'
let r: TestRelay
let t: TestApp
let browser: Browser
let idp: IdpKey
const txt = new Map<string, string[][]>()
const owner = (p: string): Promise<{ body: any }> => t.owner(`/api/relay/sso${p}`)

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'app.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  idp = await makeKey()
  r = await startTestRelay({ resolveTxt: async (name) => { const f = txt.get(name); if (!f) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return f } })
  t = await startTestApp()
  expect((await connect(t, r)).status).toBe(200)
  browser = await chromium.launch()
}, 120_000)

/** Tests never reach the network: any request to a host other than this machine is refused and recorded. */
const outside: string[] = []
async function noOutside(ctx: BrowserContext): Promise<void> {
  await ctx.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname) && url.hostname !== 'idp.acme.test', async (route) => {
    outside.push(route.request().url())
    await route.abort()
  })
}

afterAll(async () => {
  await browser?.close()
  if (t) await stopTestApp(t)
  await r?.relay.close()
})

describe('SAML: the switch in Settings and the sign-out link', () => {
  it('shows the logout address, keeps the switch off until the owner turns it on, and saves it either way, without shifting anything', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1100 } })
    await noOutside(ctx)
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
    // Present from the first paint, disabled until a domain is verified and SAML is chosen.
    expect(await page.locator('[data-saml-logout]').count()).toBe(1)
    expect(await page.locator('[data-saml-idp-initiated]').count()).toBe(1)
    expect(await page.locator('[data-saml-idp-initiated]').isDisabled()).toBe(true)

    await page.fill('[data-sso-new-domain]', 'acme.test')
    await page.click('[data-sso-add]')
    await page.locator('[data-sso-domain="acme.test"]').waitFor()
    const challenge = (await page.locator('[data-sso-challenge]').textContent()) ?? ''
    const match = /(_formrec-challenge\.acme\.test)\s+=\s+(formrec-domain-verification=\S+)/.exec(challenge)
    expect(match).not.toBeNull()
    txt.set(match![1]!, [[match![2]!]])
    await page.click('[data-sso-verify-dns]')
    await page.waitForFunction(() => document.querySelector('[data-sso-domain="acme.test"]')?.textContent?.includes('Verified by dns'))

    await page.selectOption('[data-sso-protocol]', 'saml')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-saml-logout]')?.value.endsWith('/slo'))
    const entity = await page.locator('[data-saml-entity]').inputValue()
    expect(await page.locator('[data-saml-logout]').inputValue()).toBe(entity.replace(/\/metadata$/, '/slo'))
    expect(await page.locator('[data-saml-idp-initiated]').isDisabled()).toBe(false)
    expect(await page.locator('[data-saml-idp-initiated]').isChecked()).toBe(false)

    await page.fill('[data-sso-name]', 'Acme SAML')
    await page.fill('[data-saml-metadata-xml]', idpMetadata(ENTITY, SSO, [idp.cert], '', SLO))
    await page.fill('[data-saml-role-attribute]', 'formrecRole')
    await page.click('[data-sso-save]')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-saml-idp]')?.value.includes('single logout'))
    expect(await page.locator('[data-saml-idp-initiated]').isChecked()).toBe(false)
    expect((await owner('')).body.domains[0].sso).toMatchObject({ idpInitiated: false, sloUrl: SLO })

    const save = async (): Promise<void> => {
      await page.click('[data-sso-save]')
      await page.waitForFunction(() => document.querySelector('[data-sso-note]')?.textContent?.startsWith('Saved'))
      await page.waitForTimeout(500)
    }
    await page.check('[data-saml-idp-initiated]')
    await save()
    expect((await owner('')).body.domains[0].sso.idpInitiated).toBe(true)
    expect(await page.locator('[data-saml-idp-initiated]').isChecked()).toBe(true)

    // Off and on again: the saved state is what the switch shows after the section is drawn again.
    await page.uncheck('[data-saml-idp-initiated]')
    await save()
    expect((await owner('')).body.domains[0].sso.idpInitiated).toBe(false)
    expect(await page.locator('[data-saml-idp-initiated]').isChecked()).toBe(false)
    await page.check('[data-saml-idp-initiated]')
    await save()
    expect((await owner('')).body.domains[0].sso.idpInitiated).toBe(true)

    await page.click('[data-saml-copy="logout"]')
    await page.waitForFunction(() => /Copied|Select the address/.test(document.querySelector('[data-sso-note]')?.textContent ?? ''))
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls)
    console.log(`layout shift, SSO settings with the IdP-initiated switch: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'sso-settings-saml-idp-initiated.png') })
    await ctx.close()
  })

  it('signs a person in from the provider\'s tile, and Sign out ends the session and goes to the provider with a signed LogoutRequest', async () => {
    const state = (await owner('')).body
    const row = state.domains[0]
    const acs: string = row.saml.acsUrl
    const spEntity: string = row.saml.entityId
    const metadata = (await request(row.saml.metadataUrl)).text
    const cert = new X509Certificate(Buffer.from(/<ds:X509Certificate>([^<]+)</.exec(metadata)![1]!, 'base64')).toString()

    const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } })
    await noOutside(ctx)
    await ctx.addInitScript(CLS)
    // The identity provider's tile page: posts the signed response, answering no request, to the relay's Assertion Consumer Service.
    await ctx.route('https://idp.acme.test/tile', async (route) => {
      const xml = buildResponse({ key: idp, issuer: ENTITY, acsUrl: acs, audience: spEntity, inResponseTo: null, nameId: 'tia@acme.test', sessionIndex: 'E2E-SESSION-1', attributes: { displayName: 'Tia Lee' } })
      await route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><html><body><form method="post" action="${acs}"><input type="hidden" name="SAMLResponse" value="${b64(xml)}"><input type="hidden" name="RelayState" value=""></form><script>document.forms[0].submit()</script></body></html>` })
    })
    let logoutUrl = ''
    await ctx.route('https://idp.acme.test/slo*', async (route) => {
      logoutUrl = route.request().url()
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><p>signed out at the provider</p></body></html>' })
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { throw e })
    page.setDefaultTimeout(60_000)
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto('https://idp.acme.test/tile', { waitUntil: 'load' })
    await page.waitForURL(`${r.base}/`)
    await page.locator('[data-sv-account="in"]').waitFor()
    expect(await page.locator('[data-sv-as]').textContent()).toContain('tia@acme.test')
    expect(await ctx.cookies(r.base)).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'frs_sess' })]))
    await page.waitForTimeout(1200)
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls)
    console.log(`layout shift, the front page after a tile sign-in: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'saml-tile-signed-in.png') })

    await page.click('[data-sv-signout]')
    await page.waitForURL(/^https:\/\/idp\.acme\.test\/slo/)
    expect(logoutUrl.startsWith(`${SLO}?`)).toBe(true)
    expect(readSpLogout(logoutUrl)).toMatchObject({ kind: 'request', issuer: spEntity, destination: SLO, nameId: 'tia@acme.test', sessionIndex: 'E2E-SESSION-1' })
    expect(verifyRedirectSignature(logoutUrl, cert)).toBe(true)
    expect((await ctx.cookies(r.base)).find((c) => c.name === 'frs_sess')).toBeUndefined()
    const after = await ctx.newPage()
    await after.goto(`${r.base}/`)
    await after.locator('[data-sv-account="out"]').waitFor()
    expect(outside).toEqual([])
    await ctx.close()
  })
})

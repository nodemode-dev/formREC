/**
 * Settings, SSO and provisioning in Chromium against a real relay (R4-42): the section shows, claims a domain, verifies it
 * (the relay's resolver is injected), saves a connection, creates a SCIM token, all with the layout-shift observer at 4x CPU
 * throttling and a total of 0. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { connect, startTestApp, startTestRelay, stopTestApp, TOKEN, WEB, type TestApp, type TestRelay } from './relay-kit.js'
import { fakeProvider, type FakeProvider } from './viewer-auth-helpers.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-sso-shots')
const CLS = `window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: 'layout-shift', buffered: true })`
let r: TestRelay
let t: TestApp
let p: FakeProvider
let browser: Browser
const txt = new Map<string, string[][]>()

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'app.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  p = await fakeProvider()
  r = await startTestRelay({ resolveTxt: async (name) => { const f = txt.get(name); if (!f) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return f } })
  t = await startTestApp()
  expect((await connect(t, r)).status).toBe(200)
  browser = await chromium.launch()
}, 120_000)
afterAll(async () => {
  await browser?.close()
  if (t) await stopTestApp(t)
  await r?.relay.close()
  await p?.close()
})

describe('SSO and provisioning settings', () => {
  it('claims, verifies, connects and creates a SCIM token without shifting anything', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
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

    await page.fill('[data-sso-new-domain]', 'acme.test')
    await page.click('[data-sso-add]')
    await page.locator('[data-sso-domain="acme.test"]').waitFor()
    const challenge = (await page.locator('[data-sso-challenge]').textContent()) ?? ''
    const match = /(_formrec-challenge\.acme\.test)\s+=\s+(formrec-domain-verification=\S+)/.exec(challenge)
    expect(match).not.toBeNull()
    txt.set(match![1]!, [[match![2]!]])
    await page.click('[data-sso-verify-dns]')
    await page.waitForFunction(() => document.querySelector('[data-sso-domain="acme.test"]')?.textContent?.includes('Verified by dns'))

    await page.fill('[data-sso-name]', 'Acme Okta')
    await page.fill('[data-sso-issuer]', p.issuer)
    await page.fill('[data-sso-client-id]', p.clientId)
    await page.fill('[data-sso-client-secret]', p.clientSecret)
    await page.fill('[data-sso-role-claim]', 'formrecRole')
    await page.click('[data-sso-save]')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-sso-redirect]')?.value.includes('/s-api/auth/oidc/sso-'))
    expect(await page.locator('[data-sso-client-secret]').getAttribute('placeholder')).toContain('Stored')

    await page.click('[data-scim-rotate]')
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-scim-token]')?.value.startsWith('frscim_'))
    await page.waitForFunction(() => document.querySelector('[data-scim-status]')?.textContent?.startsWith('On'))

    await page.waitForTimeout(1500)
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls)
    console.log(`layout shift, SSO settings: ${cls.toFixed(4)}`)
    expect(cls).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'sso-settings.png') })
    await ctx.close()
  })
})

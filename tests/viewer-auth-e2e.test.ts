/**
 * Viewer sign-in pages in Chromium (R3-14, R4-30, R3-06): the sign-in gate (an email field and a button per
 * provider), the email link landing on the page, the "Shared with me" front page and Sign out. Layout shift is
 * measured with the layout-shift observer at 4x CPU throttling on every page and must be 0. Needs `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { WEB, world, type World } from './viewer-auth-helpers.js'

const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-share-shots')
const CLS = `window.__cls = 0; window.__log = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) { window.__cls += e.value; window.__log.push(e.value + ' ' + e.sources.map((s) => s.node && (s.node.nodeName + '.' + (s.node.className && s.node.className.baseVal === undefined ? s.node.className : '') + ' ' + JSON.stringify(s.previousRect) + '>' + JSON.stringify(s.currentRect))).join(' | ')) } } }).observe({ type: 'layout-shift', buffered: true })`
let w: World
let browser: Browser
let ctx: BrowserContext
let restricted: string
let space: string

const shift = async (page: Page): Promise<number> => {
  await page.waitForTimeout(1200)
  const [cls, log] = await page.evaluate(() => [(window as unknown as { __cls: number }).__cls, (window as unknown as { __log: string[] }).__log] as const)
  if (cls !== 0) console.error(`layout shift on ${page.url()}:\n${log.join('\n')}`)
  return cls
}

async function open(url: string): Promise<Page> {
  const page = await ctx.newPage()
  page.on('pageerror', (e) => { throw e })
  page.setDefaultTimeout(30_000)
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.goto(url)
  return page
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'share-view.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  w = await world()
  await w.recording('e2e-2026-11-10-aaaaaa', 'Restricted tour')
  await w.recording('e2e-2026-11-10-bbbbbb', 'Workspace tour')
  restricted = await w.share('e2e-2026-11-10-aaaaaa', { privacy: 'people', people: ['ana@example.com'] })
  space = await w.share('e2e-2026-11-10-bbbbbb', { privacy: 'workspace' })
  await w.owner('/api/workspace/people', 'POST', { name: 'Ana Lopez', email: 'ana@example.com' })
  const put = await w.owner('/api/share/auth', 'PUT', { providers: [{ id: 'google', kind: 'google', name: 'Google', issuer: 'http://127.0.0.1:9', clientId: 'x', clientSecret: 'y' }] })
  expect(put.status).toBe(200)
  browser = await chromium.launch()
  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 })
  await ctx.addInitScript(CLS)
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await w?.close()
})

describe('sign-in pages', () => {
  it('draws the gate whole, with an email field and a button for the provider, and no layout shift', async () => {
    const page = await open(`${w.origin}/v/${restricted}`)
    await page.locator('[data-sv-form="signin-email"]').waitFor()
    await page.locator('[data-sv-provider="google"]').waitFor()
    expect(await page.locator('[data-sv-provider="google"]').textContent()).toBe('Continue with Google')
    expect(await shift(page)).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'viewer-auth-gate.png') })
    await page.close()
  })

  it('mails a link from the gate and says so in place', async () => {
    const page = await open(`${w.origin}/v/${restricted}`)
    const before = w.sent.length
    await page.locator('[data-sv-form="signin-email"] [data-sv-input="email"]').fill('ana@example.com')
    await page.locator('[data-sv-form="signin-email"] button[type="submit"]').click()
    await page.waitForFunction(() => /sign-in link is on its way/.test(document.querySelector('[data-sv-note]')?.textContent ?? ''))
    expect(w.sent.length).toBe(before + 1)
    expect(await shift(page)).toBe(0)
    await page.close()
  })

  it('the emailed link signs in and lands on the recording; Shared with me lists it; Sign out returns to the gate', async () => {
    const link = /\/s-api\/auth\/magic\/[A-Za-z0-9_-]{43}/.exec(w.sent.at(-1)!.message.text)![0]
    const page = await open(`${w.origin}${link}`)
    await page.waitForURL(`${w.origin}/v/${restricted}`)
    await page.locator('[data-sv-title]').waitFor()
    expect(await page.locator('[data-sv-title]').textContent()).toBe('Restricted tour')
    expect(await shift(page)).toBe(0)
    // Reading the cookie back proves it is HttpOnly: the page cannot see it.
    expect(await page.evaluate(() => document.cookie)).not.toContain('frs_sess')
    await page.goto(`${w.origin}/`)
    await page.locator('[data-sv-account="in"]').waitFor()
    const mine = await page.locator('[data-sv-index="mine"] [data-sv-listed]').evaluateAll((els) => els.map((e) => e.getAttribute('data-sv-listed')))
    expect(mine.sort()).toEqual([restricted, space].sort())
    expect(await page.locator('[data-sv-as]').textContent()).toContain('ana@example.com')
    expect(await shift(page)).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'viewer-auth-shared-with-me.png') })
    await page.locator('[data-sv-signout]').click()
    await page.locator('[data-sv-account="out"]').waitFor()
    expect(await page.locator('[data-sv-index="mine"] [data-sv-listed]').count()).toBe(0)
    expect(await shift(page)).toBe(0)
    await page.goto(`${w.origin}/v/${space}`)
    await page.locator('[data-sv-gate="workspace"]').waitFor()
    expect(await shift(page)).toBe(0)
    await page.close()
  })

  it('shows a signed-in person who may not watch the refusal, with Sign out, and no layout shift', async () => {
    await w.recording('e2e-2026-11-10-cccccc', 'Private to Bo')
    const only = await w.share('e2e-2026-11-10-cccccc', { privacy: 'people', people: ['bo@example.com'] })
    await w.viewer('/s-api/auth/email', 'POST', { email: 'ana@example.com' })
    const link = /\/s-api\/auth\/magic\/[A-Za-z0-9_-]{43}/.exec(w.sent.at(-1)!.message.text)![0]
    const page = await open(`${w.origin}${link}`)
    await page.goto(`${w.origin}/v/${only}`)
    await page.locator('[data-sv-gate="denied"]').waitFor()
    expect(await page.locator('[data-sv-gate="denied"]').textContent()).toContain('ana@example.com')
    expect(await shift(page)).toBe(0)
    await page.close()
  })
})

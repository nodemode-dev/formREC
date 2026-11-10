/**
 * Settings, Integrations, Apps in a real browser: the twelve apps in order with their status, a block opened to its
 * fields (a secret shown only as set or not set), a save that reaches a real relay with the signed request, and the
 * layout shift of the section (this feature's share and the page's total) at 4x CPU throttling, which must be 0.
 * Needs `npm run build` (serves dist/web). Screenshots go to FORMREC_SHOTS when it is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { APPS } from '../src/apps/index.js'
import { connect, startTestApp, startTestRelay, stopTestApp, TOKEN, type TestApp, type TestRelay } from './relay-kit.js'

const SHOTS = process.env['FORMREC_SHOTS']
let browser: Browser
let t: TestApp
let r: TestRelay

beforeAll(async () => {
  if (!existsSync(path.resolve('dist', 'web', 'formrec-sdk.js'))) throw new Error('run npm run build first')
  t = await startTestApp()
  r = await startTestRelay()
  await connect(t, r)
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  await stopTestApp(t)
  await r.relay.close()
})

async function measured(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number; __mine: number; __reset: () => void }
    w.__cls = 0
    w.__mine = 0
    w.__reset = () => { w.__cls = 0; w.__mine = 0 }
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
        if (e.hadRecentInput) continue
        w.__cls += e.value
        if ((e.sources ?? []).some((s) => Boolean((s.node instanceof Element ? s.node : s.node?.parentElement)?.closest('[data-ig-apps]')))) w.__mine += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

const read = (page: Page) => page.evaluate(() => { const w = window as unknown as { __cls: number; __mine: number }; return { total: w.__cls, mine: w.__mine } })
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 30_000 })

describe('Settings, Integrations, Apps in a browser', () => {
  it('lists the apps in order, fills them in place, saves to the relay, with no layout shift', async () => {
    const page = await measured()
    await page.goto(`${t.base}/?token=${TOKEN}#/`)
    await page.waitForTimeout(1200)
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset['settingsOpen'] = 'integrations'; document.body.append(b); b.click(); b.remove() })
    await page.locator('[data-ig-apps]').waitFor({ state: 'visible', timeout: 30_000 })
    await page.evaluate(() => (window as unknown as { __reset: () => void }).__reset())
    const ids = await page.locator('[data-ig-app]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['igApp']))
    expect(ids).toEqual(APPS.map((a) => a.id))
    await poll(() => page.locator('[data-ig-apps-base]').textContent()).toBe(`Address the apps use: ${r.base} (relay)`)
    await poll(() => page.locator('[data-ig-app="slack"] [data-ig-app-state]').textContent()).toBe('Not configured')
    await poll(() => page.locator('[data-ig-app="slack"] [data-ig-app-line]').textContent()).toContain('address reachable')

    const slack = page.locator('[data-ig-app="slack"]')
    await slack.locator('> summary').click()
    expect(await slack.locator('[data-ig-app-what]').textContent()).toBe(APPS[0]!.description)
    expect(await slack.locator('[data-ig-app-folder]').textContent()).toBe('apps/slack')
    expect(await slack.locator('[data-ig-app-doc]').getAttribute('href')).toMatch(/apps\/slack\/INSTALL\.md$/)
    expect(await slack.locator('[data-ig-app-field="client_secret"]').getAttribute('placeholder')).toBe('not set')
    await slack.locator('[data-ig-app-field="client_id"]').fill('cid')
    await slack.locator('[data-ig-app-field="client_secret"]').fill('csecret')
    await slack.locator('[data-ig-app-field="signing_secret"]').fill('sign-it')
    await slack.locator('[data-ig-app-save]').click()
    await poll(() => slack.locator('[data-ig-app-result]').textContent()).toBe('Saved, and sent to the relay.')
    await poll(() => slack.locator('[data-ig-app-state]').textContent()).toBe('Configured, reachable')
    expect(await slack.locator('[data-ig-app-field="client_secret"]').getAttribute('placeholder')).toBe('set (write-only)')
    expect(await slack.locator('[data-ig-app-field="client_secret"]').inputValue()).toBe('')
    expect(await page.content()).not.toContain('csecret')
    expect(JSON.parse(await readFile(path.join(r.dataDir, 'apps', 'slack.json'), 'utf8'))).toEqual({ client_id: 'cid', client_secret: 'csecret', signing_secret: 'sign-it' })

    const github = page.locator('[data-ig-app="github"]')
    await github.locator('> summary').click()
    expect(await github.locator('textarea[data-ig-app-field="privateKey"]').count()).toBe(1)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'apps-settings.png') })
    await page.waitForTimeout(800)
    const shift = await read(page)
    process.stdout.write(`apps layout shift in Settings: total ${shift.total}, the Apps section ${shift.mine}\n`)
    expect(shift.mine).toBe(0)
    expect(shift.total).toBe(0)
    await page.context().close()
  })
})

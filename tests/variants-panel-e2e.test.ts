/**
 * The Variants panel and its routes through the running app and Chromium (needs `npm run build`): the panel lists the
 * walkthrough's variables, starts a run from pasted CSV, shows progress and the variants as they are recorded (each a
 * link to its own recording), cancels, and moves no page element at any point (layout shift counted from the first
 * frame at 4x CPU throttling must be 0). The routes refuse a second run while one is going and bad value sets.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { recordTool } from '../src/mcp/tools.js'
import { tempDir } from './helpers.js'
import { startSite, type Site } from './fixtures/runner-site.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'v'.repeat(40)
const CLS = `window.__cls = 0; window.__clsDom = 0; window.__srcs = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (e.hadRecentInput) continue; window.__cls += e.value; if (e.sources.some((s) => s.node && s.node.nodeType === 1)) { window.__clsDom += e.value; window.__srcs.push(Math.round(e.startTime) + ' ' + e.value.toFixed(4) + ' ' + e.sources.map((s) => (s.node ? s.node.nodeName + '.' + (s.node.className || '') : '?')).join(',')) } } }).observe({ type: 'layout-shift', buffered: true })`
let app: App
let base: string
let browser: Browser
let site: Site
let sourceId = ''

const owner = async (p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json() }
}

const fast = { minHoldMs: 0, cursorMs: 30, settleMs: 60, typingDelayMs: 2 }

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'variants.js'))) throw new Error('run npm run build first')
  site = await startSite()
  app = createApp({ dataDir: await tempDir('formrec-variants-e2e-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
  const source = await recordTool({ library: app.features.library, allowedRoots: [await tempDir('formrec-roots-')] }, {
    walkthrough: {
      formrec: 1,
      title: 'Order for {{name}}',
      baseUrl: site.url,
      viewport: { width: 900, height: 700 },
      pace: fast,
      capture: { quality: 'standard' },
      variables: [{ name: 'name', default: 'Ada' }, { name: 'size', default: 'Small' }, { name: 'code', default: 'c-0', private: true }],
      steps: [
        { id: 'open', title: 'The form for {{name}}', say: 'For {{name}}.', action: { kind: 'goto', url: '/' } },
        { id: 'name', title: 'Name', action: { kind: 'fill', target: { label: 'Name' }, value: '{{name}}' } },
        { id: 'size', title: 'Size', action: { kind: 'select', target: { label: 'Size' }, label: '{{size}}' } },
      ],
    },
  })
  sourceId = source.id
}, 180_000)

afterAll(async () => {
  await browser?.close()
  await site?.close()
  await app?.close()
})

const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 60_000 })
const shift = (page: Page): Promise<{ all: number; dom: number }> =>
  page.evaluate(() => { const w = window as unknown as { __cls: number; __clsDom: number }; return { all: w.__cls, dom: w.__clsDom } })

describe('the variants routes', () => {
  it('describes the variables, refuses bad value sets and unknown runs', async () => {
    const info = await owner(`/api/variants/recordings/${sourceId}`)
    expect(info.status).toBe(200)
    expect(info.json.variables).toEqual([
      { name: 'name', default: 'Ada', private: false },
      { name: 'size', default: 'Small', private: false },
      { name: 'code', default: 'c-0', private: true },
    ])
    expect(info.json.variants).toEqual([])
    expect((await owner(`/api/variants/recordings/${sourceId}/run`, 'POST', { values: 'name\n"unclosed' })).status).toBe(400)
    expect((await owner(`/api/variants/recordings/${sourceId}/run`, 'POST', { values: 'name\na\nb\nc\nd' })).status).toBe(202)
    // The run above is going; a second one is refused until it ends.
    const second = await owner(`/api/variants/recordings/${sourceId}/run`, 'POST', { values: [{ name: 'Z' }] })
    expect(second.status).toBe(409)
    const current = (await owner(`/api/variants/recordings/${sourceId}`)).json.job
    await owner(`/api/variants/jobs/${current.id}/cancel`, 'POST')
    await poll(async () => (await owner(`/api/variants/jobs/${current.id}`)).json.state).toBe('cancelled')
    expect((await owner('/api/variants/jobs/0000000000000000')).status).toBe(404)
    expect((await owner('/api/variants/recordings/no-such-recording')).status).toBe(404)
    expect((await owner(`/api/variants/recordings/${sourceId}/run`, 'POST', { values: [{ nope: 'x' }] })).status).toBe(400)
  }, 180_000)
})

describe('the Variants panel', () => {
  it('records variants from pasted CSV with progress, lists them, and moves nothing', async () => {
    const before = (await owner(`/api/variants/recordings/${sourceId}`)).json.variants.length
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
    await ctx.addInitScript(CLS)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { throw e })
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })

    await page.goto(`${base}/?token=${TOKEN}#/f/${sourceId}`)
    await page.click('[data-player-tab="variants"]')
    const panel = page.locator('[data-variants-panel]')
    await panel.waitFor()
    // The boxes exist at once at their size; the answer fills them.
    const boxes = async () => Promise.all(['[data-variants-vars]', '[data-variants-values]', '[data-variants-bar]', '[data-variants-status]', '[data-variants-list]'].map((s) => panel.locator(s).boundingBox()))
    const first = await boxes()
    await poll(() => panel.locator('[data-variants-var]').count()).toBe(3)
    await poll(() => panel.locator('[data-variants-values]').inputValue()).toBe('name,size,code\nAda,Small,c-0\n')

    await panel.locator('[data-variants-values]').fill('name,size\nDara,Large\nEli,Medium\n')
    await panel.locator('[data-variants-run]').click()
    await poll(() => panel.locator('[data-variants-status]').textContent()).toMatch(/Recording|recorded/)
    await poll(() => panel.locator('[data-variants-item]').count()).toBe(before + 2)
    await poll(() => panel.locator('[data-variants-status]').textContent()).toMatch(/^2 of 2 recorded/)
    expect(await panel.locator('[data-variants-bar]').getAttribute('aria-valuenow')).toBe('100')
    expect(await boxes()).toEqual(first)

    const titles = await panel.locator('[data-variants-item] .var-title').allTextContents()
    expect(titles).toEqual(expect.arrayContaining(['Order for Dara', 'Order for Eli']))
    const href = await panel.locator('[data-variants-item] .var-title', { hasText: 'Order for Dara' }).getAttribute('href')
    expect(href).toMatch(/^#\/f\/order-for-dara-/)
    expect(await panel.locator('[data-variants-list]').textContent()).not.toContain('c-0')

    const s = await shift(page)
    process.stdout.write(`variants layout shift: ${JSON.stringify(s)} ${JSON.stringify(await page.evaluate(() => (window as unknown as { __srcs: string[] }).__srcs))}\n`)
    expect(s.dom).toBe(0)
    expect(s.all).toBeLessThan(0.01)

    // A variant opens as its own recording, and says what it is.
    await page.goto(`${base}/?token=${TOKEN}#/f/${href!.slice(4)}`)
    await page.click('[data-player-tab="variants"]')
    await poll(() => page.locator('[data-variants-line]').textContent()).toMatch(/A variant of another recording: name=Dara, size=Large/)
    await ctx.close()
  }, 300_000)

  it('says why a press of Record variants was refused, and keeps saying it', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await ctx.newPage()
    await page.goto(`${base}/?token=${TOKEN}#/f/${sourceId}`)
    await page.click('[data-player-tab="variants"]')
    const panel = page.locator('[data-variants-panel]')
    await poll(() => panel.locator('[data-variants-var]').count()).toBe(3)
    await panel.locator('[data-variants-values]').fill('name\n"unclosed')
    await panel.locator('[data-variants-run]').click()
    await poll(() => panel.locator('[data-variants-run]').isEnabled()).toBe(true)
    const said = (await panel.locator('[data-variants-status]').textContent()) ?? ''
    expect(said).not.toBe('')
    expect(said).not.toMatch(/Checking/)
    await page.waitForTimeout(1500)
    expect(await panel.locator('[data-variants-status]').textContent()).toBe(said)
    // The three variable rows fit their box without scrolling.
    expect(await panel.locator('[data-variants-vars]').evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true)
    await ctx.close()
  }, 60_000)

  it('cancels a run from the panel', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await ctx.newPage()
    await page.goto(`${base}/?token=${TOKEN}#/f/${sourceId}`)
    await page.click('[data-player-tab="variants"]')
    const panel = page.locator('[data-variants-panel]')
    await poll(() => panel.locator('[data-variants-var]').count()).toBe(3)
    const have = await panel.locator('[data-variants-item]').count()
    await panel.locator('[data-variants-values]').fill('name\nF1\nF2\nF3\nF4\n')
    await panel.locator('[data-variants-run]').click()
    await poll(() => panel.locator('[data-variants-cancel]').isEnabled()).toBe(true)
    await panel.locator('[data-variants-cancel]').click()
    await poll(() => panel.locator('[data-variants-status]').textContent()).toMatch(/^Cancelled/)
    expect(await panel.locator('[data-variants-item]').count()).toBeLessThan(have + 4)
    expect(await panel.locator('[data-variants-run]').isEnabled()).toBe(true)
    await ctx.close()
  }, 180_000)
})

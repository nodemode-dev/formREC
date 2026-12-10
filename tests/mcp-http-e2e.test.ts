/**
 * Settings, Agents, "Over HTTP" in a real browser: the endpoint and the MCP token fill in place, Copy puts the exact
 * text on the clipboard, Rotate makes a new token and the old one is refused, Connect over HTTP writes the client's
 * config. Layout shift is measured while Settings opens and fills and must be 0 for this section. Needs
 * `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { WindowClaims } from '../src/server/window-key.js'
import { tempDir } from './helpers.js'

const WEB = path.join(path.resolve(import.meta.dirname, '..'), 'dist', 'web')
const TOKEN = 'm'.repeat(40)
const claims = new WindowClaims('w'.repeat(43))
let app: App
let browser: Browser
let base: string
let home: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'index.html'))) throw new Error('run npm run build first')
  home = await tempDir()
  process.env.FORMREC_AGENTS_HOME = home
  app = createApp({ dataDir: await tempDir(), token: TOKEN, windowKey: 'w'.repeat(43), claims, webDir: WEB, guestPort: 0 })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
})
afterAll(async () => {
  delete process.env.FORMREC_AGENTS_HOME
  await browser?.close()
  await app?.close()
})

describe('Settings, Agents, Over HTTP', () => {
  it('fills the endpoint and token in place, copies, rotates and connects, with no layout shift', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] })
    await context.addInitScript(() => {
      const w = window as unknown as { __cls: number; __mine: number }
      w.__cls = 0
      w.__mine = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
          if (e.hadRecentInput) continue
          w.__cls += e.value
          const ours = (e.sources ?? []).some((s) => {
            const el = s.node instanceof Element ? s.node : s.node?.parentElement
            return Boolean(el?.closest('[data-agents-http], [data-agents-result]'))
          })
          if (ours) w.__mine += e.value
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    // The address `formrec serve` prints: the run's token and a one-use claim code the page trades for the window key
    // (Settings, Agents changes are the window's).
    await page.goto(`${base}/?token=${TOKEN}#claim=${claims.mint()}`)
    await page.waitForFunction(() => sessionStorage.getItem('formrec.windowKey') !== null)
    expect(new URL(page.url()).hash).toBe('#/')
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset['settingsOpen'] = 'agents'; document.body.append(b); b.click(); b.remove() })
    const token = page.locator('[data-settings-value="agents-http-token"]')
    await expect.poll(async () => (await token.textContent())?.length, { timeout: 30_000 }).toBe(43)
    expect(await page.locator('[data-settings-value="agents-http-url"]').textContent()).toBe(`${base}/mcp`)
    await expect.poll(() => page.locator('[data-agents-http-state="cursor"]').textContent(), { timeout: 30_000 }).not.toBe('Checking')
    const box = await page.locator('[data-agents-http]').boundingBox()

    await page.locator('[data-copy="agents-http-token"]').click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await token.textContent())
    await page.locator('[data-copy="agents-http-cursor"]').click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`"url": "${base}/mcp"`)

    const before = (await token.textContent())!
    await page.locator('[data-agents-rotate]').click()
    await expect.poll(async () => (await token.textContent()) !== before, { timeout: 30_000 }).toBe(true)
    expect((await fetch(`${base}/mcp`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${before}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } })).status).toBe(401)

    await page.locator('[data-agents-connect-http="cursor"]').click()
    await expect.poll(() => page.locator('[data-agents-http-state="cursor"]').textContent(), { timeout: 30_000 }).toBe('Connected')
    expect(await page.locator('[data-agents-connect-http="cursor"]').textContent()).toBe('Reconnect')
    const written = JSON.parse(readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: { formrec: { headers: { Authorization: string } } } }
    expect(written.mcpServers.formrec.headers.Authorization).toBe(`Bearer ${await token.textContent()}`)

    const after = await page.locator('[data-agents-http]').boundingBox()
    expect([after?.width, after?.height]).toEqual([box?.width, box?.height])
    const shift = await page.evaluate(() => (window as unknown as { __mine: number }).__mine)
    process.stdout.write(`agents over HTTP layout shift: this section ${shift}\n`)
    expect(shift).toBe(0)
    await context.close()
  })
})

/**
 * Settings, Agents, in Chromium: the bridge's choice of what it offers (everything, no destructive tools, read only) and
 * its deny list sit with the bridge's other settings in space the page reserves from its first paint. A real app connected
 * to a real relay; the choice is saved through the page, comes back after a reload, reaches the real stored settings, and a
 * name that is no tool is shown under the field. Layout shift (the layout-shift observer from first paint, 4x CPU
 * throttling) must be 0 for the Agents page and for the whole page. Needs `npm run build` (serves dist/web).
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { OWNER_EMAIL, remoteWorld, type RemoteWorld } from './remotemcp-kit.js'
import { TOKEN, WEB } from './relay-kit.js'

let w: RemoteWorld
let browser: Browser

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'index.html'))) throw new Error('run npm run build first')
  w = await remoteWorld()
  browser = await chromium.launch()
}, 180_000)

afterAll(async () => {
  await browser?.close()
  await w?.close()
})

async function open(): Promise<{ page: Page; own: () => Promise<number>; all: () => Promise<string> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const s = window as unknown as { __shift: number; __own: number; __src: string[] }
    s.__shift = 0
    s.__own = 0
    s.__src = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { value: number; sources: { node?: Node }[] }[]) {
        s.__shift += e.value
        const nodes = e.sources.map((x) => (x.node instanceof Element ? x.node : x.node?.parentElement) ?? null)
        s.__src.push(nodes.map((n) => `${n?.tagName}.${n?.className}`).join(','))
        if (nodes.some((n) => n?.closest('[data-settings-page="agents"]'))) s.__own += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await page.goto(`${w.app.base}/?token=${TOKEN}`)
  return {
    page,
    own: () => page.evaluate(() => (window as unknown as { __own: number }).__own),
    all: () => page.evaluate(() => { const s = window as unknown as { __shift: number; __src: string[] }; return `${s.__shift.toFixed(4)} [${s.__src.join(' | ')}]` }),
  }
}

async function agentsPage(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
  await page.click('[data-settings-tab="agents"]')
  await page.waitForFunction(() => !document.querySelector<HTMLSelectElement>('[data-agents-scope]')?.disabled)
}

describe('Settings, Agents: what the bridge offers', () => {
  it('has the choice and the deny list in the page before anything is fetched, and disabled until a relay owner is connected', async () => {
    const bare = await import('./relay-kit.js').then((k) => k.startTestApp())
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      await page.goto(`${bare.base}/?token=${TOKEN}`)
      await page.waitForSelector('[data-agents-scope]', { state: 'attached' })
      expect(await page.locator('[data-agents-scope] option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value))).toEqual(['all', 'no-destructive', 'read-only'])
      expect(await page.locator('[data-agents-scope]').inputValue()).toBe('all')
      await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
      await page.click('[data-settings-tab="agents"]')
      await page.waitForFunction(() => (document.querySelector('[data-agents-bridge-note]')?.textContent ?? '').startsWith('Connect a relay'))
      expect(await page.isDisabled('[data-agents-scope]')).toBe(true)
      expect(await page.isDisabled('[data-agents-deny]')).toBe(true)
      await context.close()
    } finally {
      const { stopTestApp } = await import('./relay-kit.js')
      await stopTestApp(bare)
    }
  })

  it('saves the choice and the deny list through the page, shows an unknown name, and keeps them after a reload, moving nothing', async () => {
    const { page, own, all } = await open()
    await agentsPage(page)
    await page.fill('[data-agents-owner-email]', OWNER_EMAIL)
    await page.selectOption('[data-agents-bridge]', 'on')
    await page.selectOption('[data-agents-scope]', 'no-destructive')
    await page.fill('[data-agents-deny]', 'formrec_record, formrec_typo formrec_record')
    await page.click('[data-agents-bridge-save]')
    await page.waitForFunction(() => (document.querySelector('[data-agents-result]')?.textContent ?? '').startsWith('The bridge is on'))
    await page.waitForFunction(() => (document.querySelector('[data-agents-deny-note]')?.textContent ?? '') === 'Not a tool name: formrec_typo')

    const stored = (await w.app.owner('/api/relay/remote')).body
    expect(stored.settings).toEqual({ bridge: true, ownerEmail: OWNER_EMAIL, scope: 'no-destructive', deny: ['formrec_record', 'formrec_typo'] })
    expect(await page.inputValue('[data-agents-deny]')).toBe('formrec_record, formrec_typo')
    expect(await own(), await all()).toBe(0)
    await page.context().close()

    const again = await open()
    await agentsPage(again.page)
    await again.page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-agents-deny]')?.value === 'formrec_record, formrec_typo')
    expect(await again.page.inputValue('[data-agents-scope]')).toBe('no-destructive')
    expect(await again.page.textContent('[data-agents-deny-note]')).toBe('Not a tool name: formrec_typo')
    await again.page.waitForTimeout(400)
    expect(await again.own(), await again.all()).toBe(0)
    await again.page.context().close()
  })

  it('refuses a malformed name with the server\'s message and changes nothing stored', async () => {
    const { page, own } = await open()
    await agentsPage(page)
    await page.fill('[data-agents-deny]', 'Not A Tool!')
    await page.click('[data-agents-bridge-save]')
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-agents-result]')?.dataset.error !== undefined)
    expect((await w.app.owner('/api/relay/remote')).body.settings.deny).toEqual(['formrec_record', 'formrec_typo'])
    expect(await own()).toBe(0)
    await page.context().close()
  })
})

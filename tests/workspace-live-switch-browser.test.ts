/**
 * The live workspace switch in Chromium (R4-22): the title-bar switcher and Settings, Profiles switch the running app
 * to the other profile in the same page (no new window, `location.replace`), the page lands on the other workspace's
 * Home with its own library, the old address is refused, and layout shift stays 0 at 4x CPU throttling for the page's
 * own elements across both documents. The server is `formrec serve`'s host (src/serve.ts) on a real port.
 * Needs `npm run build` (the test serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { addProfile } from '../src/features/workspace/profiles.js'
import { Library } from '../src/store/library.js'
import { startServe, type Serving } from '../src/serve.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const SHOTS = process.env.FORMREC_SHOTS ?? path.join(os.tmpdir(), 'formrec-workspace-shots')
let serving: Serving
let browser: Browser
let context: BrowserContext
let dirA: string
let dirB: string

const rec = (id: string, title: string) => ({ formrec: 1 as const, id, title, summary: '', source: 'person' as const, createdAt: '2026-01-01T00:00:00.000Z', durationMs: 60_000, chapters: [] })

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'workspace-api.js'))) throw new Error('run npm run build first')
  delete process.env.FORMREC_TOKEN
  dirA = await tempDir('formrec-live-ui-a-')
  dirB = await tempDir('formrec-live-ui-b-')
  await new Library(dirA).save(rec('only-in-first', 'Only in the first'))
  await new Library(dirB).save(rec('only-in-second', 'Only in the second'))
  await addProfile(dirA, { name: 'Client work', dir: dirB })
  serving = await startServe({ dataDir: dirA, host: '127.0.0.1', port: 0, app: { webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] } })
  browser = await chromium.launch()
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await context.addInitScript(() => {
    // Layout shift survives the move to the other document: each shift is added to the tab's session storage.
    new PerformanceObserver((l) => {
      for (const e of l.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
        if (e.hadRecentInput) continue
        sessionStorage.setItem('cls', String(Number(sessionStorage.getItem('cls') ?? 0) + e.value))
        const seen = JSON.parse(sessionStorage.getItem('cls-nodes') ?? '[]') as string[]
        seen.push(String((e.sources?.[0]?.node as Element | undefined)?.className ?? '?'))
        sessionStorage.setItem('cls-nodes', JSON.stringify(seen))
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await mkdir(SHOTS, { recursive: true })
})
afterAll(async () => {
  await browser?.close()
  await serving?.close()
})

/** The title-bar switcher has drawn this workspace (its button title is written after the workspaces load). */
const named = (page: Page, name: string) => page.locator(`[data-ws-switcher-button][title="Workspace: ${name}"]`).waitFor({ timeout: 30_000 })
const info = (page: Page) => page.evaluate(async () => {
  const token = sessionStorage.getItem('formrec.token') ?? ''
  const res = await fetch('/api/info', { headers: { Authorization: `Bearer ${token}` } })
  return (await res.json()) as { dataDir: string }
})
const listed = (page: Page) => page.evaluate(async () => {
  const token = sessionStorage.getItem('formrec.token') ?? ''
  const res = await fetch('/api/recordings', { headers: { Authorization: `Bearer ${token}` } })
  return ((await res.json()) as { id: string }[]).map((r) => r.id)
})
const shift = (page: Page) => page.evaluate(() => ({ cls: Number(sessionStorage.getItem('cls') ?? 0), nodes: sessionStorage.getItem('cls-nodes') ?? '[]' }))
async function throttled(page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
}

describe('the live workspace switch in a browser', () => {
  it('the title-bar switcher moves the same page to the other workspace and back, with no layout shift', async () => {
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await throttled(page)
    const firstUrl = serving.url
    await page.goto(`${firstUrl}#/`)
    await named(page, 'Personal')
    expect(await listed(page)).toEqual(['only-in-first'])
    const pagesBefore = context.pages().length

    await page.locator('[data-ws-switcher-button]').click()
    await page.locator('[data-ws-switch]').first().waitFor({ state: 'attached' })
    await page.locator('[data-ws-switch]').filter({ hasText: 'Client work' }).click()
    // The same page lands on the other workspace: its title-bar name, its library, a new address and token.
    await named(page, 'Client work')
    expect(context.pages().length).toBe(pagesBefore)
    expect(serving.url).not.toBe(firstUrl)
    expect((await info(page)).dataDir).toBe(path.resolve(dirB))
    expect(await listed(page)).toEqual(['only-in-second'])
    expect(new URL(page.url()).pathname).toBe('/')
    expect(page.url()).not.toContain('token=')
    await page.locator('[data-tool="settings"]').waitFor()
    await page.screenshot({ path: path.join(SHOTS, 'live-switch-second.png'), clip: { x: 0, y: 0, width: 1280, height: 320 } })

    // The old address is refused.
    const old = await fetch(`http://127.0.0.1:${serving.port}/api/recordings`, { headers: { Authorization: `Bearer ${new URL(firstUrl).searchParams.get('token')}` } })
    expect(old.status).toBe(401)

    // And back.
    await page.locator('[data-ws-switcher-button]').click()
    await page.locator('[data-ws-switch]').filter({ hasText: 'Personal' }).click()
    await named(page, 'Personal')
    expect(await listed(page)).toEqual(['only-in-first'])
    expect(context.pages().length).toBe(pagesBefore)
    const s = await shift(page)
    await writeFile(path.join(SHOTS, 'live-switch-layout-shift.txt'), `live switch layout shift at 4x CPU: ${s.cls.toFixed(4)} ${s.nodes}\n`)
    expect(s.cls).toBe(0)
    expect(errors).toEqual([])
    await page.close()
  }, 120_000)

  it('Settings, Profiles switches live too', async () => {
    const page = await context.newPage()
    await throttled(page)
    await page.goto(`${serving.url}#/`)
    await page.locator('[data-tool="settings"]').click()
    await page.locator('dialog[data-settings][open]').waitFor()
    await page.locator('[data-settings-tab="profiles"]').click()
    await page.locator('[data-ws-profile]').first().waitFor({ state: 'attached' })
    expect(await page.locator('[data-ws-profile]').count()).toBe(2)
    await page.locator('[data-ws-profile] [data-ws-act="switch"]').first().click()
    await named(page, 'Client work')
    await page.waitForFunction(() => !document.querySelector('dialog[data-settings][open]'), undefined, { timeout: 30_000 })
    expect((await listed(page)).length).toBe(1)
    expect((await shift(page)).cls).toBe(0)
    await page.close()
  }, 120_000)
})

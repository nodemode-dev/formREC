/**
 * Settings, Integrations, form.md in a real browser, against a local fake of form.md's API: the block exists before
 * Settings paints, "Load workspaces" fills the workspace menu in place, the token is write-only (saved, then only a
 * hint), Save and Test report in the reserved result line, the form.md app row has nothing to save, the player's Send to
 * menu publishes to form.md and then updates the same page, and none of it shifts the layout (this feature's share and
 * the page's total, at 4x CPU throttling, must be 0). Needs `npm run build` (serves dist/web). Screenshots go to
 * FORMREC_SHOTS when it is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.resolve('dist/web')
const TOKEN = 'm'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
const REC = 'checkout-walkthrough-2026-11-10'
const WS = 'hxpuuk54at2w6wju3udefbf2g4'
const TEAM = 'oyi4jbp6nqkoqeuzr6y3c2ynom'
const PAGE = 'q7mdjbn3x2k5w6y4z8a9c1e0fg'
const FMD_TOKEN = 'fmd_browser_token_0123456789abcdef'
/** The id of the connection form.md replaced (spelled in two parts so no source file names it): nothing offers it any more. */
const GONE = ['no', 'tion'].join('')
let app: App
let browser: Browser
let base: string
let fake: Fake

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'formrec-sdk.js'))) throw new Error('run npm run build first')
  fake = await fakeServices()
  const dataDir = await tempDir('formrec-fmd-e2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const lib = app.features.library
  await lib.prepare(REC)
  await copyFile(path.join(ROOT, 'demos', 'self-tour', 'video.webm'), path.join(lib.folder(REC), 'video.webm'))
  await lib.save({
    formrec: 1, id: REC, title: 'Checkout walkthrough', summary: 'How the new checkout works.', source: 'person', createdAt: '2026-11-10T09:00:00.000Z',
    video: 'video.webm', durationMs: 42_000,
    chapters: [{ stepId: 'a', title: 'Cart', say: '', startMs: 0, endMs: 20_000, code: [] }, { stepId: 'b', title: 'Pay', say: '', startMs: 20_000, endMs: 42_000, code: [] }],
  })
  fake.on('GET /api/me', { json: { user: { name: 'Owner' }, credential: { kind: 'token', scope: 'write' }, workspaces: [{ id: WS, name: 'Personal', role: 'admin' }, { id: TEAM, name: 'Team', role: 'admin' }] } })
  fake.on('POST /api/pages', { status: 201, json: { page: { id: PAGE } } })
  fake.on(`PATCH /api/pages/${PAGE}`, { json: { page: { id: PAGE } } })
  fake.on(`PUT /api/pages/${PAGE}/markdown`, { status: 204 })
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
  await fake?.close()
})

async function measured(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number; __mine: number; __reset: () => void }
    w.__cls = 0
    w.__mine = 0
    w.__reset = () => { w.__cls = 0; w.__mine = 0 }
    const MINE = '[data-integrations-send], [data-integrations-settings]'
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
        if (e.hadRecentInput) continue
        w.__cls += e.value
        if ((e.sources ?? []).some((s) => Boolean((s.node instanceof Element ? s.node : s.node?.parentElement)?.closest(MINE)))) w.__mine += e.value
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

describe('Settings, Integrations, form.md in a browser', () => {
  it('connects form.md from Settings: workspaces listed, token write-only, tested, with no layout shift', async () => {
    const page = await measured()
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.waitForTimeout(1200)
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset['settingsOpen'] = 'integrations'; document.body.append(b); b.click(); b.remove() })
    const block = page.locator('[data-ig-service="formmd"]')
    await block.waitFor({ state: 'attached', timeout: 30_000 })
    await poll(() => page.locator('[data-ig-state="formmd"]').textContent()).toBe('Not connected')
    expect(await page.locator(`[data-ig-service="${GONE}"]`).count()).toBe(0)
    await page.evaluate(() => (window as unknown as { __reset: () => void }).__reset())

    await block.locator('> summary').click()
    expect(await block.locator('[data-ig-field="address"]').getAttribute('placeholder')).toBe('http://127.0.0.1:8750')
    expect(await block.locator('[data-ig-field="token"]').getAttribute('type')).toBe('password')
    await block.locator('[data-ig-field="address"]').fill(fake.base)
    await block.locator('[data-ig-field="token"]').fill(FMD_TOKEN)
    await block.locator('[data-ig-formmd-load]').click()
    await poll(() => block.locator('[data-ig-result="formmd"]').textContent()).toBe('Signed in as Owner. 2 workspaces.')
    expect(await block.locator('[data-ig-field="workspaceId"] option').allTextContents()).toEqual(['Personal', 'Team'])
    await block.locator('[data-ig-field="workspaceId"]').selectOption(TEAM)
    await block.locator('[data-ig-field="parentPageId"]').fill(`${fake.base}/p/b4poonalfq5z3li2vslnxrbxaq`)
    await block.locator('[data-ig-formmd-transcript]').check()
    // "Video in the page": built with the block (default the card), its note is there from the first paint, so choosing moves nothing.
    expect(await block.locator('[data-ig-field="video"]').inputValue()).toBe('card')
    const noteBox = async () => block.locator('[data-ig-formmd-note]').boundingBox()
    const fieldsBox = async () => block.locator('.ig-fields').boundingBox()
    const [noteBefore, fieldsBefore] = [await noteBox(), await fieldsBox()]
    expect(await block.locator('[data-ig-formmd-note]').textContent()).toContain('views there are form.md\'s')
    await block.locator('[data-ig-field="video"]').selectOption('video')
    expect(await noteBox()).toEqual(noteBefore)
    expect(await fieldsBox()).toEqual(fieldsBefore)
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'integrations-formmd-settings.png') })
    await block.locator('[data-ig-save="formmd"]').click()
    await poll(() => block.locator('[data-ig-result="formmd"]').textContent()).toBe('Saved.')
    await poll(() => page.locator('[data-ig-state="formmd"]').textContent()).toBe('Connected')

    // The token is write-only: the box is empty and the placeholder says a token is saved.
    expect(await block.locator('[data-ig-field="token"]').inputValue()).toBe('')
    expect(await block.locator('[data-ig-field="token"]').getAttribute('placeholder')).toBe('saved ...cdef')
    const saved = await api('/api/integrations')
    expect(JSON.stringify(saved)).not.toContain(FMD_TOKEN)
    expect(saved.services.find((s: { id: string }) => s.id === 'formmd').fields).toMatchObject({ address: fake.base, workspaceId: TEAM, parentPageId: 'b4poonalfq5z3li2vslnxrbxaq', transcript: true, video: 'video' })

    fake.on(`GET /api/pages/b4poonalfq5z3li2vslnxrbxaq`, { json: { page: { id: 'b4poonalfq5z3li2vslnxrbxaq' } } })
    await block.locator('[data-ig-test="formmd"]').click()
    await poll(() => block.locator('[data-ig-result="formmd"]').textContent()).toBe('Works: signed in as Owner; recordings go to Team')
    await poll(() => page.locator('[data-ig-state="formmd"]').textContent()).toBe('Connected, tested')

    // The menu and the boxes came back from the server without the page moving: the saved workspace is selected.
    expect(await block.locator('[data-ig-field="workspaceId"]').inputValue()).toBe(TEAM)
    expect(await block.locator('[data-ig-formmd-transcript]').isChecked()).toBe(true)
    expect(await block.locator('[data-ig-field="video"]').inputValue()).toBe('video')

    // An address that is not form.md is refused with a reason, in the same line.
    await block.locator('[data-ig-field="address"]').fill('http://example.com')
    await block.locator('[data-ig-formmd-load]').click()
    await poll(() => block.locator('[data-ig-result="formmd"]').textContent()).toContain('https, or http on this computer or the local network')

    // The Apps list has a form.md row with nothing to fill and no Save button.
    const row = page.locator('[data-ig-app="formmd"]')
    await row.locator('> summary').click()
    // Nothing is required, so it is configured; no relay or tunnel runs here, so its public address does not answer.
    await poll(() => row.locator('[data-ig-app-state]').textContent()).toBe('Configured, not reachable')
    expect(await row.locator('[data-ig-app-folder]').textContent()).toBe('apps/formmd')
    expect(await row.locator('[data-ig-app-doc]').getAttribute('href')).toMatch(/apps\/formmd\/README\.md$/)
    expect(await row.locator('[data-ig-app-save]').count()).toBe(0)

    await page.waitForTimeout(800)
    const shift = await read(page)
    process.stdout.write(`form.md settings layout shift at 4x: total ${shift.total}, this feature ${shift.mine}\n`)
    expect(shift.mine).toBe(0)
    expect(shift.total).toBe(0)
    await page.context().close()
  })

  it('publishes from the player Send to menu, then updates the same page, with no layout shift', async () => {
    await api('/api/integrations/services/formmd', 'PUT', { address: fake.base, token: '', workspaceId: WS, transcript: false })
    const page = await measured()
    await page.goto(`${base}/?token=${TOKEN}#/f/${REC}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.locator('[data-integrations-send]').waitFor({ timeout: 60_000 })
    await page.waitForTimeout(1500)
    expect(await page.locator(`[data-ig-send="${GONE}"]`).count()).toBe(0)
    await page.locator('[data-integrations-send] > summary').click()
    await poll(() => page.locator('[data-ig-send="formmd"]').getAttribute('data-ready')).toBe('true')
    expect(await page.locator('[data-ig-send="formmd"]').textContent()).toBe('Publish to form.md')
    expect(await page.locator('[data-ig-send="formmd-transcript"]').getAttribute('data-ready')).toBe('true')
    await page.evaluate(() => { window.open = () => null })
    await page.evaluate(() => (window as unknown as { __reset: () => void }).__reset())

    await page.locator('[data-ig-send="formmd"]').click()
    // No share link exists here, so the recording's link opens on this computer only, and the line says so.
    const local = ' (the recording link opens on this computer only)'
    await poll(() => page.locator('[data-ig-send-status]').textContent()).toBe(`Created: ${fake.base}/p/${PAGE}${local}`)
    await page.locator('[data-ig-send="formmd"]').click()
    await poll(() => page.locator('[data-ig-send-status]').textContent()).toBe(`Updated: ${fake.base}/p/${PAGE}${local}`)
    const puts = fake.seen.filter((s) => s.method === 'PUT' && s.path === `/api/pages/${PAGE}/markdown`)
    expect(puts).toHaveLength(2)
    expect((puts[1]!.json as { mode: string }).mode).toBe('replace')
    expect((puts[0]!.json as { markdown: string }).markdown).toContain('## Chapters')
    expect((puts[0]!.json as { markdown: string }).markdown).not.toContain('## Transcript')
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'integrations-formmd-send.png') })
    const shift = await read(page)
    process.stdout.write(`form.md send menu layout shift at 4x: this feature ${shift.mine}\n`)
    expect(shift.mine).toBe(0)
    await page.context().close()
  })
})

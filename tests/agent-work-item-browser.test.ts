/**
 * The Jira row of the player's Prompt for agent dialog in Chromium, against a local fake of Jira Cloud's create issue
 * and Find users calls. The row is in the dialog's first frame at a fixed height; opening the dialog, finding out that
 * Jira is connected, sending, and the result line only change attributes and text. Layout shift is measured with the
 * layout-shift observer at 4x CPU throttling and must be 0; the dialog's and the row's boxes must not move either.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { saveService } from '../src/features/integrations/connections.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'e'.repeat(40)
let app: App
let browser: Browser
let base: string
let jira: http.Server
const issues: any[] = []
const searches: string[] = []

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'ai-jira.js'))) throw new Error('run npm run build first')
  jira = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const send = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
      if (url.pathname === '/rest/api/3/user/search') {
        searches.push(url.searchParams.get('query') ?? '')
        return send(200, [{ accountId: '712020:0a1b2c3d-1111-2222-3333-444455556666', accountType: 'app', displayName: 'Claude Agent', active: true }])
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
        issues.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        return send(201, { id: '10001', key: 'OPS-7', self: 'x' })
      }
      send(404, {})
    })
  })
  await new Promise<void>((r) => jira.listen(0, '127.0.0.1', r))
  const dataDir = await tempDir('formrec-awi-e2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await saveService(dataDir, 'jira', { site: `http://127.0.0.1:${(jira.address() as AddressInfo).port}`, email: 'owner@example.com', token: 'api-token-1', project: 'OPS', issueType: 'Task' })
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [], provider: 'local' }) })
  const lib = app.features.library
  await lib.save({
    formrec: 1, id: 'billing', title: 'Billing page', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 6000,
    chapters: [{ stepId: 'b', title: 'Fix the total', say: 'We need to fix the rounding on the total.', startMs: 0, endMs: 3000, code: [] }],
  })
  await writeFile(lib.file('billing', 'video.webm'), '')
  browser = await chromium.launch()
}, 120_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
  await new Promise((r) => jira?.close(r))
})

describe('Send to Jira from the Prompt for agent dialog', () => {
  it('sends the prompt to the assignee typed, with nothing moving at 4x CPU throttling', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.addInitScript(() => {
      const w = window as unknown as { __shift: number; __own: number }
      w.__shift = 0
      w.__own = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; sources: { node?: Node }[] }[]) {
          w.__shift += e.value
          const nodes = e.sources.map((s) => (s.node instanceof Element ? s.node : s.node?.parentElement) ?? null)
          if (nodes.some((n) => n?.closest('[data-ai-action], [data-ai-prompt-dialog]'))) w.__own += e.value
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await page.goto(`${base}/?token=${TOKEN}#/f/billing`)
    await page.waitForSelector('[data-ai-prompt-open]')
    await page.click('[data-ai-prompt-open]')
    await page.waitForSelector('[data-ai-jira-send][data-ready="true"]')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-prompt-text]')?.value ?? '').includes('Action plan'))
    const boxes = () => page.evaluate(() => ['[data-ai-prompt-dialog]', '[data-ai-jira]', '[data-ai-jira-who]', '[data-ai-jira-send]', '[data-ai-prompt-text]'].map((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return [s, r.x, r.y, r.width, r.height] }))
    const before = await boxes()
    await page.selectOption('[data-ai-prompt-target]', 'cursor')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-prompt-text]')?.value ?? '').includes('Task for Cursor'))
    await page.fill('[data-ai-jira-who]', 'Claude Agent')
    await page.click('[data-ai-jira-send]')
    await page.waitForFunction(() => (document.querySelector('[data-ai-jira-status]')?.textContent ?? '').startsWith('Created OPS-7 for Claude Agent'))
    expect(await page.textContent('[data-ai-jira-link]')).toBe('OPS-7')
    expect(await page.getAttribute('[data-ai-jira-link]', 'href')).toMatch(/\/browse\/OPS-7$/)
    expect(await boxes()).toEqual(before)
    expect(searches).toEqual(['Claude Agent'])
    expect(issues).toHaveLength(1)
    expect(issues[0].fields).toMatchObject({ project: { key: 'OPS' }, issuetype: { name: 'Task' }, assignee: { accountId: '712020:0a1b2c3d-1111-2222-3333-444455556666' } })
    expect(JSON.stringify(issues[0].fields.description)).toContain('Task for Cursor: Billing page')
    const own = await page.evaluate(() => (window as unknown as { __own: number }).__own)
    const all = await page.evaluate(() => (window as unknown as { __shift: number }).__shift)
    console.log(`jira row layout shift (own): ${own.toFixed(4)}, whole page: ${all.toFixed(4)}`)
    expect(own).toBe(0)
    await context.close()
  })

  it('says so, in the same place, when Jira is not connected', async () => {
    const { removeService } = await import('../src/features/integrations/connections.js')
    await removeService(app.features.library.dataDir, 'jira')
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    await page.goto(`${base}/?token=${TOKEN}#/f/billing`)
    await page.waitForSelector('[data-ai-prompt-open]')
    await page.click('[data-ai-prompt-open]')
    await page.waitForFunction(() => (document.querySelector('[data-ai-jira-status]')?.textContent ?? '').startsWith('Jira is not connected'))
    expect(await page.getAttribute('[data-ai-jira-send]', 'data-ready')).toBe('false')
    const before = issues.length
    await page.click('[data-ai-jira-send]')
    expect(issues).toHaveLength(before)
    await context.close()
  })
})

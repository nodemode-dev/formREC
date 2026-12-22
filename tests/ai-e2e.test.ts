/**
 * The ai feature in Chromium: the player's AI panel (make, edit, tasks, documents, messages), the Prompt for agent
 * dialog, #/ask with citations that open the player at the moment, and Settings, AI. Layout shift is measured with
 * the layout-shift observer at 4x CPU throttling. Needs `npm run build` (serves dist/web). Screenshots go to
 * FORMREC_SHOTS when it is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { has } from '../src/features/ai/media.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'f'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'ai-panel.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-ai-e2e-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await fetch(`${base}/api/ai/settings`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: [], provider: 'local' }) })
  const lib = app.features.library
  await lib.save({
    formrec: 1, id: 'billing', title: 'Billing page', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 6000,
    chapters: [
      { stepId: 'a', title: 'Open billing', say: 'Open https://example.com/billing and look at the plans.', startMs: 0, endMs: 2000, code: [] },
      { stepId: 'b', title: 'Fix the total', say: 'We need to fix the rounding on the total.', startMs: 2000, endMs: 4000, code: [{ path: 'src/total.ts', line: 3, status: 'ok' }] },
      { stepId: 'c', title: 'Send it', say: 'Send the invoice preview to the finance team.', startMs: 4000, endMs: 6000, code: [] },
    ],
  })
  if (await has('ffmpeg')) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=6', '-c:v', 'libvpx', '-b:v', '300k', '-deadline', 'realtime', '-cpu-used', '8', '-y', lib.file('billing', 'video.webm')])
  else await writeFile(lib.file('billing', 'video.webm'), '')
  browser = await chromium.launch()
}, 180_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

async function open(hash: string): Promise<{ page: Page; shift: () => Promise<number>; all: () => Promise<string> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    const w = window as unknown as { __shift: number; __ai: number; __src: string[] }
    w.__shift = 0
    w.__ai = 0
    w.__src = []
    new PerformanceObserver((list) => {
      // Every shift counts here, even right after input: the panel fills in place or not at all. A shift whose moved
      // nodes are inside what this feature draws counts as the feature's own.
      for (const e of list.getEntries() as unknown as { value: number; sources: { node?: Node }[] }[]) {
        w.__shift += e.value
        const nodes = e.sources.map((s) => (s.node instanceof Element ? s.node : s.node?.parentElement) ?? null)
        if (nodes.some((n) => n?.closest('[data-ai-panel], [data-ai-action], [data-view="ask"], [data-ai-settings]'))) w.__ai += e.value
        w.__src.push(nodes.map((n) => n?.className ?? '?').join(','))
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await page.goto(`${base}/?token=${TOKEN}#${hash}`)
  return {
    page,
    shift: () => page.evaluate(() => (window as unknown as { __ai: number }).__ai),
    all: () => page.evaluate(() => { const w = window as unknown as { __shift: number; __src: string[] }; return `${w.__shift.toFixed(4)} [${w.__src.join(' | ')}]` }),
  }
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}

describe('ai in the browser', () => {
  it('makes, edits and shows outputs in the player AI panel without moving anything', async () => {
    const { page, shift, all } = await open('/f/billing')
    await page.waitForSelector('[data-ai-panel] [data-ai-note]', { state: 'attached' })
    await page.waitForFunction(() => document.querySelector('[data-ai-note]')?.textContent !== 'Loading...')
    await page.waitForTimeout(600)
    const atLoad = await shift()
    await page.click('[data-player-tab="ai"]')
    await page.click('[data-ai-generate-all]')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-out="summary"]')?.value ?? '') !== '')
    expect(await page.inputValue('[data-ai-out="title"]')).toBe('Open billing: Fix the total, Send it')
    await page.waitForTimeout(400)
    const afterMake = await shift()
    await shot(page, 'ai-panel-summary')
    await page.fill('[data-ai-out="title"]', 'Billing fixes')
    await page.press('[data-ai-out="title"]', 'Tab')
    await page.waitForFunction(() => document.querySelector('[data-ai-by="title"]')?.textContent === 'By you')
    await page.click('[data-ai-tab="tasks"]')
    await page.waitForSelector('[data-ai-task]:not([hidden])')
    const tasks = await page.$$eval('[data-ai-task]:not([hidden]) .ai-row-text', (els) => els.map((e) => e.textContent))
    expect(tasks).toEqual(expect.arrayContaining(['We need to fix the rounding on the total.', 'Send the invoice preview to the finance team.']))
    expect(await page.getAttribute('[data-ai-cta] a', 'href')).toBe('https://example.com/billing')
    await page.click('[data-ai-task] [data-ai-task-check]')
    await page.waitForSelector('[data-ai-task].is-done')
    await shot(page, 'ai-panel-tasks')
    await page.click('[data-ai-tab="documents"]')
    await page.selectOption('[data-ai-kind="document"]', 'issue-github')
    await page.click('[data-ai-regen="document"]')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-out="document"]')?.value ?? '').includes('Steps to reproduce'))
    await shot(page, 'ai-panel-documents')
    await page.click('[data-ai-tab="messages"]')
    await page.selectOption('[data-ai-tone="message"]', 'formal')
    await page.selectOption('[data-ai-kind="message"]', 'msg-email')
    await page.click('[data-ai-regen="message"]')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-out="message"]')?.value ?? '').startsWith('Subject: '))
    expect(await page.inputValue('[data-ai-out="message"]')).toContain('Hello,')
    await shot(page, 'ai-panel-messages')
    const total = await shift()
    console.log(`ai layout shift (the feature's own): player load ${atLoad.toFixed(4)}, after Make all ${afterMake.toFixed(4)}, whole session ${total.toFixed(4)}; every shift on the page: ${await all()}`)
    expect(atLoad).toBe(0)
    expect(afterMake).toBe(0)
    await page.context().close()
  })

  it('turns the recording into a prompt for an agent', async () => {
    const { page, shift } = await open('/f/billing')
    await page.click('[data-ai-prompt-open]')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-prompt-text]')?.value ?? '').includes('Action plan'))
    expect(await page.inputValue('[data-ai-prompt-text]')).toContain('# Task for Claude Code: Billing page')
    await page.selectOption('[data-ai-prompt-target]', 'cursor')
    await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>('[data-ai-prompt-text]')?.value ?? '').includes('Task for Cursor'))
    expect(await page.inputValue('[data-ai-prompt-text]')).toContain('Code: src/total.ts:3')
    await shot(page, 'ai-prompt-dialog')
    expect(await shift()).toBe(0)
    await page.context().close()
  })

  it('answers questions over the library with citations that open the player at the moment', async () => {
    const { page, shift } = await open('/ask')
    await page.waitForSelector('[data-view="ask"]')
    await page.fill('[data-ai-ask-input]', 'invoice finance team')
    await page.click('[data-ai-ask-go]')
    await page.waitForSelector('[data-ai-citation]:not([hidden])')
    expect(await page.textContent('[data-ai-answer] [data-ai-chip="1"]')).toBe('Billing page, 0:04')
    await shot(page, 'ai-ask')
    const askShift = await shift()
    console.log(`ai layout shift: #/ask ${askShift.toFixed(4)}`)
    expect(askShift).toBe(0)
    await page.click('[data-ai-citation] [data-ai-cite-link]')
    await page.waitForSelector('[data-view="player"]')
    await page.waitForFunction(() => {
      const v = document.querySelector<HTMLVideoElement>('[data-player-stage] video')
      return v !== null && v.currentTime >= 3.9
    }, undefined, { timeout: 10_000 }).catch(() => undefined)
    const t = await page.evaluate(() => document.querySelector<HTMLVideoElement>('[data-player-stage] video')?.currentTime ?? 0)
    if (await has('ffmpeg')) expect(t).toBeGreaterThanOrEqual(3.9)
    await page.context().close()
  })

  it('has an AI section in Settings that never shows the key', async () => {
    const { page } = await open('/')
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
    await page.click('[data-settings-tab="ai"]')
    await page.waitForFunction(() => document.querySelector('[data-ai-key-state]')?.textContent === 'No key')
    await page.fill('[data-ai-set="key"]', 'sk-ant-e2e-secret-1')
    await page.click('[data-ai-set="save-key"]')
    await page.waitForFunction(() => document.querySelector('[data-ai-key-state]')?.textContent === 'A key is saved, ends et-1')
    expect(await page.inputValue('[data-ai-set="key"]')).toBe('')
    await page.click('[data-ai-auto="notes"]')
    await page.waitForFunction(() => document.querySelector('[data-ai-set-state]')?.textContent === 'Saved.')
    await shot(page, 'ai-settings')
    const settings = await (await fetch(`${base}/api/ai/settings`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { auto: string[]; hasKey: boolean }
    expect(settings.hasKey).toBe(true)
    expect(settings.auto).toEqual(['notes'])
    expect(await page.content()).not.toContain('sk-ant-e2e-secret-1')
    await page.context().close()
  })
})

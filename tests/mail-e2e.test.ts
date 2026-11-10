/**
 * Settings, Email in Chromium: the section is drawn with all three providers in place, a person fills in an SMTP
 * server, saves, sends a test email that a real SMTP server receives, and the page measures no layout shift (CLS 0).
 * Needs `npm run build` (the server serves dist/web). Screenshots go to FORMREC_SHOTS (default: the OS temp folder).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { startSmtp, type SmtpServer } from './mail-helpers.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const SHOTS = process.env.FORMREC_SHOTS ?? path.join(os.tmpdir(), 'formrec-mail-shots')
const TOKEN = 'e'.repeat(40)
let app: App
let base: string
let browser: Browser
let smtp: SmtpServer

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'features', 'mail.js'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  smtp = await startSmtp({ mode: 'plain', authMethods: ['PLAIN'], user: 'me@example.com', password: 'pw' })
  app = createApp({ dataDir: await tempDir('formrec-mail-e2e-'), token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch({ channel: 'chromium' })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
  await smtp?.close()
})

describe('Settings, Email', () => {
  it('saves an SMTP server, sends a test email, and shifts nothing', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
    await page.addInitScript(() => {
      ;(window as any).__shift = 0
      ;(window as any).__shifted = []
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as any[]) {
          if (e.hadRecentInput) continue
          ;(window as any).__shift += e.value
          for (const s of e.sources ?? []) (window as any).__shifted.push(`${s.node?.nodeName}.${s.node?.className ?? ''}`)
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.click('[data-tool="settings"]')
    await page.click('[data-settings-tab="mail"]')
    const root = page.locator('[data-mail-settings]')
    await root.waitFor()
    await expect.poll(() => page.locator('[data-mail-state]').textContent()).toMatch(/enter the SMTP server|Not set up/)
    // All three providers are on the page from the start.
    expect(await page.locator('[data-mail-group]').count()).toBe(3)

    await page.selectOption('[data-mail-field="provider"]', 'smtp')
    await page.fill('[data-mail-field="from"]', 'Me <me@example.com>')
    await page.fill('[data-mail-field="smtp.host"]', '127.0.0.1')
    await page.fill('[data-mail-field="smtp.port"]', String(smtp.port))
    await page.selectOption('[data-mail-field="smtp.security"]', 'none')
    await page.fill('[data-mail-field="smtp.user"]', 'me@example.com')
    await page.fill('[data-mail-field="smtp.password"]', 'pw')
    await page.click('[data-mail-save]')
    await expect.poll(() => page.locator('[data-mail-state]').textContent()).toMatch(/^Ready: smtp/)
    // The password is not sent back: the field is empty and says "saved".
    expect(await page.inputValue('[data-mail-field="smtp.password"]')).toBe('')
    expect(await page.getAttribute('[data-mail-field="smtp.password"]', 'placeholder')).toBe('saved')

    await page.fill('[data-mail-field="test.to"]', 'ana@example.com')
    await page.click('[data-mail-test]')
    await expect.poll(() => page.locator('[data-mail-result]').textContent()).toBe('Sent through smtp to ana@example.com.')
    expect(smtp.messages.at(-1)).toMatchObject({ from: 'me@example.com', to: ['ana@example.com'] })
    await expect.poll(() => page.locator('[data-mail-recent-row]').count()).toBe(1)
    await page.waitForTimeout(300)
    const shift = await page.evaluate(() => (window as any).__shift as number)
    process.stdout.write(`mail settings layout shift: ${shift} ${JSON.stringify(await page.evaluate(() => (window as any).__shifted))}\n`)
    expect(shift).toBeLessThan(0.001)
    await page.locator('[data-settings-page="mail"]').screenshot({ path: path.join(SHOTS, 'mail-settings.png') })
    await page.close()
  })
})

/**
 * The integrations feature in a real browser: the player's Send to menu posting to a fake Slack, the #/meetings view
 * from a fake calendar, Settings, Integrations, and a page recording itself through formrec-sdk.js after pairing.
 * Layout shift is measured on each view at 4x CPU throttling. Needs `npm run build` (serves dist/web).
 * Screenshots go to FORMREC_SHOTS when it is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const WEB = path.join(ROOT, 'dist', 'web')
const TOKEN = 'g'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
const REC = 'checkout-walkthrough-2026-11-10'
let app: App
let browser: Browser
let base: string
let fake: Fake
let sdkPort = 0

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

const ics = (now: number) => {
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const ev = (uid: string, startMs: number, mins: number, title: string, extra: string[] = []) =>
    ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${stamp(startMs)}`, `DTEND:${stamp(startMs + mins * 60_000)}`, `SUMMARY:${title}`, ...extra, 'END:VEVENT']
  return ['BEGIN:VCALENDAR', 'VERSION:2.0',
    ...ev('a', now + 20 * 60_000, 30, 'Design review', ['ORGANIZER;CN=Ada Lovelace:mailto:ada@example.com', 'LOCATION:https://meet.google.com/abc-defg-hij']),
    ...ev('b', now + 3 * 3600_000, 45, 'Customer call: onboarding', ['DESCRIPTION:Join https://acme.zoom.us/j/123']),
    ...ev('c', now + 26 * 3600_000, 15, 'Standup', ['LOCATION:Room 4']),
    'END:VCALENDAR', ''].join('\r\n')
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'formrec-sdk.js'))) throw new Error('run npm run build first')
  fake = await fakeServices()
  const dataDir = await tempDir('formrec-ie2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const lib = app.features.library
  await lib.prepare(REC)
  await copyFile(path.join(ROOT, 'demos', 'self-tour', 'video.webm'), path.join(lib.folder(REC), 'video.webm'))
  await lib.save({
    formrec: 1, id: REC, title: 'Checkout walkthrough', summary: 'How the new checkout works, from cart to receipt.', source: 'person', createdAt: '2026-11-10T09:00:00.000Z',
    video: 'video.webm', durationMs: 42_000,
    chapters: [{ stepId: 'a', title: 'Cart', say: '', startMs: 0, endMs: 20_000, code: [] }, { stepId: 'b', title: 'Pay', say: '', startMs: 20_000, endMs: 42_000, code: [] }],
  })
  fake.on('POST /slack', { text: 'ok' })
  fake.on('GET /cal.ics', { text: ics(Date.now()), type: 'text/calendar' })
  await api('/api/integrations/services/slack', 'PUT', { webhookUrl: `${fake.base}/slack`, channel: '#product' })
  await api('/api/integrations/services/github', 'PUT', { repo: 'acme/shop' })
  await api('/api/integrations/services/calendar', 'PUT', { url: `${fake.base}/cal.ics` })
  await api('/api/integrations/webhooks', 'POST', { label: 'Zapier catch hook', url: `${fake.base}/zap`, events: ['saved', 'viewed'] })
  const sdk = await api('/api/integrations/sdk', 'PUT', { enabled: true, port: 0 + 47_000 + Math.floor(Math.random() * 10_000) })
  sdkPort = sdk.running
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--auto-accept-this-tab-capture', '--autoplay-policy=no-user-gesture-required'] })
})
afterAll(async () => {
  await api('/api/integrations/sdk', 'PUT', { enabled: false }).catch(() => undefined)
  await browser?.close()
  await app?.close()
  await fake?.close()
})

/**
 * A page whose layout shifts (not caused by input) are summed in window.__cls, at 4x CPU throttling, and in
 * window.__mine those whose moved nodes are this feature's (the Send to menu, the Settings section, Meetings).
 * The player has a small shift of its own around the video stage, with or without this feature (measured by
 * blocking features/integrations.js), so the player test holds this feature's share to zero and reports the total.
 */
async function measured(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, permissions: ['clipboard-read', 'clipboard-write'] })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number; __mine: number }
    w.__cls = 0
    w.__mine = 0
    const MINE = '[data-integrations-send], [data-integrations-settings], [data-view="meetings"]'
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
        if (e.hadRecentInput) continue
        w.__cls += e.value
        const ours = (e.sources ?? []).some((s) => {
          const el = s.node instanceof Element ? s.node : s.node?.parentElement
          return Boolean(el?.closest(MINE))
        })
        if (ours) w.__mine += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

const cls = (page: Page) => page.evaluate(() => (window as unknown as { __cls: number }).__cls)
/** Other agents' suites share this machine: waits are generous, never timing assertions. */
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 30_000 })
const mine = (page: Page) => page.evaluate(() => (window as unknown as { __mine: number }).__mine)
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `integrations-${name}.png`) }) }

describe('integrations in a browser', () => {
  it('sends a recording to Slack from the player Send to menu, with no layout shift', async () => {
    const page = await measured()
    await page.goto(`${base}/?token=${TOKEN}#/f/${REC}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.locator('[data-integrations-send]').waitFor({ timeout: 60_000 })
    await page.waitForTimeout(1500)
    const shift = await cls(page)
    process.stdout.write(`integrations layout shift, player: total ${shift}, this feature ${await mine(page)}\n`)
    expect(await mine(page)).toBe(0)
    expect(shift).toBeLessThan(0.01)
    await page.locator('[data-integrations-send] > summary').click()
    await poll(() => page.locator('[data-ig-send="slack"]').getAttribute('data-ready')).toBe('true')
    expect(await page.locator('[data-ig-send="teams"]').getAttribute('data-ready')).toBe('false')
    await shot(page, 'send-menu')
    await page.locator('[data-ig-send="slack"]').click()
    await poll(() => page.locator('[data-ig-send-status]').textContent()).toContain('Posted')
    const posted = fake.seen.find((s) => s.path === '/slack')!.json as { channel: string; blocks: unknown[] }
    expect(posted.channel).toBe('#product')
    expect(JSON.stringify(posted)).toContain('Checkout walkthrough')
    await page.locator('[data-ig-send="copy-link"]').click()
    await poll(() => page.locator('[data-ig-send-status]').textContent()).toBe('Copied.')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`#/f/${REC}`)
    await page.context().close()
  })

  it('lists meetings from the calendar with Record links to the Meeting mode', async () => {
    const page = await measured()
    await page.goto(`${base}/?token=${TOKEN}#/meetings`)
    await page.locator('[data-view="meetings"]').waitFor()
    await page.waitForTimeout(1500)
    const shift = await cls(page)
    process.stdout.write(`integrations layout shift, meetings: ${shift}\n`)
    expect(shift).toBe(0)
    const rows = page.locator('[data-ig-meeting]')
    expect(await rows.count()).toBe(3)
    const href = await page.locator('[data-ig-record]').first().getAttribute('href')
    expect(href).toMatch(/^#\/record\/meeting\?meeting=m-[a-f0-9]{16}$/)
    expect(await page.locator('[data-ig-join]').first().getAttribute('href')).toBe('https://meet.google.com/abc-defg-hij')
    await shot(page, 'meetings')
    // Record opens the studio (not Home) with the Meeting layout chosen.
    await page.locator('[data-ig-record]').first().click()
    await page.locator('[data-view="studio"]').waitFor()
    expect(await page.locator('[data-view="studio"] [data-mode="meeting"]').getAttribute('aria-pressed')).toBe('true')
    await page.context().close()
  })

  it('shows every connection in Settings, Integrations, and tests one', async () => {
    const page = await measured()
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.waitForTimeout(1200)
    const shift = await cls(page)
    process.stdout.write(`integrations layout shift, home with settings built: total ${shift}, this feature ${await mine(page)}\n`)
    expect(await mine(page)).toBe(0)
    expect(shift).toBeLessThan(0.01)
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset['settingsOpen'] = 'integrations'; document.body.append(b); b.click(); b.remove() })
    await poll(() => page.locator('[data-ig-state="slack"]').textContent()).toBe('Connected')
    expect(await page.locator('[data-ig-state="jira"]').textContent()).toBe('Not connected')
    expect(await page.locator('[data-ig-webhook]').count()).toBe(1)
    await page.locator('[data-ig-service="slack"] > summary').click()
    expect(await page.locator('[data-ig-service="slack"] [data-ig-field="webhookUrl"]').inputValue()).toBe('')
    expect(await page.locator('[data-ig-service="slack"] [data-ig-field="webhookUrl"]').getAttribute('placeholder')).toContain('saved ')
    await page.locator('[data-ig-test="slack"]').click()
    await poll(() => page.locator('[data-ig-result="slack"]').textContent()).toContain('Works')
    await poll(() => page.locator('[data-ig-state="slack"]').textContent()).toBe('Connected, tested')
    await shot(page, 'settings')
    await page.locator('[data-ig-sdk-state]').scrollIntoViewIfNeeded()
    await shot(page, 'settings-sdk')
    await page.context().close()
  })

  it('records a web page through formrec-sdk.js after the person approves its code', async () => {
    fake.on('GET /app.html', { type: 'text/html', text: `<!doctype html><title>Acme shop</title><h1>Acme shop</h1><script src="http://127.0.0.1:${sdkPort}/formrec-sdk.js"></script>` })
    const context = await browser.newContext({ viewport: { width: 800, height: 500 } })
    const page = await context.newPage()
    await page.goto(`${fake.base}/app.html`)
    expect(await page.evaluate(() => (window as any).FormRec.isSupported())).toBe(true)
    await page.evaluate((server) => {
      const w = window as any
      w.rec = w.FormRec.recorder({ server, name: 'Acme shop', onCode: (c: string) => { w.code = c } })
      w.paired = w.rec.pair()
    }, `http://127.0.0.1:${sdkPort}`)
    await poll(() => page.evaluate(() => (window as any).code)).toMatch(/^\d{6}$/)
    const code = await page.evaluate(() => (window as any).code as string)
    const waiting = (await api('/api/integrations/sdk')).waiting as { id: string; code: string; origin: string }[]
    expect(waiting).toHaveLength(1)
    expect(waiting[0]).toMatchObject({ code, origin: fake.base })
    await api(`/api/integrations/sdk/pairings/${waiting[0]!.id}`, 'POST', { approve: true })
    await page.evaluate(() => (window as any).paired)
    await page.evaluate(() => (window as any).rec.start({ audio: false }))
    await page.waitForTimeout(1500)
    const saved = await page.evaluate(() => (window as any).rec.stop({ title: 'Acme checkout bug' })) as { id: string; player: string }
    expect(saved.player).toBe(`${base}/#/f/${saved.id}`)
    const rec = await api(`/api/recordings/${saved.id}`)
    expect(rec).toMatchObject({ title: 'Acme checkout bug', mode: 'screen', video: 'video.webm' })
    expect(rec.durationMs).toBeGreaterThan(1000)
    const video = await fetch(`${base}/api/recordings/${saved.id}/video.webm?token=${TOKEN}`)
    expect((await video.arrayBuffer()).byteLength).toBeGreaterThan(1000)
    // The saved event reached the webhook, signed.
    await expect.poll(() => fake.seen.filter((s) => s.path === '/zap' && s.headers['x-formrec-event'] === 'saved').length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    await context.close()
  })
})

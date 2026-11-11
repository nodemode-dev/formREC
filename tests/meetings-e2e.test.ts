/**
 * The meetings feature in a real browser: the #/meetings view from a calendar (layout shift 0 at 4x CPU throttling),
 * the per-meeting record switch and the auto-record rule, "Record a meeting" by pasting a link (the notetaker joins a
 * local fake meeting and a recording appears in the library), the in-progress offer, and a Meeting take on this computer:
 * the consent step before Record, the always-visible Recording indicator while it records, stopping from it, and the
 * saved recording marked as a meeting. Needs `npm run build` (serves dist/web) and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { fakeMeeting, type FakeMeeting } from './meetings-fake.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'm'.repeat(40)
const SHOTS = process.env['FORMREC_SHOTS']
let app: App
let browser: Browser
let base: string
let fake: Fake
let meeting: FakeMeeting

async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return res.json()
}

const ics = (now: number) => {
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const ev = (uid: string, startMs: number, mins: number, title: string, extra: string[] = []) =>
    ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${stamp(startMs)}`, `DTEND:${stamp(startMs + mins * 60_000)}`, `SUMMARY:${title}`, ...extra, 'END:VEVENT']
  const people = (...a: string[]) => a.map((x) => `ATTENDEE:mailto:${x}`)
  return ['BEGIN:VCALENDAR', 'VERSION:2.0',
    ...ev('now', now - 10 * 60_000, 40, 'Design review', ['ORGANIZER;CN=Ada:mailto:ada@acme.com', 'LOCATION:https://meet.google.com/abc-defg-hij', ...people('ada@acme.com', 'bob@acme.com', 'me@acme.com')]),
    ...ev('later', now + 3 * 3600_000, 45, 'Customer call', ['DESCRIPTION:Join https://acme.zoom.us/j/123456789', ...people('me@acme.com', 'dan@client.org')]),
    ...ev('one', now + 5 * 3600_000, 30, 'One to one', ['LOCATION:https://meet.google.com/zzz-yyyy-xxx', ...people('me@acme.com', 'ada@acme.com')]),
    ...ev('past', now - 3 * 86_400_000, 30, 'Retro last week', ['LOCATION:https://meet.google.com/old-oldd-old', ...people('me@acme.com', 'ada@acme.com', 'bob@acme.com')]),
    'END:VCALENDAR', ''].join('\r\n')
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'meetings-view.js'))) throw new Error('run npm run build first')
  fake = await fakeServices()
  meeting = await fakeMeeting({ endAfterMs: 7000 })
  const dataDir = await tempDir('formrec-me2e-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  fake.on('GET /cal.ics', { text: ics(Date.now()), type: 'text/calendar' })
  await api('/api/integrations/services/calendar', 'PUT', { url: `${fake.base}/cal.ics` })
  await api('/api/meetings/settings', 'PUT', { internalDomains: ['acme.com'], notetaker: { aloneSeconds: 5, admitMinutes: 1 } })
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--auto-accept-this-tab-capture', '--autoplay-policy=no-user-gesture-required'] })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
  await fake?.close()
  await meeting?.close()
})

async function measured(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: number }
    w.__cls = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) w.__cls += e.value
    }).observe({ type: 'layout-shift', buffered: true })
  })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  return page
}
const cls = (page: Page) => page.evaluate(() => (window as unknown as { __cls: number }).__cls)
const shot = async (page: Page, name: string) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `meetings-${name}.png`) }) } }

describe('Meetings in a browser', () => {
  it('lists today and the last 30 days with record switches, the auto-record rule and a paste-a-link notetaker, with no layout shift', async () => {
    const page = await measured()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    await page.goto(`${base}/?token=${TOKEN}#/meetings`)
    await page.locator('[data-view="meetings"]').waitFor()
    await page.waitForTimeout(1500)
    const shift = await cls(page)
    process.stdout.write(`meetings layout shift: ${shift}\n`)
    expect(shift).toBe(0)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    expect(await page.locator('[data-ig-meeting]').count()).toBe(4)
    expect(await page.locator('[data-mt-group="earlier"] [data-ig-meeting]').count()).toBe(1)
    await shot(page, 'view')

    // The rule marks meetings; the person's switch beats it and is kept.
    const marks = async () => page.locator('[data-mt-mark]').evaluateAll((els) => (els as HTMLInputElement[]).map((e) => e.checked))
    expect(await marks()).toEqual([false, false, false, false])
    await page.locator('[data-mt-rule]').selectOption('internal-no-1on1')
    await expect.poll(marks, { timeout: 15_000 }).toEqual([true, false, false, true])
    const lateId = (await page.locator('[data-ig-meeting]').nth(1).getAttribute('data-ig-meeting'))!
    await page.locator(`[data-mt-mark="${lateId}"]`).evaluate((e) => (e as HTMLInputElement).click())
    await expect.poll(async () => (await api('/api/meetings')).meetings.find((m: any) => m.id === lateId)?.why, { timeout: 15_000 }).toBe('toggle')
    expect(await cls(page)).toBe(0)

    // Paste a link: the notetaker joins the fake meeting and the run shows its state in place.
    await page.locator('[data-mt-link]').fill(meeting.url)
    await page.locator('[data-mt-send]').click()
    await expect.poll(() => page.locator('[data-mt-run]').count(), { timeout: 20_000 }).toBe(1)
    await expect.poll(() => meeting.joined[0], { timeout: 60_000 }).toBe('FormRec Notetaker (recording)')
    await expect.poll(() => page.locator('[data-mt-run]').getAttribute('data-state'), { timeout: 60_000 }).toBe('recording')
    await shot(page, 'notetaker-running')
    await expect.poll(() => page.locator('[data-mt-run]').getAttribute('data-state'), { timeout: 90_000 }).toBe('saved')
    const href = await page.locator('[data-mt-run-open]').getAttribute('href')
    expect(href).toMatch(/^#\/f\//)
    const rec = await api(`/api/recordings/${href!.slice(4)}`)
    expect(rec.chapters.length).toBeGreaterThanOrEqual(2)
    expect(await cls(page)).toBe(0)
    await page.context().close()
  }, 240_000)

  it('offers to record the meeting in progress', async () => {
    const page = await measured()
    await page.goto(`${base}/?token=${TOKEN}#/library`)
    await page.locator('[data-meetings-offer]:not([hidden])').waitFor({ timeout: 45_000 })
    expect(await page.locator('[data-meetings-offer-title]').textContent()).toBe('Design review')
    expect(await page.locator('[data-meetings-offer-record]').getAttribute('href')).toMatch(/^#\/record\/meeting\?meeting=m-[a-f0-9]{16}$/)
    expect(await cls(page)).toBe(0)
    await shot(page, 'offer')
    await page.context().close()
  }, 90_000)

  it('asks for consent before a Meeting take, shows the Recording indicator while it records, and stops from it', async () => {
    const page = await measured()
    const id = (await api('/api/meetings')).meetings.find((m: any) => m.title === 'Design review').id
    await page.goto(`${base}/?token=${TOKEN}#/record/meeting?meeting=${id}`)
    await page.locator('[data-view="studio"]').waitFor()
    const act = (n: string) => page.locator(`[data-studio-action="${n}"]`)
    await page.locator('[data-mode="meeting"]').click()
    await act('ready').click()
    await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toBe('Ready. Guests can join now.')
    expect(await page.locator('[data-meetings-indicator]').isHidden()).toBe(true)

    await act('record').click()
    await page.locator('[data-meetings-consent]').waitFor({ state: 'visible' })
    expect(await page.locator('[data-meetings-consent-message]').inputValue()).toMatch(/being recorded by FormRec/)
    await shot(page, 'consent')
    // Cancel: nothing records.
    await page.locator('[data-meetings-consent-cancel]').click()
    await page.locator('[data-meetings-consent]').waitFor({ state: 'hidden' })
    expect(await page.locator('[data-view="studio"]').getAttribute('data-state')).toBe('ready')
    expect(await page.locator('[data-meetings-indicator]').isHidden()).toBe(true)

    await act('record').click()
    await page.locator('[data-meetings-consent-start]').click()
    await expect.poll(() => page.locator('[data-view="studio"]').getAttribute('data-state'), { timeout: 20_000 }).toBe('recording')
    const indicator = page.locator('[data-meetings-indicator]')
    await indicator.waitFor({ state: 'visible' })
    expect(await page.locator('[data-meetings-indicator-text]').textContent()).toBe('Recording')
    await page.waitForTimeout(2500)
    await shot(page, 'indicator')
    // The indicator stays visible on every view while the take records.
    await indicator.locator('[data-meetings-indicator-stop]').click()
    await expect.poll(() => page.locator('[data-view="studio"]').getAttribute('data-state'), { timeout: 20_000 }).toBe('stopped')
    expect(await indicator.isHidden()).toBe(true)
    await expect.poll(() => page.locator('[data-studio-status]').textContent(), { timeout: 20_000 }).toMatch(/^Stopped/)
    await act('save').click()
    await page.waitForURL(/#\/f\//, { timeout: 30_000 })
    const rid = decodeURIComponent(page.url().split('#/f/')[1]!)
    await expect.poll(async () => (await api(`/api/meetings/recordings/${rid}`))?.via, { timeout: 20_000 }).toBe('this-computer')
    const file = await api(`/api/meetings/recordings/${rid}`)
    expect(file).toMatchObject({ title: 'Design review', meetingId: id, consent: { noticeShown: true } })
    expect(file.attendees).toEqual(expect.arrayContaining(['ada@acme.com', 'bob@acme.com']))
    await expect.poll(async () => (await fetch(`${base}/api/recordings/${rid}/meeting-recap.md?token=${TOKEN}`)).status, { timeout: 30_000 }).toBe(200)
    expect(await cls(page)).toBeLessThan(0.05)
    await page.context().close()
  }, 180_000)
})

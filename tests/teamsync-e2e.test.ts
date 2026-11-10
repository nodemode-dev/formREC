/**
 * The Team view in Chromium (needs `npm run build`): a member's FormRec, enrolled on a real relay, lists the team space's
 * recording drawn once into reserved space, plays it in the team player (the relay's share page in a frame), saves a
 * copy into the library, and Settings lists the followed space. Layout shift is measured with the layout-shift observer
 * and must be 0 on every route. Screenshots go to FORMREC_SHOTS when set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { clientFor } from '../src/features/relay/publish.js'
import { runtimeFor } from '../src/features/relay/runtime.js'
import { connect, makeRecording, startTestApp, startTestRelay, stopTestApp, TOKEN, WEB, type TestApp, type TestRelay } from './relay-kit.js'

const SHOTS = process.env['FORMREC_SHOTS']
const ID = 'team-e2e-2026-11-10-cccccc'
let r: TestRelay
let owner: TestApp
let creator: TestApp
let member: TestApp
let browser: Browser
let page: Page

const shifts = (): Promise<{ unexpected: number; total: number }> => page.evaluate(() => (window as unknown as { __cls: { unexpected: number; total: number } }).__cls)
async function shot(name: string): Promise<void> {
  if (!SHOTS) return
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}

async function enroll(t: TestApp, role: 'creator' | 'viewer', email: string): Promise<void> {
  const { client } = await clientFor(runtimeFor(owner.app.features).env)
  const made = await client.json<{ code: string }>('POST', '/relay-api/enrollments', { role, email })
  expect((await connect(t, r, made.code)).status).toBe(200)
}

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'teamsync.js'))) throw new Error('run npm run build first')
  r = await startTestRelay()
  owner = await startTestApp()
  creator = await startTestApp()
  member = await startTestApp()
  expect((await connect(owner, r)).status).toBe(200)
  await enroll(creator, 'creator', 'cora@acme.test')
  await enroll(member, 'viewer', 'mel@acme.test')
  const space = (await owner.owner('/api/library/spaces', 'POST', { name: 'Design', visibility: 'closed', kind: 'local' })).body.id
  await owner.owner(`/api/library/spaces/${space}`, 'PATCH', { by: 'me', members: ['cora@acme.test', 'mel@acme.test'] })
  await owner.owner('/api/relay/sync', 'POST')
  await owner.owner('/api/relay/sync', 'POST')
  await makeRecording(creator, ID, 'Design tour')
  expect((await creator.owner('/api/teamsync/publish', 'POST', { recordingId: ID, spaceId: space, mode: 'add' })).status).toBe(200)
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  await context.addInitScript(() => {
    const w = window as unknown as { __cls: { unexpected: number; total: number } }
    w.__cls = { unexpected: 0, total: 0 }
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
        w.__cls.total += e.value
        if (!e.hadRecentInput) w.__cls.unexpected += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('pageerror', (e) => { throw e })
}, 180_000)

afterAll(async () => {
  await browser?.close()
  for (const t of [owner, creator, member]) if (t) await stopTestApp(t)
  await r?.relay.close()
})

describe('the Team view in a browser', () => {
  it('lists the recording once, with its picture, and does not move anything', async () => {
    await page.goto(`${member.base}/?token=${TOKEN}#/library`)
    await page.locator('[data-library-link="team"]').waitFor()
    await page.locator('[data-library-link="team"]').click()
    const card = page.locator(`[data-team-item="${ID}"]`)
    await card.waitFor()
    await expect.poll(() => page.locator(`[data-team-poster="${ID}"]`).getAttribute('src')).toMatch(/^data:image\/png/)
    expect(await card.locator('[data-team-title]').textContent()).toBe('Design tour')
    expect(await card.locator('[data-team-meta]').textContent()).toContain('cora@acme.test')
    expect(await page.locator('[data-team-space]').count()).toBe(1)
    await shot('team-view')
    expect((await shifts()).unexpected).toBe(0)
  })

  it('plays it through the relay\'s share page in the player view', async () => {
    await page.locator(`[data-team-play="${ID}"]`).click()
    const frame = page.locator('[data-team-frame]')
    await frame.waitFor()
    expect(await frame.getAttribute('src')).toMatch(new RegExp(`^${r.base}/e/`))
    expect(await page.locator('[data-team-open]').getAttribute('href')).toMatch(new RegExp(`^${r.base}/v/`))
    await shot('team-player')
    expect((await shifts()).unexpected).toBe(0)
  })

  it('saves a copy into the library and says so in place', async () => {
    await page.locator('[data-team-copy]').click()
    await expect.poll(() => page.locator('[data-view="team-player"] [data-team-note]').textContent()).toContain('Saved')
    expect((await member.app.features.library.list()).map((x) => x.title)).toContain('Design tour')
    await page.goto(`${member.base}/?token=${TOKEN}#/library/team`)
    await expect.poll(() => page.locator(`[data-team-copy="${ID}"] .rv-label`).textContent()).toBe('Saved')
    expect((await shifts()).unexpected).toBe(0)
  })

  it('shows the followed space in Settings', async () => {
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-settings-open]')?.click())
    await expect.poll(() => page.locator('[data-team-follow-list] [data-team-follow-row]').count()).toBe(1)
    const settings = await member.owner('/api/teamsync')
    expect(settings.body.followed.map((f: { name: string }) => f.name)).toContain('Design')
    expect((await shifts()).unexpected).toBe(0)
  })
})

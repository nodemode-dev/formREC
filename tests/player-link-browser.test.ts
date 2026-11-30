/**
 * A player link in Chromium: opened in a browser that has no run token, it shows that recording's player under a
 * Player link bar, takes the key out of the address, plays media through /api/player only, and makes no call that
 * succeeds anywhere else. Settings, Agents, Player links, Rotate stops the link. Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { playerLinkFor } from '../src/server/player-link.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const WEB = path.join(path.resolve(import.meta.dirname, '..'), 'dist', 'web')
const TOKEN = 'q'.repeat(40)
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'player-link.js'))) throw new Error('run npm run build first')
  app = createApp({ dataDir: await tempDir('formrec-plink-web-'), token: TOKEN, webDir: WEB, guestPort: 0 })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const lib = app.features.library
  await lib.save({
    formrec: 1, id: 'tour', title: 'Linked tour', summary: '', source: 'agent', createdAt: '2026-11-28T00:00:00.000Z', video: 'video.webm', durationMs: 1000,
    chapters: [{ stepId: 'a', title: 'First step', say: '', startMs: 0, endMs: 1000, code: [] }],
  } as Recording)
  await writeFile(lib.file('tour', 'video.webm'), Buffer.alloc(16))
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe('a player link in the browser', () => {
  it('opens only that recording, read only, with the key out of the address', async () => {
    const link = await playerLinkFor(app.features.dataDir, base, 'tour')
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    const errors: Error[] = []
    page.on('pageerror', (e) => errors.push(e))
    const ok: string[] = []
    page.on('response', (r) => {
      const u = new URL(r.url())
      if (u.pathname.startsWith('/api/') && r.status() < 400) ok.push(u.pathname)
    })
    await page.goto(link)
    await page.waitForSelector('[data-view="link"] [data-link-bar="tour"]')
    expect(await page.locator('[data-view="link"] h1').textContent()).toBe('Linked tour')
    expect(await page.locator('[data-chapter="a"]').count()).toBe(1)
    expect(page.url()).toBe(`${base}/#/f/tour`)
    const src = await page.locator('[data-player-stage] video').first().getAttribute('src')
    expect(src).toMatch(/^\/api\/player\/tour\/video\.webm\?key=[A-Za-z0-9_-]{43}$/)
    expect(await page.locator('[data-player-delete], [data-player-formcut], [data-player-more]').count()).toBe(0)
    expect(ok.every((p) => p.startsWith('/api/player/tour')), ok.join(', ')).toBe(true)
    expect(errors).toEqual([])
    await context.close()
  })

  it('Settings, Agents, Player links, Rotate stops the link', async () => {
    const link = await playerLinkFor(app.features.dataDir, base, 'tour')
    const key = new URL(link).searchParams.get('player')!
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset['settingsOpen'] = 'agents'; document.body.append(b); b.click(); b.remove() })
    const row = page.locator('[data-agents-player-links]')
    await row.waitFor()
    const box = await row.boundingBox()
    await page.locator('[data-agents-rotate-player-links]').click()
    await expect.poll(() => page.locator('[data-agents-result]').textContent(), { timeout: 30_000 }).toMatch(/Player links replaced/)
    expect((await fetch(`${base}/api/player/tour?key=${key}`)).status).toBe(401)
    const after = await row.boundingBox()
    expect([after?.width, after?.height]).toEqual([box?.width, box?.height])

    const stale = await context.newPage()
    await stale.goto(link.replace('127.0.0.1', 'localhost'))
    await stale.waitForSelector('#view .error')
    expect(await stale.locator('#view .error').textContent()).toMatch(/not valid/)
    await context.close()
  })
})

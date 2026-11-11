/**
 * The sizes the shell reserves before its content arrives (web/app.css: the title bar's tools, the sidebar's brand and
 * foot, the status line) hold what they reserve for: in the dark and the light theme, at the owner's window (1190 by 628)
 * and at 1440 by 900, no text in the title bar, the sidebar or the status line is cut off, the reserved boxes are not
 * smaller than what they hold. (The sidebar scrolls at 628 high: its foot is reached by scrolling, as before.) Needs
 * `npm run build`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 's'.repeat(40)
const SHOTS = process.env['SHARE_SHOTS'] ?? path.join(os.tmpdir(), 'formrec-shell-shots')
let app: App
let browser: Browser
let base: string

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'app.css'))) throw new Error('run npm run build first')
  await mkdir(SHOTS, { recursive: true })
  app = createApp({ dataDir: await tempDir('formrec-shell-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 60_000)

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

describe.each(['dark', 'light'] as const)('the shell in the %s theme', (scheme) => {
  it.each([{ width: 1190, height: 628 }, { width: 1440, height: 900 }])('cuts nothing off at $width by $height', async (size) => {
    const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 1, colorScheme: scheme })
    const page = await ctx.newPage()
    await page.goto(`${base}/?token=${TOKEN}#/`)
    await page.locator('.side-foot .side-item').first().waitFor()
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SHOTS, `shell-${scheme}-${size.width}.png`) })
    const found = await page.evaluate(() => {
      const out: string[] = []
      const where = (el: Element): string => `${el.tagName.toLowerCase()}.${(el as HTMLElement).className}`
      for (const el of document.querySelectorAll('.titlebar *, .sidebar *, .statusbar *')) {
        const e = el as HTMLElement
        if (!e.textContent?.trim() || e.closest('svg') || getComputedStyle(e).display === 'none') continue
        const overflow = getComputedStyle(e).overflow
        if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0 && overflow !== 'visible') out.push(`${where(e)} cut across: ${e.scrollWidth} > ${e.clientWidth}`)
        if (e.scrollHeight > e.clientHeight + 1 && e.clientHeight > 0 && overflow !== 'visible') out.push(`${where(e)} cut down: ${e.scrollHeight} > ${e.clientHeight}`)
      }
      const inside = (outer: string, inner: string): void => {
        const o = document.querySelector(outer)?.getBoundingClientRect()
        const kids = [...document.querySelectorAll(inner)].map((k) => k.getBoundingClientRect())
        if (!o || kids.length === 0) { out.push(`${outer} or ${inner} is missing`); return }
        for (const k of kids) if (k.left < o.left - 0.5 || k.right > o.right + 0.5 || k.top < o.top - 0.5 || k.bottom > o.bottom + 0.5) out.push(`${inner} sticks out of ${outer}: ${JSON.stringify([k.left, k.top, k.right, k.bottom])} in ${JSON.stringify([o.left, o.top, o.right, o.bottom])}`)
      }
      inside('.titlebar-tools', '.titlebar-tools > *')
      inside('.side-brand-text', '.side-brand-text > *')
      inside('.side-foot', '.side-foot > *')
      inside('.statusbar', '.statusbar > *')
      inside('.titlebar', '.titlebar-tools')
      return out
    })
    expect(found).toEqual([])
    await ctx.close()
  }, 60_000)
})

/**
 * A key or a card number split over adjacent text nodes on a page (the spans of a syntax highlighter, a framework that
 * renders a value in pieces): the page script joins the text nodes of one line of content and covers a match that runs
 * over more than one of them. Each page is shown to Chromium with the script and a screenshot is read with Tesseract;
 * a control page without the script shows the same piece, so a pass means the covers worked. Also: pieces on separate
 * lines are not joined. Skips without Tesseract. Every value is made up.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { findSecrets } from '../src/features/redact/finder.js'
import { findTesseract, ocrWords } from '../src/features/redact/ocr.js'
import { redactScript } from '../src/runner/redact.js'

const tesseract = await findTesseract()
const run = tesseract ? describe : describe.skip

// Neither piece is a key by itself: the first is shorter than a key's prefix needs, the second shorter than 24.
const HEAD = 'sk-test-Spl'
const TAIL = 'itZk3Tn8Qw5Lr2Vb7Xc9H'
const SHOWN = 'Tn8Qw5Lr2Vb'

let browser: Browser
let server: http.Server
let url = ''
let dir = ''

const big = 'font:700 38px ui-monospace,monospace;margin:6px;background:#fff;color:#000'
const body = (inner: string): string => `<!doctype html><meta charset=utf-8><body style="margin:6px;background:#fff">${inner}`

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-redact-split-'))
  server = http.createServer((req, res) => {
    const u = req.url ?? '/'
    res.writeHead(200, { 'Content-Type': 'text/html' })
    if (u.startsWith('/spans')) res.end(body(`<p style="${big}"><span>${HEAD}</span><span>${TAIL}</span></p>`))
    else if (u.startsWith('/nested')) res.end(body(`<p style="${big}"><span>${HEAD}</span><b><i>${TAIL}</i></b></p>`))
    else if (u.startsWith('/late')) {
      res.end(body(`<p id=p style="${big}"><span>${HEAD}</span></p><script>
        setTimeout(function(){var s=document.createElement('span');s.textContent='${TAIL}';document.getElementById('p').appendChild(s)},300)
      </script>`))
    } else if (u.startsWith('/edited')) {
      res.end(body(`<p id=p style="${big}"><span id=a>${HEAD}</span><span id=b>xx</span></p><script>
        setTimeout(function(){document.getElementById('b').firstChild.data='${TAIL}'},300)
      </script>`))
    } else if (u.startsWith('/lines')) res.end(body(`<div style="${big}">sk-test-</div><div style="${big}">${TAIL}</div>`))
    else if (u.startsWith('/card')) res.end(body(`<p style="${big}"><span>4242 4242 </span><span>4242 4242</span></p>`))
    else res.end(body(''))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
  if (dir) await rm(dir, { recursive: true, force: true })
})

async function open(pathname: string, withScript: boolean): Promise<{ page: Page; close(): Promise<void> }> {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 300 } })
  if (withScript) await ctx.addInitScript(redactScript({ auto: true, targets: [] }))
  const page = await ctx.newPage()
  await page.goto(`${url}${pathname}`, { waitUntil: 'load' })
  return { page, close: () => ctx.close() }
}

let shot = 0
async function read(page: Page): Promise<string> {
  const file = path.join(dir, `s${shot++}.png`)
  await page.screenshot({ path: file })
  return (await ocrWords(tesseract!, file)).map((w) => w.text).join(' ').replace(/\s+/g, '')
}
const covers = (page: Page): Promise<number> => page.evaluate('window.__formrecRedact.covers()') as Promise<number>

run('a secret split over text nodes', () => {
  it('the pieces are not secrets alone and are one key together', () => {
    expect(findSecrets(HEAD, { phones: false })).toEqual([])
    expect(findSecrets(TAIL, { phones: false })).toEqual([])
    expect(findSecrets(HEAD + TAIL, { phones: false }).map((m) => m.kind)).toEqual(['key'])
  })

  for (const name of ['spans', 'nested', 'late', 'edited']) {
    it(`covers a key split over ${name}, and the control shows it`, async () => {
      const off = await open(`/${name}`, false)
      await off.page.waitForTimeout(600)
      const control = await read(off.page)
      await off.close()
      expect(control, 'control').toContain(SHOWN)
      const on = await open(`/${name}`, true)
      await on.page.waitForTimeout(800)
      const text = await read(on.page)
      expect(await covers(on.page)).toBeGreaterThanOrEqual(1)
      await on.close()
      expect(text).not.toContain(SHOWN)
    }, 60_000)
  }

  it('covers a card number split over two spans, one cover for each piece', async () => {
    const on = await open('/card', true)
    await on.page.waitForTimeout(400)
    expect(await covers(on.page)).toBe(2)
    await on.close()
  }, 60_000)

  it('does not join pieces on separate lines', async () => {
    const on = await open('/lines', true)
    await on.page.waitForTimeout(400)
    expect(await covers(on.page)).toBe(0)
    await on.close()
  }, 60_000)

  it('takes the cover off a piece when the text no longer makes a key', async () => {
    const on = await open('/edited', true)
    await on.page.waitForTimeout(700)
    const before = await covers(on.page)
    expect(before).toBeGreaterThanOrEqual(1)
    await on.page.evaluate(`document.getElementById('b').firstChild.data = 'ok'`)
    await on.page.waitForTimeout(300)
    expect(await covers(on.page)).toBe(0)
    await on.close()
  }, 60_000)
})

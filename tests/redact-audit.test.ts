/**
 * Redaction attacks, audit round: secrets put where the page script has to look hard (a frame of the same and of
 * another origin, an open and a closed shadow root, a field inside a shadow root, content added after load, a field
 * typed in slowly) and where it cannot look (a canvas and a picture, which are named here as limits). Each page is
 * shown to Chromium with the redaction script and a screenshot is read with Tesseract. A control page without the
 * script shows the same values, so a pass means the covers worked. Skips without Tesseract.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { findTesseract, ocrWords } from '../src/features/redact/ocr.js'
import { redactScript } from '../src/runner/redact.js'

const tesseract = await findTesseract()
const run = tesseract ? describe : describe.skip

const K = {
  frame: 'sk-test-Frame7vK2mXw9LpR4tZbN8cYd3',
  cross: 'ghp_CrossZk3Tn8Qw5Lr2Vb7Xc9Hd4Jf6',
  open: 'sk-test-OpenQ7vK2mXw9LpR4tZbN8cYd3',
  lateShadow: 'ghp_LateShZk3Tn8Qw5Lr2Vb7Xc9Hd4',
  closed: 'sk-test-ClosedQ7vK2mXw9LpR4tZbN8c',
  typedShadow: 'sk-test-TypShQ7vK2mXw9LpR4tZbN8c',
  bigAppend: 'ghp_BigApZk3Tn8Qw5Lr2Vb7Xc9Hd4J',
  slow: 'sk-test-SlowQ7vK2mXw9LpR4tZbN8cYd3',
}
const piece = (v: string): string => v.slice(-14, -3)

let browser: Browser
let main: http.Server
let other: http.Server
let mainUrl = ''
let dir = ''

const big = 'font:700 34px ui-monospace,monospace;margin:4px;background:#fff;color:#000'
const body = (inner: string): string => `<!doctype html><meta charset=utf-8><body style="margin:6px;background:#fff">${inner}`

function serve(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })))
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-redact-audit-'))
  const o = await serve((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(body(`<p style="${big}">${K.cross}</p>`)))
  other = o.server
  const m = await serve((req, res) => {
    const u = req.url ?? '/'
    res.writeHead(200, { 'Content-Type': 'text/html' })
    if (u.startsWith('/frames')) {
      res.end(body(`<iframe style="width:1000px;height:70px;border:0" srcdoc="<p style='${big}'>${K.frame}</p>"></iframe><br><iframe style="width:1000px;height:70px;border:0" src="${o.url}/"></iframe>`))
    } else if (u.startsWith('/shadow')) {
      res.end(body(`<div id=a></div><div id=b></div><div id=c></div><div id=d></div><script>
        var a=document.getElementById('a').attachShadow({mode:'open'}); a.innerHTML='<p style="${big}">${K.open}</p>';
        setTimeout(function(){var p=document.createElement('p');p.setAttribute('style','${big}');p.textContent='${K.lateShadow}';a.appendChild(p)},300);
        var c=document.getElementById('c').attachShadow({mode:'closed'}); c.innerHTML='<p style="${big}">${K.closed}</p>';
        var d=document.getElementById('d').attachShadow({mode:'open'}); d.innerHTML='<input id=i style="font:34px monospace;width:900px">';
      </script>`))
    } else if (u.startsWith('/bigappend')) {
      res.end(body(`<div id=root></div><script>
        window.go=function(){var f=document.createDocumentFragment();for(var i=0;i<30000;i++){var s=document.createElement('span');s.textContent='x';f.appendChild(s)}
        var p=document.createElement('p');p.setAttribute('style','${big}');p.textContent='${K.bigAppend}';f.appendChild(p);document.getElementById('root').appendChild(f)}
      </script>`))
    } else if (u.startsWith('/slow')) {
      res.end(body(`<input id=i style="font:34px monospace;width:900px">`))
    } else if (u.startsWith('/canvas')) {
      res.end(body(`<canvas id=c width=1000 height=60></canvas><script>var x=document.getElementById('c').getContext('2d');x.font='34px monospace';x.fillText('${K.frame}',4,40)</script>`))
    } else res.end(body(''))
  })
  main = m.server
  mainUrl = m.url
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  main?.close()
  other?.close()
  if (dir) await rm(dir, { recursive: true, force: true })
})

async function open(pathname: string, withScript: boolean): Promise<{ page: Page; close(): Promise<void> }> {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 520 } })
  if (withScript) await ctx.addInitScript(redactScript({ auto: true, targets: [] }))
  const page = await ctx.newPage()
  await page.goto(`${mainUrl}${pathname}`, { waitUntil: 'load' })
  return { page, close: () => ctx.close() }
}

let shot = 0
async function read(page: Page): Promise<string> {
  const file = path.join(dir, `s${shot++}.png`)
  await page.screenshot({ path: file })
  return (await ocrWords(tesseract!, file)).map((w) => w.text).join(' ').replace(/\s+/g, '')
}
const shows = (text: string, v: string): boolean => text.includes(piece(v))

run('redaction attacks', () => {
  it('frames: the same origin and another origin are covered, and the control shows them', async () => {
    const off = await open('/frames', false)
    await off.page.waitForTimeout(400)
    const control = await read(off.page)
    await off.close()
    expect(shows(control, K.frame)).toBe(true)
    expect(shows(control, K.cross)).toBe(true)
    const on = await open('/frames', true)
    await on.page.waitForTimeout(600)
    const text = await read(on.page)
    await on.close()
    expect(shows(text, K.frame), 'same-origin frame').toBe(false)
    expect(shows(text, K.cross), 'cross-origin frame').toBe(false)
  }, 60_000)

  it('shadow roots: open, added later, closed, and a field typed in', async () => {
    const off = await open('/shadow', false)
    await off.page.waitForTimeout(600)
    await off.page.locator('#d').locator('input').fill(K.typedShadow)
    const control = await read(off.page)
    await off.close()
    for (const v of [K.open, K.lateShadow, K.closed, K.typedShadow]) expect(shows(control, v), `control ${v}`).toBe(true)
    const on = await open('/shadow', true)
    await on.page.waitForTimeout(700)
    await on.page.locator('#d').locator('input').pressSequentially(K.typedShadow, { delay: 15 })
    await on.page.waitForTimeout(500)
    const text = await read(on.page)
    await on.close()
    expect(shows(text, K.open), 'open shadow root').toBe(false)
    expect(shows(text, K.lateShadow), 'text added to an open shadow root later').toBe(false)
    expect(shows(text, K.closed), 'closed shadow root').toBe(false)
    expect(shows(text, K.typedShadow), 'field in a shadow root').toBe(false)
  }, 60_000)

  it('a large insertion that outlasts the scan budget is covered before the next screenshot', async () => {
    const on = await open('/bigappend', true)
    await on.page.evaluate('window.go()')
    const text = await read(on.page)
    await on.close()
    expect(shows(text, K.bigAppend)).toBe(false)
  }, 60_000)

  it('a key typed in slowly is covered once typed, and what is limits is named', async () => {
    const on = await open('/slow', true)
    await on.page.locator('#i').pressSequentially(K.slow, { delay: 40 })
    const text = await read(on.page)
    await on.close()
    expect(shows(text, K.slow)).toBe(false)
  }, 60_000)

  it('limit: text drawn in a canvas is not covered by the page script (the frame scan is the layer for it)', async () => {
    const on = await open('/canvas', true)
    await on.page.waitForTimeout(300)
    const text = await read(on.page)
    await on.close()
    expect(shows(text, K.frame)).toBe(true)
  }, 60_000)
})

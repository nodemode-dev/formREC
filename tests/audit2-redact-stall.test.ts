/**
 * Audit: the split-key scan is bounded. A page with 50,000 inline nodes in one block, or one that keeps adding nodes
 * to it, must not stall the page (a task on the main thread longer than a bound) and must not cover more than the
 * covers cap.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { redactScript } from '../src/runner/redact.js'

let browser: Browser
let server: http.Server
let url = ''

const PAGES: Record<string, string> = {
  inline: `<p id=p></p><script>var p=document.getElementById('p');var f=document.createDocumentFragment();for(var i=0;i<50000;i++){var s=document.createElement('span');s.textContent='ab'+(i%10)+'cd ';f.appendChild(s)}p.appendChild(f)</script>`,
  nested: `<div id=p></div><script>var p=document.getElementById('p');var f=document.createDocumentFragment();for(var i=0;i<50000;i++){var s=document.createElement('div');s.textContent='ab'+(i%10)+'cd ';f.appendChild(s)}p.appendChild(f)</script>`,
  keys: `<p id=p></p><script>var p=document.getElementById('p');var f=document.createDocumentFragment();for(var i=0;i<50000;i++){var s=document.createElement('span');s.textContent=(i%2?'itZk3Tn8Qw5Lr2Vb7Xc9H':'sk-test-Spl');f.appendChild(s)}p.appendChild(f)</script>`,
  grow: `<p id=p></p><script>var p=document.getElementById('p');var n=0;function add(){for(var i=0;i<2000;i++){var s=document.createElement('span');s.textContent='sk-test-Spl';p.appendChild(s)}n++;if(n<25)setTimeout(add,5)}add()</script>`,
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const name = (req.url ?? '/').slice(1)
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><meta charset=utf-8><body>${PAGES[name] ?? ''}`)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
})

async function measure(name: string): Promise<{ longest: number; covers: number; total: number }> {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 600 } })
  await ctx.addInitScript(redactScript({ auto: true, targets: [] }))
  await ctx.addInitScript(`window.__long = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long = Math.max(window.__long, e.duration) }).observe({ type: 'longtask', buffered: true })`)
  const page = await ctx.newPage()
  const t0 = Date.now()
  await page.goto(`${url}/${name}`, { waitUntil: 'load' })
  await page.waitForTimeout(1500)
  const total = Date.now() - t0
  const out = await page.evaluate(`({ longest: window.__long, covers: window.__formrecRedact.covers() })`) as { longest: number; covers: number }
  await ctx.close()
  return { ...out, total }
}

describe('the split scan on a huge block', () => {
  for (const name of Object.keys(PAGES)) {
    it(`${name}: no long task over 1.5 s and at most 300 covers`, async () => {
      const m = await measure(name)
      console.log(name, JSON.stringify(m))
      expect(m.covers).toBeLessThanOrEqual(300)
      expect(m.longest).toBeLessThan(1500)
    }, 120_000)
  }
})

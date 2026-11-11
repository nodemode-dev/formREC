/**
 * Interactive demos end to end, against real things: a walkthrough recorded by recordWalkthrough over a local page
 * (real Chromium, real FFmpeg) and built into a demo whose hotspots sit on the elements the steps clicked; the owner's
 * API and MCP tools; the share route on the LAN listener behind a password and an expiry, with a hidden step's words
 * and picture never leaving; the same pages through a real relay after a publish; keyboard navigation and layout shift
 * (4x CPU throttling) in Chromium on the share page and in the app; and the exported zip opened offline from file://.
 * Needs `npm run build` (serves dist/web) and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { imageSize } from '../src/features/interactive/build.js'
import { demoTool, exportTool, type InteractiveToolDeps } from '../src/features/interactive/mcp.js'
import { registerInteractiveTools } from '../src/features/interactive/mcp.js'
import { planFiles } from '../src/features/relay/publish.js'
import { queueFor } from '../src/features/share/renditions.js'
import { connect, request, startTestApp, startTestRelay, stopTestApp, TOKEN, type Reply, type TestApp, type TestRelay } from './relay-kit.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve('dist/web')
const SHOTS = process.env['FORMREC_SHOTS'] ?? path.resolve('dist', 'shots', 'interactive')
const VIEWPORT = { width: 900, height: 600 }
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Orders</title><style>
body{font:16px system-ui;margin:24px;background:#fff;color:#111}
#name{margin-left:40px;width:260px;padding:6px}
#gap{height:80px}
#save{margin-left:320px;padding:12px 28px}
#more{display:block;margin:60px 0 0 120px}
</style></head><body><h1>Orders</h1>
<label for="name">Name</label><input id="name"><div id="gap"></div>
<button id="save" type="button">Save order</button>
<a id="more" href="#more">More options</a></body></html>`

let site: http.Server
let siteUrl: string
let browser: Browser
let t: TestApp
let r: TestRelay
let lan: string
let id = ''
let shareId = ''
const ctx = (): InteractiveToolDeps => ({ deps: { library: t.app.features.library, dataDir: t.dataDir, playerBase: async () => undefined }, webDir: WEB })

function get(url: string, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method: 'GET', headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const text = raw.toString('utf8')
        let body: unknown = text
        try { body = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, text, body })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body))
    const req = https.request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: u.origin, ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const text = raw.toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, text, body: parsed })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const bootOf = (page: string): any => JSON.parse(/<script type="application\/json" data-iv-boot>([\s\S]*?)<\/script>/.exec(page)![1]!.replace(/\\u003c/g, '<'))

beforeAll(async () => {
  if (!existsSync(path.join(WEB, 'interactive-view.js'))) throw new Error('run npm run build first')
  if (!ffmpegAvailable()) throw new Error('FFmpeg is needed for the interactive tests')
  await mkdir(SHOTS, { recursive: true })
  site = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE))
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`
  browser = await chromium.launch()
  t = await startTestApp()
  queueFor(t.app.features.library).stop()
  r = await startTestRelay({ publicUrl: 'https://relay.example.test' })
  const on = await t.owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  lan = `https://127.0.0.1:${on.body.listener.port}`

  const walk = parseWalkthrough({
    formrec: 1,
    title: 'Place an order',
    goal: 'Show how to place an order',
    baseUrl: siteUrl,
    viewport: VIEWPORT,
    pace: { minHoldMs: 200, cursorMs: 80, settleMs: 150, typingDelayMs: 5 },
    steps: [
      { id: 'open', title: 'Open the form', say: 'This is the order form.', action: { kind: 'goto', url: '/' } },
      { id: 'name', title: 'Type the name', say: 'Type who the order is for.', action: { kind: 'fill', target: { label: 'Name' }, value: 'Ada' } },
      { id: 'save', title: 'Save it', say: 'Press Save order.', action: { kind: 'click', target: { role: 'button', name: 'Save order' } } },
      { id: 'more', title: 'Hidden extras', say: 'Quietly hidden words.', action: { kind: 'click', target: { role: 'link', name: 'More options' } } },
    ],
  })
  if (!walk.ok) throw new Error(walk.errors.join('\n'))
  const rec = await recordWalkthrough(walk.walkthrough, { library: t.app.features.library, browser })
  expect(rec.chapters.filter((c) => c.error)).toEqual([])
  id = rec.id
  // The recording's call to action, through engage's own route, so the end card has one.
  const cta = await t.owner(`/api/engage/rec/${id}/ctas`, 'POST', { label: 'Book a call', url: 'https://example.com/book', show: 'end' })
  expect(cta.status).toBe(201)
}, 240_000)

afterAll(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => site?.close(() => resolve()))
  if (t) await stopTestApp(t)
  await r?.relay.close()
})

describe('building a demo from a real walkthrough', () => {
  it('takes one picture per step and puts each hotspot over the element the step used', async () => {
    const rec = (await t.app.features.library.get(id))!
    // The runner kept what the builder needs.
    for (const c of rec.chapters.filter((c) => c.stepId !== 'open')) expect(c, c.stepId).toMatchObject({ actionMs: expect.any(Number), box: expect.any(Object) })
    expect((await t.owner(`/api/interactive/${id}`)).body).toMatchObject({ demo: null, canBuild: true })

    const built = await t.owner(`/api/interactive/${id}/build`, 'POST')
    expect(built.status, built.text).toBe(200)
    const demo = built.body.demo
    expect(demo.steps.map((s: { id: string }) => s.id)).toEqual(['open', 'name', 'save', 'more'])
    expect(demo.picture).toMatchObject({ format: 'webp' })
    expect(demo.end).toMatchObject({ cta: { label: 'Book a call', url: 'https://example.com/book' } })

    const dir = t.app.features.library.folder(id)
    const files = await readdir(dir)
    const hashes = new Set<string>()
    for (const s of demo.steps) {
      expect(files).toContain(s.image)
      const bytes = await readFile(path.join(dir, s.image))
      expect(imageSize(bytes), s.image).toEqual({ width: demo.picture.width, height: demo.picture.height })
      hashes.add(sha(bytes))
    }
    expect(hashes.size).toBeGreaterThan(1)
    // The first step's picture shows the page that was opened (the heading is dark ink on white), not a blank frame.
    const gray = execFileSync(process.env['FORMREC_FFMPEG'] ?? 'ffmpeg', ['-v', 'error', '-i', path.join(dir, demo.steps[0].image), '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 })
    const dark = [...gray].filter((v) => v < 128).length / gray.length
    expect(dark).toBeGreaterThan(0.003)

    // The same page in a browser of the recording's viewport tells where the elements are.
    const probe = await browser.newPage({ viewport: rec.viewport! })
    await probe.goto(siteUrl)
    const k = demo.picture.width / rec.viewport!.width
    expect(Math.abs(demo.picture.height / rec.viewport!.height - k)).toBeLessThan(0.01)
    for (const [step, selector] of [['name', '#name'], ['save', '#save'], ['more', '#more']] as const) {
      const box = (await probe.locator(selector).boundingBox())!
      const hot = demo.steps.find((s: { id: string }) => s.id === step).hotspot
      expect(hot, step).toBeTruthy()
      expect(hot.x, `${step} x`).toBeGreaterThanOrEqual(box.x * k - 1.5)
      expect(hot.y, `${step} y`).toBeGreaterThanOrEqual(box.y * k - 1.5)
      expect(hot.x + hot.width, `${step} right`).toBeLessThanOrEqual((box.x + box.width) * k + 1.5)
      expect(hot.y + hot.height, `${step} bottom`).toBeLessThanOrEqual((box.y + box.height) * k + 1.5)
      expect(hot.width, `${step} width`).toBeGreaterThan(box.width * k * 0.9)
      expect(hot.height, `${step} height`).toBeGreaterThan(box.height * k * 0.9)
    }
    await probe.close()
  }, 180_000)

  it('keeps edits across a rebuild and refuses what is not a step', async () => {
    const edit = await t.owner(`/api/interactive/${id}`, 'PUT', { steps: [{ id: 'name', text: 'Type your own name.' }, { id: 'more', hidden: true }, { id: 'save', hotspot: { x: 10, y: 10, width: 40, height: 30 } }] })
    expect(edit.status, edit.text).toBe(200)
    expect((await t.owner(`/api/interactive/${id}`, 'PUT', { steps: [{ id: 'nope', hidden: true }] })).status).toBe(404)
    expect((await t.owner(`/api/interactive/${id}`, 'PUT', { steps: [{ id: 'name', surprise: 1 }] })).status).toBe(400)
    expect((await t.owner('/api/interactive/does-not-exist')).status).toBe(404)
    const again = await t.owner(`/api/interactive/${id}/build`, 'POST')
    expect(again.status).toBe(200)
    const byId = Object.fromEntries(again.body.demo.steps.map((s: { id: string }) => [s.id, s]))
    expect(byId['name']).toMatchObject({ text: 'Type your own name.', textEdited: true })
    expect(byId['more']).toMatchObject({ hidden: true })
    expect(byId['save'].hotspot).toEqual({ x: 10, y: 10, width: 40, height: 30 })
    expect(byId['open']).toMatchObject({ hidden: false, textEdited: false })
    // Put the save hotspot back on the button for the pages below.
    const rec = (await t.app.features.library.get(id))!
    const k = again.body.demo.picture.width / rec.viewport!.width
    const box = rec.chapters.find((c) => c.stepId === 'save')!.box!
    expect((await t.owner(`/api/interactive/${id}`, 'PUT', { steps: [{ id: 'save', hotspot: { x: box.x * k, y: box.y * k, width: box.width * k, height: box.height * k } }] })).status).toBe(200)
  }, 180_000)

  it('is the same through the MCP tools, and the zip comes out of the export tool', async () => {
    const read = (await demoTool(ctx(), { id })) as any
    expect(read).toMatchObject({ built: true, picture: { format: 'webp' } })
    expect(read.steps.map((s: { id: string; hidden: boolean }) => [s.id, s.hidden])).toEqual([['open', false], ['name', false], ['save', false], ['more', true]])
    expect(read.links).toEqual([])
    await expect(demoTool(ctx(), { id: 'missing-one' })).rejects.toThrow(/no recording/)
    const exported = (await exportTool(ctx(), { id })) as any
    expect(exported.files).toEqual(['demo.html', 'img/1.webp', 'img/2.webp', 'img/3.webp'])
    expect(exported.bytes).toBeGreaterThan(1000)
    const names: string[] = []
    registerInteractiveTools({ registerTool: (name: string) => { names.push(name) } } as never, ctx().deps)
    expect(names).toEqual(['formrec_interactive_demo', 'formrec_interactive_export'])
  }, 120_000)
})

describe('the share route', () => {
  it('is behind the password, serves only the pictures of shown steps by their fixed names, and ends at the expiry', async () => {
    const made = await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'password', password: 'open sesame' })
    expect(made.status).toBe(200)
    shareId = made.body.share.shareId
    const links = (await t.owner(`/api/interactive/${id}`)).body
    expect(links.links[0]).toBe(`${lan}/i/${shareId}`.replace(/^https:\/\/127\.0\.0\.1/, links.links[0].slice(0, links.links[0].indexOf(':', 8))))
    expect(links.embed[0]).toMatch(/\/i\/[A-Za-z0-9_-]{22}\?embed=1$/)

    const gate = await get(`${lan}/i/${shareId}`)
    expect(gate.status).toBe(200)
    expect(gate.text).toContain('data-sv-gate="password"')
    for (const secret of ['Type the name', 'Save it', 'data-iv-boot']) expect(gate.text).not.toContain(secret)
    expect((await get(`${lan}/s-api/${shareId}/interactive/1.webp`)).status).toBe(403)
    expect((await post(`${lan}/s-api/${shareId}/unlock`, { password: 'wrong' })).status).toBe(401)
    const ok = await post(`${lan}/s-api/${shareId}/unlock`, { password: 'open sesame' })
    expect(ok.status).toBe(200)
    const cookie = String(ok.headers['set-cookie']?.[0]).split(';')[0]!

    const page = await get(`${lan}/i/${shareId}`, { Cookie: cookie })
    expect(page.status).toBe(200)
    expect(page.headers['content-security-policy']).toContain("script-src 'self'")
    expect(page.headers['x-robots-tag']).toContain('noindex')
    const boot = bootOf(page.text)
    expect(boot.demo.steps.map((s: { id: string }) => s.id)).toEqual(['open', 'name', 'save'])
    expect(boot.demo.steps[1].text).toBe('Type your own name.')
    expect(boot.demo.end.cta).toEqual({ label: 'Book a call', url: 'https://example.com/book' })
    expect(boot.images).toBe(`/s-api/${shareId}/interactive/`)
    expect(page.text).not.toContain('Hidden extras')
    expect(page.text).not.toContain('Quietly hidden')
    expect(page.text).toContain(`viewBox="0 0 ${boot.demo.picture.width} ${boot.demo.picture.height}"`)

    const pic = await get(`${lan}/s-api/${shareId}/interactive/2.webp`, { Cookie: cookie })
    expect(pic.status).toBe(200)
    expect(pic.headers['content-type']).toBe('image/webp')
    expect(imageSize(pic.raw)).toEqual({ width: boot.demo.picture.width, height: boot.demo.picture.height })
    // The hidden step's picture (4), a name not in the demo, other names in the folder, traversal and a wrong type: nothing.
    for (const name of ['4.webp', '2.png', '9.webp', 'interactive-2.webp', '..%2Frecording.json', '02.webp', 'video.webm']) {
      expect((await get(`${lan}/s-api/${shareId}/interactive/${name}`, { Cookie: cookie })).status, name).toBe(404)
    }
    expect((await get(`${lan}/s/interactive-view.js`)).status).toBe(200)
    expect((await get(`${lan}/s/interactive.css`)).headers['content-type']).toContain('text/css')

    const embed = await get(`${lan}/i/${shareId}?embed=1`, { Cookie: cookie })
    expect(embed.text).toContain('data-mode="embed"')
    expect(embed.headers['content-security-policy']).toContain('frame-ancestors *')
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'self'")
    expect((await get(`${lan}/i/AAAAAAAAAAAAAAAAAAAAAA`)).status).toBe(404)
    expect((await get(`${lan}/i/${shareId}/x`)).status).toBe(404)

    const closed = await t.owner(`/api/share/recordings/${id}`, 'PUT', { expiresAt: '2020-01-01T00:00:00.000Z' })
    expect(closed.status).toBe(200)
    const gone = await get(`${lan}/i/${shareId}`, { Cookie: cookie })
    expect(gone.status).toBe(410)
    expect(gone.text).toContain('data-sv-gate="expired"')
    expect((await get(`${lan}/s-api/${shareId}/interactive/2.webp`, { Cookie: cookie })).status).toBe(403)
    // Back to an open link for the pages below.
    const open = await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link', expiresInDays: 0 })
    expect(open.status).toBe(200)
    expect((await get(`${lan}/i/${shareId}`)).status).toBe(200)
  }, 60_000)

  it('leaves a person-only share closed to everyone else', async () => {
    const made = await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'people', people: ['ana@example.com'] })
    expect(made.status).toBe(200)
    const gate = await get(`${lan}/i/${shareId}`)
    expect(gate.text).toContain('data-sv-gate="people"')
    expect((await get(`${lan}/s-api/${shareId}/interactive/1.webp`)).status).toBe(403)
    expect((await t.owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })).status).toBe(200)
  })
})

describe('the relay', () => {
  it('is sent the demo with the shown steps only, and serves the same page and pictures as the LAN listener', async () => {
    const lib = t.app.features.library
    const plan = (await planFiles({ library: lib, dataDir: t.dataDir }, (await lib.get(id))!)).map((f) => f.name)
    expect(plan).toEqual(expect.arrayContaining(['interactive.json', 'interactive-1.webp', 'interactive-2.webp', 'interactive-3.webp']))
    expect(plan).not.toContain('interactive-4.webp')
    expect((await connect(t, r)).status).toBe(200)
    expect((await t.owner(`/api/relay/recordings/${id}`, 'PUT')).status).toBe(200)
    await t.owner('/api/relay/sync', 'POST')
    const there = (await readdir(path.join(r.dataDir, 'recordings', id))).sort()
    expect(there).toEqual(expect.arrayContaining(['interactive.json', 'interactive-1.webp', 'interactive-2.webp', 'interactive-3.webp']))
    expect(there).not.toContain('interactive-4.webp')
    const pushed = JSON.stringify(JSON.parse(await readFile(path.join(r.dataDir, 'recordings', id, 'interactive.json'), 'utf8')))
    expect(pushed).not.toContain('Hidden extras')

    const neutral = (s: string): string => s.split(lan).join('ORIGIN').split('https://relay.example.test').join('ORIGIN')
    const here = await get(`${lan}/i/${shareId}`)
    const there1 = await get(`${r.base}/i/${shareId}`)
    expect(there1.status).toBe(200)
    expect(neutral(there1.text)).toBe(neutral(here.text))
    for (const n of ['1.webp', '2.webp', '3.webp']) {
      const a = await get(`${lan}/s-api/${shareId}/interactive/${n}`)
      const b = await get(`${r.base}/s-api/${shareId}/interactive/${n}`)
      expect(b.status, n).toBe(200)
      expect(b.raw.equals(a.raw), n).toBe(true)
    }
    expect((await get(`${r.base}/s-api/${shareId}/interactive/4.webp`)).status).toBe(404)
    expect((await get(`${r.base}/s/interactive-view.js`)).status).toBe(200)
  }, 120_000)
})

const CLS = 'window.__cls = 0; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) window.__cls += e.value } }).observe({ type: "layout-shift", buffered: true })'
const shift = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __cls: number }).__cls)

async function throttled(context: BrowserContext): Promise<Page> {
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  await page.addInitScript(CLS)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  return page
}

async function ready(page: Page): Promise<void> {
  await page.locator('[data-iv-root] [data-iv-title]').waitFor()
  await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>('.iv-img[data-active]'); return Boolean(img && img.complete && img.naturalWidth > 0) })
}

const state = (page: Page): Promise<{ index: string | null; mode: string | null; title: string; count: string; back: boolean; next: boolean; now: string | null }> =>
  page.evaluate(() => {
    const root = document.querySelector('[data-iv-root]')!
    return {
      index: root.getAttribute('data-iv-index'),
      mode: root.getAttribute('data-iv-state'),
      title: root.querySelector('[data-iv-title]')!.textContent ?? '',
      count: root.querySelector('[data-iv-count]')!.textContent ?? '',
      back: root.querySelector('[data-iv-back]')!.hasAttribute('disabled'),
      next: root.querySelector('[data-iv-next]')!.hasAttribute('disabled'),
      now: root.querySelector('[data-iv-progress]')!.getAttribute('aria-valuenow'),
    }
  })

describe('in Chromium', () => {
  it('walks with the keys and the buttons, the hotspot and the end card, and nothing shifts at 4x', async () => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ignoreHTTPSErrors: true })
    const page = await throttled(context)
    await page.goto(`${lan}/i/${shareId}`)
    await ready(page)
    const first = await state(page)
    expect(first).toMatchObject({ index: '0', mode: 'step', title: 'Open the form', count: '1 / 3', back: true, next: false, now: '1' })
    expect(await page.locator('[data-iv-hotspot]').getAttribute('data-iv-has')).toBe('false')
    await page.screenshot({ path: path.join(SHOTS, 'share-step1.png') })

    await page.keyboard.press('ArrowRight')
    expect(await state(page)).toMatchObject({ index: '1', title: 'Type the name', count: '2 / 3', back: false })
    expect(await page.locator('[data-iv-text]').textContent()).toBe('Type your own name.')
    expect(await page.locator('[data-iv-hotspot]').getAttribute('data-iv-has')).toBe('true')
    // The hotspot is drawn where the element is: inside the picture, over the input.
    const stage = (await page.locator('[data-iv-stage]').boundingBox())!
    const hot = (await page.locator('[data-iv-hotspot]').boundingBox())!
    expect(hot.x).toBeGreaterThanOrEqual(stage.x)
    expect(hot.x + hot.width).toBeLessThanOrEqual(stage.x + stage.width + 1)
    await page.screenshot({ path: path.join(SHOTS, 'share-step2.png') })

    await page.keyboard.press('ArrowLeft')
    expect((await state(page)).index).toBe('0')
    await page.keyboard.press('Space')
    expect((await state(page)).index).toBe('1')
    await page.keyboard.press('Enter')
    expect(await state(page)).toMatchObject({ index: '2', title: 'Save it', next: false })
    // Clicking the hotspot is Next.
    const spot = (await page.locator('[data-iv-hotspot]').boundingBox())!
    await page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2)
    expect(await state(page)).toMatchObject({ index: '3', mode: 'end', title: 'Ready to try it?', count: 'Done', next: true, now: '4' })
    expect(await page.locator('[data-iv-cta]').getAttribute('href')).toBe('https://example.com/book')
    expect(await page.locator('[data-iv-cta]').getAttribute('rel')).toContain('noopener')
    expect(await page.locator('[data-iv-end]').isVisible()).toBe(true)
    await page.screenshot({ path: path.join(SHOTS, 'share-end.png') })
    await page.keyboard.press('Home')
    expect((await state(page)).index).toBe('0')
    await page.keyboard.press('End')
    expect((await state(page)).mode).toBe('end')
    await page.keyboard.press('Backspace')
    expect((await state(page)).index).toBe('2')
    await page.locator('[data-iv-back]').click()
    expect((await state(page)).index).toBe('1')
    await page.locator('[data-iv-next]').click()
    expect((await state(page)).index).toBe('2')
    // The picture holds the same box through every step.
    expect(await shift(page)).toBe(0)
    await context.close()
  }, 120_000)

  it('embeds with ?embed=1 inside another page and does not shift', async () => {
    const context = await browser.newContext({ viewport: { width: 900, height: 700 }, ignoreHTTPSErrors: true })
    const page = await throttled(context)
    await page.goto(`${lan}/i/${shareId}?embed=1`)
    await ready(page)
    expect(await page.locator('[data-iv-page-title]').isVisible()).toBe(false)
    await page.keyboard.press('ArrowRight')
    expect((await state(page)).index).toBe('1')
    expect(await shift(page)).toBe(0)
    await context.close()
  }, 60_000)

  it('opens the exported zip offline from file:// and walks it', async () => {
    const made = await t.owner(`/api/interactive/${id}/export`, 'POST')
    expect(made.status, made.text).toBe(200)
    const dir = await tempDir('formrec-demo-zip-')
    execFileSync('unzip', ['-q', made.body.zip, '-d', dir])
    expect((await readdir(dir)).sort()).toEqual(['demo.html', 'img'])
    expect((await readdir(path.join(dir, 'img'))).sort()).toEqual(['1.webp', '2.webp', '3.webp'])
    const html = await readFile(path.join(dir, 'demo.html'), 'utf8')
    expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//)
    expect(html).not.toContain('Hidden extras')
    expect(html).not.toContain('Quietly hidden')
    const dl = await t.owner(`/api/interactive/${id}/export.zip`)
    expect(dl.status).toBe(200)
    expect(dl.headers['content-type']).toBe('application/zip')

    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, offline: true })
    const page = await throttled(context)
    const seen: string[] = []
    page.on('request', (req) => seen.push(req.url()))
    await page.goto(pathToFileURL(path.join(dir, 'demo.html')).href)
    await ready(page)
    expect(await state(page)).toMatchObject({ index: '0', title: 'Open the form', count: '1 / 3' })
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('[data-iv-root]')!.getAttribute('data-iv-index') === '2')
    await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>('.iv-img[data-active]'); return Boolean(img && img.complete && img.naturalWidth > 0) })
    await page.keyboard.press('End')
    expect(await state(page)).toMatchObject({ mode: 'end', count: 'Done' })
    expect(await page.locator('[data-iv-cta]').getAttribute('href')).toBe('https://example.com/book')
    expect(seen.length).toBeGreaterThan(0)
    for (const url of seen) expect(url.startsWith('file:'), url).toBe(true)
    expect(await shift(page)).toBe(0)
    await page.screenshot({ path: path.join(SHOTS, 'zip-end.png') })
    await context.close()
  }, 120_000)

  it('edits in the app: words, hide, hotspot drag, with no layout shift', async () => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const page = await throttled(context)
    await page.goto(`${t.base}/?token=${TOKEN}#/interactive/${id}`)
    const root = page.locator('[data-interactive-view]')
    await root.waitFor()
    await page.locator('[data-ive-player] [data-iv-title]').waitFor()
    await page.waitForFunction(() => { const img = document.querySelector<HTMLImageElement>('.iv-img[data-active]'); return Boolean(img && img.complete && img.naturalWidth > 0) })
    expect(await root.getAttribute('data-ive-state')).toBe('built')
    expect(await root.locator('[data-ive-step]').count()).toBe(4)
    expect(await root.locator('[data-ive-step="more"]').getAttribute('data-hidden')).toBe('true')
    await page.screenshot({ path: path.join(SHOTS, 'app-editor.png') })

    // Words: edit a step's text; the server keeps it and the preview shows it.
    const text = root.locator('[data-ive-text="name"]')
    await text.fill('Words typed in the editor.')
    await text.blur()
    await page.waitForFunction(() => !document.querySelector('[data-interactive-view]')!.hasAttribute('data-ive-busy'))
    expect(((await t.owner(`/api/interactive/${id}`)).body.demo.steps as any[]).find((s) => s.id === 'name').text).toBe('Words typed in the editor.')
    await root.locator('[data-ive-title="name"]').focus()
    expect(await page.locator('[data-ive-player] [data-iv-text]').textContent()).toBe('Words typed in the editor.')

    // Hide a step and show it again: the preview's count follows.
    await root.locator('[data-ive-hide="open"]').click()
    await expect.poll(async () => (await state(page)).count).toBe('1 / 2')
    await root.locator('[data-ive-hide="open"]').click()
    await expect.poll(async () => (await state(page)).count).toBe('2 / 3')

    // The hotspot: drag it on the picture, and the move is stored in the picture's pixels.
    await root.locator('[data-ive-step="save"] input').focus()
    await expect.poll(async () => (await state(page)).title).toBe('Save it')
    const before = ((await t.owner(`/api/interactive/${id}`)).body.demo.steps as any[]).find((s) => s.id === 'save').hotspot
    const box = (await page.locator('[data-ive-player] [data-iv-hotspot]').boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 20, { steps: 6 })
    await page.mouse.up()
    await expect.poll(async () => ((await t.owner(`/api/interactive/${id}`)).body.demo.steps as any[]).find((s) => s.id === 'save').hotspot.x, { timeout: 10_000 }).toBeGreaterThan(before.x + 20)
    const after = ((await t.owner(`/api/interactive/${id}`)).body.demo.steps as any[]).find((s) => s.id === 'save')
    expect(after.hotspotEdited).toBe(true)
    expect(after.hotspot.width).toBeCloseTo(before.width, 1)
    expect(await shift(page)).toBe(0)
    await context.close()
  }, 120_000)
})

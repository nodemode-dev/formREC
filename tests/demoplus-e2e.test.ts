/**
 * The 0.9.0 interactive demo work, end to end against real things (real FFmpeg, the real share listener, Chromium):
 * a demo made from a person's recording (clicks.jsonl as hotspots; a step per click), the viewers' events through the
 * share listener's gates and rate limit and the insights they make (a hidden step in none of it), and translated demos
 * (the transcript's languages, ?lang=, the picker, the relay's copy, the offline zip that says nothing to any server),
 * with layout shift at 4x CPU throttling on every state. Needs `npm run build` and FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { copyFile, readFile } from 'node:fs/promises'
import https from 'node:https'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { writeClicks } from '../src/features/autozoom/clicks.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { planFiles } from '../src/features/relay/publish.js'
import { readEvents } from '../src/features/share/store.js'
import { writeTranscript } from '../src/features/transcripts/store.js'
import { setTranslator } from '../src/features/transcripts/translate.js'
import { queueFor } from '../src/features/share/renditions.js'
import { demoTool, type InteractiveToolDeps } from '../src/features/interactive/mcp.js'
import { startTestApp, stopTestApp, type Reply, type TestApp } from './relay-kit.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve('dist/web')
const VIDEO = path.resolve('demos/self-tour/video.webm')

let browser: Browser
let t: TestApp
let lan = ''
let shareId = ''
const PERSON = 'person-tour'
const CLICKS = 'click-only'
const ctx = (): InteractiveToolDeps => ({ deps: { library: t.app.features.library, dataDir: t.dataDir, playerBase: async () => undefined }, webDir: WEB })

function send(method: 'GET' | 'POST', url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = https.request(u, { method, headers: { ...(payload ? { 'Content-Type': 'application/json', Origin: u.origin } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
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
const get = (url: string, headers: Record<string, string> = {}): Promise<Reply> => send('GET', url, undefined, headers)
const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> => send('POST', url, body, headers)
const bootOf = (page: string): any => JSON.parse(/<script type="application\/json" data-iv-boot>([\s\S]*?)<\/script>/.exec(page)![1]!.replace(/\\u003c/g, '<'))
const insights = async (): Promise<any> => (await t.owner(`/api/interactive/${PERSON}/insights`)).body
const demoEvents = async (): Promise<number> => (await readEvents(t.app.features.library, PERSON)).filter((e) => e.type.startsWith('demo-')).length

const CLS = 'window.__cls = 0; window.__src = []; new PerformanceObserver((list) => { for (const e of list.getEntries()) { if (!e.hadRecentInput && e.sources.some((s) => s.node && s.node.nodeType === 1)) { window.__cls += e.value; for (const s of e.sources) if (s.node && s.node.nodeType === 1) window.__src.push(s.node.className + " " + JSON.stringify(s.previousRect) + ">" + JSON.stringify(s.currentRect)) } } }).observe({ type: "layout-shift", buffered: true })'
/** The layout shift so far; when there was some, the elements that moved are in the failure. */
async function shift(page: Page): Promise<number | string> {
  const got = await page.evaluate(() => ({ cls: (window as unknown as { __cls: number }).__cls, src: (window as unknown as { __src: string[] }).__src }))
  return got.cls === 0 ? 0 : `${got.cls}: ${got.src.join(' | ')}`
}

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

const callout = (page: Page): Promise<string> => page.locator('[data-iv-root] [data-iv-title]').innerText()

async function saveRecording(id: string, title: string, chapters: unknown[]): Promise<void> {
  const lib = t.app.features.library
  await lib.prepare(id)
  await copyFile(VIDEO, path.join(lib.folder(id), 'video.webm'))
  await lib.save({ formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 20_000, chapters } as never)
}

beforeAll(async () => {
  if (!ffmpegAvailable()) throw new Error('FFmpeg is needed for the interactive tests')
  browser = await chromium.launch()
  t = await startTestApp()
  queueFor(t.app.features.library).stop()
  const on = await t.owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  lan = `https://127.0.0.1:${on.body.listener.port}`
  const chapter = (stepId: string, title: string, startMs: number, endMs: number) => ({ stepId, title, say: `Words of ${title}`, startMs, endMs, code: [] })
  await saveRecording(PERSON, 'A tour by hand', [chapter('welcome', 'Welcome', 0, 6000), chapter('menu', 'Open the menu', 6000, 13_000), chapter('secret', 'Private corner', 13_000, 20_000)])
  await saveRecording(CLICKS, 'Only clicks', [])
  const click = (tMs: number, x: number, y: number, extra: Record<string, unknown> = {}) => ({ t: tMs, x, y, w: 1280, h: 800, button: 'left', source: 'extension', ...extra })
  await writeClicks(t.app.features.library, PERSON, [click(2000, 640, 400), click(2300, 700, 400), click(8000, 128, 80), click(8200, 130, 80)])
  await writeClicks(t.app.features.library, CLICKS, [click(1500, 320, 200), click(6000, 960, 600), click(12_000, 64, 760)])
  expect((await t.owner(`/api/engage/rec/${PERSON}/ctas`, 'POST', { label: 'Book a call', url: 'https://example.com/book', show: 'end' })).status).toBe(201)
}, 240_000)

afterAll(async () => {
  setTranslator(undefined)
  await browser?.close()
  if (t) await stopTestApp(t)
})

describe('a demo from a person\'s recording', () => {
  it('puts a recorded click over each chapter that holds one, and takes the picture at the click', async () => {
    const state = (await t.owner(`/api/interactive/${PERSON}`)).body
    expect(state).toMatchObject({ demo: null, canBuild: true })
    const built = await t.owner(`/api/interactive/${PERSON}/build`, 'POST')
    expect(built.status, built.text).toBe(200)
    const { demo } = built.body
    const [w, h] = [demo.picture.width, demo.picture.height]
    expect(demo.steps.map((s: any) => [s.id, s.from, s.atMs])).toEqual([['welcome', 'chapter', 2000], ['menu', 'chapter', 8000], ['secret', 'chapter', 16_500]])
    // The first click was in the middle of the screen, the second near its top left corner; a press 300 ms later is the same moment.
    const [a, b, c] = demo.steps
    expect(a.hotspot.x + a.hotspot.width / 2).toBeCloseTo(w / 2, 0)
    expect(a.hotspot.y + a.hotspot.height / 2).toBeCloseTo(h / 2, 0)
    expect(a.hotspot.width).toBeCloseTo(w * 0.1, 0)
    expect(b.hotspot.x + b.hotspot.width / 2).toBeCloseTo(w * 0.1, 0)
    expect(b.hotspot.y + b.hotspot.height / 2).toBeCloseTo(h * 0.1, 0)
    expect(c.hotspot).toBeUndefined()
    expect(demo.end.cta.label).toBe('Book a call')
    // The picture of a step with a click is the screen at the click: the three pictures differ.
    const dir = t.app.features.library.folder(PERSON)
    const bytes = await Promise.all(demo.steps.map((s: any) => readFile(path.join(dir, s.image))))
    expect(new Set(bytes.map((x) => x.toString('base64'))).size).toBe(3)
  }, 180_000)

  it('makes a step of each click when the recording has no chapters, and keeps the owner\'s edits across a rebuild', async () => {
    const built = await t.owner(`/api/interactive/${CLICKS}/build`, 'POST')
    expect(built.status, built.text).toBe(200)
    const { demo } = built.body
    expect(demo.steps.map((s: any) => [s.id, s.title, s.from, s.action])).toEqual([['click-1', 'Click 1', 'click', 'click'], ['click-2', 'Click 2', 'click', 'click'], ['click-3', 'Click 3', 'click', 'click']])
    expect(demo.steps[1].hotspot.x + demo.steps[1].hotspot.width / 2).toBeCloseTo(demo.picture.width * 0.75, 0)
    expect(demo.steps[2].hotspot.y + demo.steps[2].hotspot.height).toBeLessThanOrEqual(demo.picture.height)
    expect((await t.owner(`/api/interactive/${CLICKS}`, 'PUT', { steps: [{ id: 'click-2', title: 'Pick the second item' }] })).status).toBe(200)
    const again = await t.owner(`/api/interactive/${CLICKS}/build`, 'POST')
    expect(again.body.demo.steps[1]).toMatchObject({ title: 'Pick the second item', textEdited: true })
  }, 180_000)

  it('says why a recording with neither chapters nor clicks has no demo', async () => {
    await saveRecording('nothing-here', 'Nothing', [])
    const state = (await t.owner('/api/interactive/nothing-here')).body
    expect(state.canBuild).toBe(false)
    expect(state.reason).toMatch(/no steps or recorded clicks/)
    expect((await t.owner('/api/interactive/nothing-here/build', 'POST')).status).toBe(409)
  })
})

describe('the viewers\' events and the insights', () => {
  it('records a walk through the page, and the insights tell where the viewer stopped and what moved them', async () => {
    expect((await t.owner(`/api/interactive/${PERSON}`, 'PUT', { steps: [{ id: 'secret', hidden: true }] })).status).toBe(200)
    shareId = (await t.owner(`/api/share/recordings/${PERSON}`, 'PUT', { privacy: 'link' })).body.share.shareId
    expect(await insights()).toMatchObject({ views: 0, completions: 0 })

    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ignoreHTTPSErrors: true })
    await context.route('https://example.com/**', (route) => route.abort())
    const page = await throttled(context)
    await page.goto(`${lan}/i/${shareId}`)
    await ready(page)
    // The hotspot on the first step moves on; then Next; then the end card's button.
    await page.locator('[data-iv-hotspot]').dispatchEvent('click')
    await expect.poll(async () => (await callout(page))).toBe('Open the menu')
    await page.locator('[data-iv-next]').click()
    await page.locator('[data-iv-cta]').waitFor({ state: 'visible' })
    await page.locator('[data-iv-cta]').click()
    await expect.poll(async () => (await insights()).ctaClicks, { timeout: 15_000 }).toBe(1)
    const ins = await insights()
    expect(ins).toMatchObject({ views: 1, completions: 1, completionRate: 1, ctaClickRate: 1, hotspotMoves: 1, nextMoves: 1, keyMoves: 0, hotspotShare: 0.5 })
    expect(ins.steps.map((s: any) => [s.id, s.reached, s.leftBy])).toEqual([
      ['welcome', 1, { hotspot: 1, next: 0, key: 0 }],
      ['menu', 1, { hotspot: 0, next: 1, key: 0 }],
    ])
    expect(JSON.stringify(ins)).not.toContain('secret')
    expect(await shift(page)).toBe(0)
    await context.close()

    // The same numbers in the MCP tool, and the events sit in the recording's share-events as plain lines.
    const tool = (await demoTool(ctx(), { id: PERSON })) as any
    expect(tool.insights).toMatchObject({ views: 1, completions: 1 })
    const lines = (await readEvents(t.app.features.library, PERSON)).filter((e) => e.type.startsWith('demo-'))
    expect(lines.map((e) => [e.type, e.via])).toEqual([['demo-view', undefined], ['demo-step', 'hotspot'], ['demo-done', 'next'], ['demo-cta', undefined]])
    expect(lines.every((e) => e.shareId === shareId && e.visit.length >= 8)).toBe(true)
  }, 120_000)

  it('keeps the keys and the Back button apart, and does not count the owner\'s preview in the app', async () => {
    const before = await demoEvents()
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ignoreHTTPSErrors: true })
    const page = await throttled(context)
    await page.goto(`${lan}/i/${shareId}`)
    await ready(page)
    await page.keyboard.press('ArrowRight')
    await expect.poll(async () => (await callout(page))).toBe('Open the menu')
    await page.keyboard.press('ArrowLeft')
    await expect.poll(async () => (await callout(page))).toBe('Welcome')
    await expect.poll(demoEvents).toBe(before + 3)
    expect(await insights()).toMatchObject({ views: 2, keyMoves: 1 })
    await context.close()

    const app = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const owner = await app.newPage()
    await owner.goto(`${t.base}/?token=${'r'.repeat(40)}#/interactive/${PERSON}`)
    await owner.locator('[data-ive-player] [data-iv-next]').click()
    await owner.locator('[data-ive-player] [data-iv-next]').click()
    await expect.poll(() => owner.locator('[data-ivi-stat="views"]').innerText()).toBe('2')
    expect(await demoEvents()).toBe(before + 3)
    await app.close()
  }, 120_000)

  it('refuses events that name a hidden or unknown step, and ones behind a closed gate', async () => {
    const events = `${lan}/s-api/${shareId}/events`
    const before = await demoEvents()
    const ok = (extra: Record<string, unknown>) => ({ visit: 'probe-visit-1', atMs: 5, ...extra })
    expect((await post(events, ok({ type: 'demo-step', step: 'secret', via: 'next' }))).status).toBe(400)
    expect((await post(events, ok({ type: 'demo-view', step: 'secret' }))).status).toBe(400)
    expect((await post(events, ok({ type: 'demo-step', step: 'nope', via: 'next' }))).status).toBe(400)
    expect((await post(events, ok({ type: 'demo-view' }))).status).toBe(400)
    expect((await post(events, ok({ type: 'demo-step', step: 'menu', via: 'teleport' }))).status).toBe(400)
    expect(await demoEvents()).toBe(before)
    expect((await post(events, ok({ type: 'demo-step', step: 'menu', via: 'next' }))).status).toBe(201)
    expect(await demoEvents()).toBe(before + 1)
    expect(JSON.stringify(await insights())).not.toContain('secret')

    // A share behind a password answers events as it answers the page: nothing without the password.
    expect((await t.owner(`/api/share/recordings/${PERSON}`, 'PUT', { privacy: 'password', password: 'open sesame' })).status).toBe(200)
    const closed = await post(events, ok({ type: 'demo-step', step: 'menu', via: 'next' }))
    expect(closed.status).toBe(403)
    expect((await get(`${lan}/i/${shareId}`)).text).not.toContain('data-iv-boot')
    expect(await demoEvents()).toBe(before + 1)
    const unlocked = await post(`${lan}/s-api/${shareId}/unlock`, { password: 'open sesame' })
    const cookie = String(unlocked.headers['set-cookie']?.[0]).split(';')[0]!
    expect((await post(events, ok({ type: 'demo-step', step: 'menu', via: 'key' }), { Cookie: cookie })).status).toBe(201)
    expect((await t.owner(`/api/share/recordings/${PERSON}`, 'PUT', { privacy: 'link' })).status).toBe(200)

    // A share that has ended takes no events either.
    expect((await t.owner(`/api/share/recordings/${PERSON}`, 'PUT', { expiresAt: '2020-01-01T00:00:00.000Z' })).status).toBe(200)
    const count = await demoEvents()
    expect((await post(events, ok({ type: 'demo-step', step: 'menu', via: 'next' }))).status).toBe(403)
    expect(await demoEvents()).toBe(count)
    expect((await t.owner(`/api/share/recordings/${PERSON}`, 'PUT', { privacy: 'link', expiresInDays: 0 })).status).toBe(200)
  }, 60_000)

  it('rate limits a visit as it limits a video\'s events', async () => {
    const events = `${lan}/s-api/${shareId}/events`
    const statuses: number[] = []
    for (let i = 0; i < 130; i++) statuses.push((await post(events, { type: 'demo-step', step: 'menu', via: 'next', visit: 'flood-visit-1', atMs: i })).status)
    expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true)
    expect(statuses).toContain(429)
    expect(statuses.filter((s) => s === 201).length).toBeLessThanOrEqual(120)
    // Another visit is not held back by it.
    expect((await post(events, { type: 'demo-step', step: 'menu', via: 'next', visit: 'calm-visit-1', atMs: 1 })).status).toBe(201)
  }, 120_000)
})

describe('translated demos', () => {
  const calls: string[][] = []
  const seen = (): string => calls.flat().join('\n')

  it('offers only the languages the transcript has translations for, and says why when it cannot translate', async () => {
    const lib = t.app.features.library
    setTranslator(null)
    expect((await t.owner(`/api/interactive/${PERSON}`)).body.translation).toMatchObject({ languages: [], translatorReady: false })
    await writeTranscript(lib, PERSON, { language: 'en', engine: 'test', words: [], segments: [], edited: false, translations: { es: [], fr: [] } })
    const state = (await t.owner(`/api/interactive/${PERSON}`)).body
    expect(state.translation).toMatchObject({ language: 'en', translatorReady: false, languages: [{ code: 'es', translated: false, stale: false }, { code: 'fr', translated: false, stale: false }] })
    const none = await t.owner(`/api/interactive/${PERSON}/translate/es`, 'POST')
    expect(none.status).toBe(409)
    expect(none.body.error).toMatch(/AI provider/)
    const wrong = await t.owner(`/api/interactive/${PERSON}/translate/de`, 'POST')
    expect(wrong.status).toBe(409)
    expect(wrong.body.error).toMatch(/transcript has no translation into de/)
    expect((await t.owner(`/api/interactive/${PERSON}/translate/not_a_code`, 'POST')).status).toBe(400)
  })

  it('translates the shown steps\' words, the title and the end card, and never sends a hidden step to the translator', async () => {
    setTranslator(async (text, to, opts) => {
      calls.push(text)
      expect(opts?.from).toBe('en')
      return text.map((l) => `[${to}] ${l}`)
    })
    const done = await t.owner(`/api/interactive/${PERSON}/translate/es`, 'POST')
    expect(done.status, done.text).toBe(200)
    const es = done.body.demo.translations.es
    expect(Object.keys(es.steps)).toEqual(['welcome', 'menu'])
    expect(es.steps.menu).toMatchObject({ title: '[es] Open the menu', text: '[es] Words of Open the menu' })
    expect(es.title).toBe('[es] A tour by hand')
    expect(es.end).toMatchObject({ title: '[es] Ready to try it?', cta: '[es] Book a call' })
    expect(seen()).not.toContain('Private corner')
    expect(seen()).not.toContain('Words of Private corner')
    expect(done.body.translation.languages.find((l: any) => l.code === 'es')).toMatchObject({ translated: true, stale: false })
    expect(done.body.demo.language).toBe('en')
  })

  it('opens the share page in the language of ?lang=, titled in it from the first byte, and only with the shown steps', async () => {
    const es = await get(`${lan}/i/${shareId}?lang=es`)
    expect(es.text).toContain('data-iv-page-title>[es] A tour by hand</h1>')
    expect(es.text).toContain('<title>[es] A tour by hand</title>')
    const boot = bootOf(es.text)
    expect(boot.lang).toBe('es')
    expect(boot.demo.langs).toEqual(['es'])
    expect(boot.events).toBe(`/s-api/${shareId}/events`)
    expect(Object.keys(boot.demo.translations.es.steps)).toEqual(['welcome', 'menu'])
    expect(es.text).not.toContain('Private corner')
    for (const q of ['?lang=fr', '?lang=xx', '?lang=__proto__', '']) {
      const page = await get(`${lan}/i/${shareId}${q}`)
      expect(page.text, q).toContain('<title>A tour by hand</title>')
      expect(bootOf(page.text).lang).toBeUndefined()
    }
  })

  it('shows the picker from the first frame, switches in place and keeps ?lang= in the address, with no layout shift', async () => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ignoreHTTPSErrors: true })
    const page = await throttled(context)
    await page.goto(`${lan}/i/${shareId}?lang=es`)
    await ready(page)
    expect(await callout(page)).toBe('[es] Welcome')
    expect(await page.locator('[data-iv-lang]').inputValue()).toBe('es')
    expect(await page.locator('[data-iv-lang] option').allInnerTexts()).toEqual(['Original', 'Spanish'])
    await page.locator('[data-iv-lang]').selectOption('')
    expect(await callout(page)).toBe('Welcome')
    expect(await page.locator('[data-iv-page-title]').innerText()).toBe('A tour by hand')
    expect(new URL(page.url()).searchParams.get('lang')).toBeNull()
    await page.locator('[data-iv-lang]').selectOption('es')
    expect(new URL(page.url()).searchParams.get('lang')).toBe('es')
    expect(await page.locator('[data-iv-page-title]').innerText()).toBe('[es] A tour by hand')
    await page.locator('[data-iv-next]').click()
    expect(await callout(page)).toBe('[es] Open the menu')
    await page.locator('[data-iv-next]').click()
    expect(await page.locator('[data-iv-cta]').innerText()).toBe('[es] Book a call')
    expect(await page.locator('[data-iv-count]').innerText()).toBe('Done')
    // Arrow keys inside the picker belong to the picker.
    expect(await shift(page)).toBe(0)
    await page.screenshot({ path: path.join(process.env['FORMREC_SHOTS'] ?? path.resolve('dist', 'shots', 'demoplus'), 'translated-end.png') })
    await context.close()
  }, 120_000)

  it('leaves out a translated line whose original was edited, until it is translated again', async () => {
    expect((await t.owner(`/api/interactive/${PERSON}`, 'PUT', { steps: [{ id: 'welcome', text: 'A new welcome.' }] })).status).toBe(200)
    const state = (await t.owner(`/api/interactive/${PERSON}`)).body
    expect(state.translation.languages.find((l: any) => l.code === 'es')).toMatchObject({ translated: true, stale: true })
    const page = bootOf((await get(`${lan}/i/${shareId}?lang=es`)).text)
    expect(Object.keys(page.demo.translations.es.steps)).toEqual(['menu'])
    expect((await t.owner(`/api/interactive/${PERSON}/translate/es`, 'POST')).status).toBe(200)
    const again = bootOf((await get(`${lan}/i/${shareId}?lang=es`)).text)
    expect(again.demo.translations.es.steps.welcome.text).toBe('[es] A new welcome.')
  })

  it('does not publish a step that is hidden now, even if it was translated while it was shown', async () => {
    expect((await t.owner(`/api/interactive/${PERSON}`, 'PUT', { steps: [{ id: 'secret', hidden: false }] })).status).toBe(200)
    expect((await t.owner(`/api/interactive/${PERSON}/translate/es`, 'POST')).body.demo.translations.es.steps.secret).toMatchObject({ title: '[es] Private corner' })
    expect((await t.owner(`/api/interactive/${PERSON}`, 'PUT', { steps: [{ id: 'secret', hidden: true }] })).status).toBe(200)
    const stored = await readFile(path.join(t.app.features.library.folder(PERSON), 'interactive.json'), 'utf8')
    expect(stored).toContain('[es] Private corner')
    const lib = t.app.features.library
    const files = await planFiles({ library: lib, dataDir: t.dataDir }, (await lib.get(PERSON))!)
    const pushed = files.find((f) => f.name === 'interactive.json')!
    const text = pushed.data ? pushed.data.toString('utf8') : await readFile(pushed.file!, 'utf8')
    expect(text).not.toContain('Private corner')
    expect(text).toContain('[es] Open the menu')
    const page = (await get(`${lan}/i/${shareId}?lang=es`)).text
    expect(page).not.toContain('Private corner')
  }, 60_000)

  it('exports a zip with the languages that opens offline, chooses by ?lang=, and says nothing to any server', async () => {
    const made = await t.owner(`/api/interactive/${PERSON}/export`, 'POST')
    expect(made.status, made.text).toBe(200)
    const dir = await tempDir('formrec-demoplus-zip-')
    execFileSync('unzip', ['-q', made.body.zip, '-d', dir])
    const html = await readFile(path.join(dir, 'demo.html'), 'utf8')
    expect(html).not.toContain('Private corner')
    expect(bootOf(html).events).toBeUndefined()
    expect(bootOf(html).demo.langs).toEqual(['es'])
    const before = (await readEvents(t.app.features.library, PERSON)).length

    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, offline: true })
    const page = await throttled(context)
    const seenUrls: string[] = []
    page.on('request', (req) => seenUrls.push(req.url()))
    await page.addInitScript(() => {
      const sent: string[] = []
      ;(window as unknown as { __sent: string[] }).__sent = sent
      const f = window.fetch.bind(window)
      window.fetch = (...a: Parameters<typeof fetch>) => { sent.push(String(a[0])); return f(...a) }
      navigator.sendBeacon = (url: string | URL) => { sent.push(String(url)); return false }
      const open = XMLHttpRequest.prototype.open
      XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...a: [string, string | URL]) { sent.push(String(a[1])); return (open as (...x: unknown[]) => void).apply(this, a) } as never
    })
    await page.goto(`${pathToFileURL(path.join(dir, 'demo.html')).href}?lang=es`)
    await ready(page)
    expect(await callout(page)).toBe('[es] Welcome')
    expect(await page.locator('[data-iv-page-title]').innerText()).toBe('[es] A tour by hand')
    await page.keyboard.press('ArrowRight')
    await page.locator('[data-iv-hotspot]').dispatchEvent('click').catch(() => undefined)
    await page.keyboard.press('End')
    await page.locator('[data-iv-lang]').selectOption('')
    expect(await page.locator('[data-iv-cta]').innerText()).toBe('Book a call')
    expect(await page.evaluate(() => (window as unknown as { __sent: string[] }).__sent)).toEqual([])
    for (const url of seenUrls) expect(url.startsWith('file:'), url).toBe(true)
    expect(await shift(page)).toBe(0)
    await context.close()
    expect((await readEvents(t.app.features.library, PERSON)).length).toBe(before)
  }, 120_000)

  it('removes a language, and the page goes back to the original for it', async () => {
    const gone = await t.owner(`/api/interactive/${PERSON}/translate/es`, 'DELETE')
    expect(gone.status).toBe(200)
    expect(gone.body.demo.translations).toBeUndefined()
    const page = await get(`${lan}/i/${shareId}?lang=es`)
    expect(page.text).toContain('<title>A tour by hand</title>')
    expect(bootOf(page.text).demo.langs).toBeUndefined()
  })
})

describe('the editor', () => {
  it('shows the languages and the insights in the first frame and fills them in place, with no layout shift', async () => {
    setTranslator(async (text, to) => text.map((l) => `[${to}] ${l}`))
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const page = await throttled(context)
    await page.goto(`${t.base}/?token=${'r'.repeat(40)}#/interactive/${PERSON}`)
    const root = page.locator('[data-interactive-view]')
    await root.waitFor()
    await page.locator('[data-ive-player] [data-iv-title]').waitFor()
    expect(await root.locator('[data-ive-lang]').count()).toBe(2)
    await page.locator('[data-ivi]').waitFor()
    const views = Number((await insights()).views)
    await expect.poll(() => page.locator('[data-ivi-stat="views"]').innerText()).toBe(String(views))
    await page.locator('[data-ivi-step="welcome"]').waitFor()
    await root.locator('[data-ive-translate="fr"]').click()
    await expect.poll(() => root.locator('[data-ive-lang="fr"]').getAttribute('data-state')).toBe('done')
    await expect.poll(() => page.locator('[data-ive-player] [data-iv-lang] option').count()).toBe(2)
    await page.locator('[data-ive-player] [data-iv-lang]').selectOption('fr')
    await expect.poll(() => page.locator('[data-ive-player] [data-iv-title]').innerText()).toBe('[fr] Welcome')
    await root.locator('[data-ive-untranslate="fr"]').click()
    await expect.poll(() => root.locator('[data-ive-lang="fr"]').getAttribute('data-state')).toBe('none')
    expect(await shift(page)).toBe(0)
    await page.screenshot({ path: path.join(process.env['FORMREC_SHOTS'] ?? path.resolve('dist', 'shots', 'demoplus'), 'editor.png') })
    await context.close()
  }, 120_000)

  it('has the same insights in the player\'s Demo insights tab', async () => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const page = await throttled(context)
    await page.goto(`${t.base}/?token=${'r'.repeat(40)}#/f/${PERSON}`)
    await page.locator('[data-player-tab="interactive-insights"]').click()
    const views = Number((await insights()).views)
    expect(views).toBeGreaterThanOrEqual(2)
    await expect.poll(() => page.locator('[data-interactive-panel="insights"] [data-ivi-stat="views"]').innerText()).toBe(String(views))
    await page.locator('[data-interactive-panel="insights"] [data-ivi-step="menu"]').waitFor()
    expect(await shift(page)).toBe(0)
    await context.close()
  }, 60_000)
})

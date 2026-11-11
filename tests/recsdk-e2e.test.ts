/**
 * The recorder SDK in a real browser (R1-55, R4-81), end to end: a page on another origin loads formrec-record-sdk.js
 * from a relay, records with Chromium's fake screen, camera and microphone, and the recording reaches the owner's
 * library after a relay sync (relay, integrations and library together). The Standard button's events are checked in
 * order; the Custom UI recorder is driven by the page's own code (start, pause, resume, restart, stop); a page whose
 * origin is not registered is refused; Settings, Integrations, Recorder SDK apps creates an app with no layout shift.
 * Needs `npm run build` (serves dist/web).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { makeApp, rig, stopRig, type Rig } from './recsdk-kit.js'

let r: Rig
let browser: Browser
let site: http.Server
let other: http.Server
let siteOrigin = ''
let otherOrigin = ''
let standard: { id: string }
let custom: { id: string }
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 45_000 })

function serve(html: (host: string) => string): Promise<http.Server> {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html(req.headers.host ?? ''))
    })
    s.listen(0, '127.0.0.1', () => resolve(s))
  })
}

const originOf = (s: http.Server): string => `http://127.0.0.1:${(s.address() as AddressInfo).port}`

/** The embedding page: it records every event the SDK reports, in order, in window.__events. */
const pageFor = (relay: string, app: string, mode: 'standard' | 'custom') => `<!doctype html><meta charset="utf-8"><title>Acme shop</title>
<button id="rec" type="button">Record a bug</button>
<script src="${relay}/sdk/formrec-record-sdk.js"></script>
<script>
window.__events = []
const log = (e) => window.__events.push(e)
FormRec.setup({ appId: '${app}' }).then((sdk) => {
  window.__sdk = sdk
  ${mode === 'standard' ? `window.__button = sdk.configureButton({ element: document.getElementById('rec'), hooks: {
    onStart: () => log('start'),
    onCancel: () => log('cancel'),
    onComplete: (v) => { window.__video = v; log('complete') },
    onInsertClicked: (v) => log('insert-click'),
    onLifecycleUpdate: (s) => log('lifecycle:' + s),
  } })` : `const rec = window.__rec = sdk.createRecorder({ kind: 'screen-camera', microphone: true, tabAudio: false, title: 'Custom bug' })
  for (const n of ['recording-start', 'pause', 'resume', 'restart', 'cancel']) rec.on(n, () => log(n))
  rec.on('lifecycle-update', (s) => log('lifecycle:' + s))
  rec.on('complete', (v) => { window.__video = v; log('complete') })`}
  window.__ready = true
}, (e) => { window.__setupError = { code: e.code, message: e.message }; window.__ready = true })
</script>`

beforeAll(async () => {
  r = await rig()
  const pages = new Map<string, string>()
  site = await new Promise<http.Server>((resolve) => {
    const s = http.createServer((req, res) => {
      const html = pages.get(req.url ?? '/')
      res.writeHead(html ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' }).end(html ?? 'no')
    })
    s.listen(0, '127.0.0.1', () => resolve(s))
  })
  siteOrigin = originOf(site)
  standard = (await makeApp(r, { name: 'Acme shop', mode: 'standard', origins: [siteOrigin] })).app
  custom = (await makeApp(r, { name: 'Acme custom', mode: 'custom', origins: [siteOrigin] })).app
  pages.set('/std', pageFor(r.origin, standard.id, 'standard'))
  pages.set('/custom', pageFor(r.origin, custom.id, 'custom'))
  other = await serve(() => pageFor(r.origin, standard.id, 'standard'))
  otherOrigin = originOf(other)
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--auto-accept-this-tab-capture', '--autoplay-policy=no-user-gesture-required'] })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  await new Promise<void>((res) => site?.close(() => res()))
  await new Promise<void>((res) => other?.close(() => res()))
  await stopRig(r)
})

const events = (page: Page) => page.evaluate(() => (window as unknown as { __events: string[] }).__events)

async function open(path_: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const page = await context.newPage()
  page.on('pageerror', (e) => { throw e })
  await page.goto(`${siteOrigin}${path_}`)
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
  return page
}

describe('the Standard button, from another origin', () => {
  it('records in the hosted recorder, reports its events in order, and the recording reaches the library on sync', async () => {
    const page = await open('/std')
    expect(await page.evaluate(() => (window as unknown as { __setupError?: unknown }).__setupError)).toBeUndefined()
    expect(await page.evaluate(() => (window as unknown as { FormRec: { isSupported(): boolean } }).FormRec.isSupported())).toBe(true)
    expect(await page.evaluate(() => (window as unknown as { __sdk: { app: { mode: string } } }).__sdk.app.mode)).toBe('standard')
    await page.locator('#rec').click()
    const frame = page.frameLocator('iframe[data-formrec-recorder]')
    await poll(() => frame.locator('[data-act="start"]').isEnabled()).toBe(true)
    // The three kinds are choices in the hosted page.
    for (const kind of ['screen-camera', 'screen', 'camera']) expect(await frame.locator(`[data-kind="${kind}"]`).count()).toBe(1)
    await frame.locator('[data-kind="screen-camera"]').click()
    await frame.locator('[data-act="start"]').click()
    await poll(() => frame.locator('body').getAttribute('data-screen')).toBe('recording')
    await page.waitForTimeout(2500)
    await frame.locator('[data-act="pause"]').click()
    await poll(() => frame.locator('[data-state]').textContent()).toBe('Paused')
    await page.waitForTimeout(800)
    await frame.locator('[data-act="pause"]').click()
    await poll(() => frame.locator('[data-state]').textContent()).toBe('Recording')
    await page.waitForTimeout(2200)
    await frame.locator('[data-act="stop"]').click()
    await poll(() => frame.locator('body').getAttribute('data-screen')).toBe('done')
    const link = await frame.locator('[data-link]').inputValue()
    expect(link).toMatch(new RegExp(`^${r.origin}/v/[A-Za-z0-9_-]{22}$`))
    await frame.locator('[data-act="insert"]').click()
    await poll(() => page.locator('[data-formrec-overlay]').count()).toBe(0)
    expect(await events(page)).toEqual([
      'lifecycle:opened', 'lifecycle:permission', 'start', 'lifecycle:recording', 'lifecycle:paused', 'lifecycle:recording',
      'lifecycle:uploading', 'lifecycle:complete', 'complete', 'insert-click', 'lifecycle:closed',
    ])
    const video = await page.evaluate(() => (window as unknown as { __video: { id: string; shareUrl: string; embedUrl: string; html: string; durationMs: number } }).__video)
    expect(video.shareUrl).toBe(link)
    expect(video.html).toContain(video.embedUrl)
    expect(video.durationMs).toBeGreaterThan(3500)
    await page.context().close()

    // The relay already plays it; the library has it after a sync.
    const shareId = link.split('/v/')[1]!
    expect((await fetch(`${r.origin}/v/${shareId}`)).status).toBe(200)
    const library = r.app.app.features.library
    expect(await library.exists(video.id)).toBe(false)
    const synced = await r.app.owner('/api/relay/sync', 'POST', {})
    expect(synced.status).toBe(200)
    const rec = await library.get(video.id)
    expect(rec).toMatchObject({ source: 'person', video: 'video.webm' })
    expect(rec!.title).toContain('Acme shop')
    const bytes = await readFile(path.join(library.folder(video.id), 'video.webm'))
    expect(bytes.length).toBeGreaterThan(20_000)
    expect([...bytes.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3])
    expect(await readdir(path.join(r.relay.dataDir, 'relay', 'sdk', 'staging')).catch(() => [])).toEqual([])
  }, 150_000)

  it('reports cancel and closed when the person closes the recorder, and refuses an unregistered page', async () => {
    const page = await open('/std')
    await page.locator('#rec').click()
    const frame = page.frameLocator('iframe[data-formrec-recorder]')
    await poll(() => frame.locator('[data-act="start"]').isEnabled()).toBe(true)
    await frame.locator('[data-act="close"]').click()
    await poll(() => page.locator('[data-formrec-overlay]').count()).toBe(0)
    expect(await events(page)).toEqual(['lifecycle:opened', 'cancel', 'lifecycle:closed'])
    // A Standard app has no createRecorder.
    const wrong = await page.evaluate(() => { try { (window as unknown as { __sdk: { createRecorder(): unknown } }).__sdk.createRecorder(); return '' } catch (e) { return (e as { code: string }).code } })
    expect(wrong).toBe('wrong-mode')
    await page.context().close()

    const context = await browser.newContext()
    const stranger = await context.newPage()
    await stranger.goto(otherOrigin)
    await stranger.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
    expect(await stranger.evaluate(() => (window as unknown as { __setupError: { code: string } }).__setupError.code)).toBe('bad-origin')
    await context.close()
  }, 90_000)

  it('cannot be framed by a page the owner did not register', async () => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(otherOrigin)
    await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true)
    const framed = await page.evaluate(async (src) => {
      const f = document.createElement('iframe')
      f.src = src
      document.body.append(f)
      await new Promise((res) => f.addEventListener('load', res, { once: true }))
      try { return f.contentDocument?.body?.innerHTML.length ?? -1 } catch { return -1 }
    }, `${r.origin}/sdk/record?app=${standard.id}`)
    // The browser blocks the frame (a chrome-error page, not the recorder).
    expect(framed).toBeLessThanOrEqual(0)
    await context.close()
  }, 60_000)
})

describe('Custom UI, drawn by the page', () => {
  it('starts, pauses, resumes, restarts and stops from the page, and the recording reaches the library', async () => {
    const page = await open('/custom')
    expect(await page.evaluate(() => { try { (window as unknown as { __sdk: { configureButton(o: unknown): unknown } }).__sdk.configureButton({ element: document.body }); return '' } catch (e) { return (e as { code: string }).code } })).toBe('wrong-mode')
    await page.evaluate(() => (window as unknown as { __rec: { start(): Promise<void> } }).__rec.start())
    await page.waitForTimeout(1800)
    await page.evaluate(() => (window as unknown as { __rec: { pause(): void } }).__rec.pause())
    await page.waitForTimeout(500)
    await page.evaluate(() => (window as unknown as { __rec: { resume(): void } }).__rec.resume())
    await page.waitForTimeout(1200)
    // Restart throws away the first recording on the relay and begins another.
    await page.evaluate(() => (window as unknown as { __rec: { restart(): Promise<void> } }).__rec.restart())
    await page.waitForTimeout(2800)
    const video = await page.evaluate(() => (window as unknown as { __rec: { stop(): Promise<{ id: string; shareUrl: string; durationMs: number; title: string }> } }).__rec.stop())
    expect(video.title).toBe('Custom bug')
    expect(video.durationMs).toBeGreaterThan(2000)
    expect(video.durationMs).toBeLessThan(6000)
    expect(await events(page)).toEqual([
      'lifecycle:permission', 'recording-start', 'lifecycle:recording', 'lifecycle:paused', 'pause', 'lifecycle:recording', 'resume',
      'restart', 'lifecycle:uploading', 'lifecycle:complete', 'complete',
    ])
    await page.context().close()
    expect((await fetch(video.shareUrl)).status).toBe(200)
    expect(await readdir(path.join(r.relay.dataDir, 'relay', 'sdk', 'staging')).catch(() => [])).toEqual([])
    await r.app.owner('/api/relay/sync', 'POST', {})
    const rec = await r.app.app.features.library.get(video.id)
    expect(rec?.title).toBe('Custom bug')
    expect((await r.app.app.features.library.list()).filter((x) => x.title === 'Custom bug')).toHaveLength(1)
  }, 150_000)
})

describe('Settings, Integrations, Recorder SDK apps', () => {
  it('creates an app, shows its snippets and keys, and nothing moves', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, permissions: ['clipboard-read', 'clipboard-write'] })
    await context.addInitScript(() => {
      const w = window as unknown as { __cls: number; __mine: number }
      w.__cls = 0
      w.__mine = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] })[]) {
          if (e.hadRecentInput) continue
          w.__cls += e.value
          if ((e.sources ?? []).some((s) => (s.node instanceof Element ? s.node : s.node?.parentElement)?.closest('[data-rs-section]'))) w.__mine += e.value
        }
      }).observe({ type: 'layout-shift', buffered: true })
    })
    const page = await context.newPage()
    page.on('pageerror', (e) => { throw e })
    await page.goto(`${r.app.base}/?token=${'r'.repeat(40)}#/`)
    await page.waitForTimeout(1200)
    await page.evaluate(() => { const b = document.createElement('button'); b.dataset['settingsOpen'] = 'integrations'; document.body.append(b); b.click(); b.remove() })
    await poll(() => page.locator('[data-rs-relay]').textContent()).toContain(r.origin)
    await page.locator('[data-rs-new-name]').fill('Docs site')
    await page.locator('[data-rs-new-origins]').fill('https://docs.example.com, http://localhost:4000')
    await page.locator('[data-rs-new-mode]').selectOption('standard')
    await page.locator('[data-rs-create]').click()
    await poll(() => page.locator('[data-ig-result="recsdk"]').textContent()).toContain('Created')
    const item = page.locator('[data-rs-app]').filter({ has: page.locator('[data-rs-name]', { hasText: 'Docs site' }) })
    await item.locator('summary').click()
    const id = (await item.getAttribute('data-rs-app'))!
    expect(id).toMatch(/^frapp_/)
    expect(await item.locator('[data-rs-origins]').inputValue()).toBe('https://docs.example.com, http://localhost:4000')
    const snippet = await item.locator('[data-rs-snippet]').inputValue()
    expect(snippet).toContain(`${r.origin}/sdk/formrec-record-sdk.js`)
    expect(snippet).toContain(`appId: '${id}'`)
    expect(snippet).toContain('configureButton')
    // Switching to Custom UI saves and rewrites the snippet in place.
    await item.locator('[data-rs-mode-select]').selectOption('custom')
    await poll(() => item.locator('[data-rs-snippet]').inputValue()).toContain('createRecorder')
    await item.locator('[data-rs-guest-count]').fill('5')
    await item.locator('[data-rs-guest-count]').blur()
    await item.locator('[data-rs-guest-seconds]').fill('300')
    await item.locator('[data-rs-guest-seconds]').blur()
    await poll(async () => (await r.app.owner('/api/integrations/recsdk')).body.apps.find((a: { id: string }) => a.id === id)?.limits).toEqual({ guestCount: 5, guestSeconds: 300 })
    await item.locator('[data-rs-make-key]').click()
    await poll(() => item.locator('[data-rs-private]').textContent()).toContain('BEGIN PRIVATE KEY')
    await poll(() => item.locator('[data-rs-key]').count()).toBe(1)
    await item.locator('[data-rs-snippet-kind]').selectOption('server')
    await poll(() => item.locator('[data-rs-snippet]').inputValue()).toContain('createSign')
    // The relay got everything the form saved.
    const owner = await fetch(`${r.origin}/sdk/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://docs.example.com' }, body: JSON.stringify({ appId: id }) })
    expect(owner.status).toBe(200)
    expect((await owner.json()).limits).toMatchObject({ guestCount: 5, guestSeconds: 300 })
    await item.locator('[data-rs-remove]').click()
    await poll(() => page.locator(`[data-rs-app="${id}"]`).count()).toBe(0)
    const shift = await page.evaluate(() => (window as unknown as { __cls: number }).__cls)
    const mine = await page.evaluate(() => (window as unknown as { __mine: number }).__mine)
    process.stdout.write(`recsdk layout shift, Settings: total ${shift}, this feature ${mine}\n`)
    expect(mine).toBe(0)
    expect(shift).toBeLessThan(0.01)
    await context.close()
  }, 120_000)
})

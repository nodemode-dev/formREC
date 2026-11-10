/**
 * Bug report mode end to end across features (item 34, Loom R2-37): the extension's own page hook (extension/lib/
 * bugreport.js, run in a real Chromium page) captures console messages, uncaught errors, rejections and failed requests;
 * the extension's report helpers build the report; the paired browser saves it through its scoped route; the owner's
 * route serves it; the ai feature's bug report drafts, agent prompt and material carry it; and the integrations
 * feature's Jira call (ai's "apply" of the Jira updates) sends it in the work item. Nothing here hand-writes the shapes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { scopeOf } from '../src/features/extension/scope.js'
import { BugReportSchema, redactUrl as serverRedact } from '../src/features/extension/bugreport.js'

const ext = (await import('../extension/lib/bugreport.js' as string)) as {
  pageHook: (channel: string) => void
  pageUnhook: (channel: string) => void
  deviceInfo: () => Record<string, unknown>
  emptyReport: (startedAt: number, device: unknown, page: unknown) => any
  addEntries: (report: any, raws: unknown[]) => any
  fitReport: (report: any, maxBytes?: number) => any
  normaliseEntry: (raw: unknown, startedAt: number) => any
  redactUrl: (url: string) => string
  LIMITS: { console: number }
}

const TOKEN = 'b'.repeat(40)
let app: App
let base: string
let browser: Browser
let fake: Fake

async function call(p: string, token: string | undefined, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
  if (token) headers.Authorization = `Bearer ${token}`
  if (typeof init.body === 'string') headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${p}`, { ...init, headers })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* not JSON */ }
  return { status: res.status, body }
}

async function pair(): Promise<string> {
  const code = await call('/api/extension/code', TOKEN, { method: 'POST' })
  const paired = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: code.body.pairing, name: 'Bug Chrome', browser: 'chrome' }) })
  return paired.body.token as string
}

/** A take recorded through the extension's routes (as lib/record.js does), so this browser owns its recording. */
async function take(token: string, title: string): Promise<string> {
  const s = await call('/api/extension/x/sessions', token, { method: 'POST', body: JSON.stringify({ title, mode: 'screen' }) })
  const id = s.body.id as string
  await call(`/api/extension/x/sessions/${id}/control`, token, { method: 'POST', body: JSON.stringify({ action: 'start' }) })
  const now = (await call(`/api/extension/x/sessions/${id}`, token)).body.now as number
  const track = await call(`/api/extension/x/sessions/${id}/tracks`, token, { method: 'POST', body: JSON.stringify({ kind: 'screen', mime: 'video/webm', startedAt: now }) })
  await fetch(`${base}/api/extension/x/sessions/${id}/tracks/${track.body.id}/chunks?seq=0`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm bytes')]),
  })
  await call(`/api/extension/x/sessions/${id}/tracks/${track.body.id}/end`, token, { method: 'POST', body: JSON.stringify({ durationMs: 8000 }) })
  await call(`/api/extension/x/sessions/${id}/control`, token, { method: 'POST', body: JSON.stringify({ action: 'stop' }) })
  const saved = await call(`/api/extension/x/sessions/${id}/save`, token, { method: 'POST', body: JSON.stringify({ title, durationMs: 8000 }) })
  expect(saved.status).toBe(200)
  return saved.body.id as string
}

/** Run the extension's page hook in a real page, make it fail in every way, and return what it reported. */
async function captured(): Promise<{ entries: unknown[]; device: Record<string, unknown>; startedAt: number }> {
  const page = await browser.newPage()
  await page.route('https://shop.example/**', (route) => {
    const u = route.request().url()
    if (u.endsWith('/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Shop</title><h1>Checkout</h1>' })
    if (u.includes('/api/cart')) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' })
    if (u.includes('/api/xhr')) return route.fulfill({ status: 404, body: 'missing' })
    if (u.includes('/api/ok')) return route.fulfill({ status: 200, body: 'fine' })
    return route.abort()
  })
  await page.goto('https://shop.example/')
  const channel = 'formrec-bug-test'
  await page.evaluate(`(() => { window.__got = []; document.addEventListener(${JSON.stringify(channel)}, (e) => window.__got.push(JSON.parse(e.detail))) })()`)
  const startedAt = await page.evaluate(() => Date.now())
  await page.evaluate(`(${ext.pageHook.toString()})(${JSON.stringify(channel)})`)
  await page.evaluate(`(async () => {
    console.error('Checkout failed', { code: 42 })
    console.warn('Slow cart')
    console.log('just a log')
    await fetch('/api/cart?id=7&token=s3cret').catch(() => {})
    await fetch('/api/ok').catch(() => {})
    await fetch('https://down.example/api/blocked').catch(() => {})
    await new Promise((r) => { const x = new XMLHttpRequest(); x.open('GET', '/api/xhr'); x.addEventListener('loadend', r); x.send() })
    setTimeout(() => { throw new TypeError('total is undefined') }, 0)
    Promise.reject(new Error('payment refused'))
    const img = document.createElement('img'); img.src = 'https://down.example/logo.png'; document.body.append(img)
    // The picture fails when its host does not resolve, which can take longer than a moment on a loaded machine or
    // behind a proxy: wait for its error (up to 5 s) rather than a fixed 400 ms.
    await new Promise((r) => { img.addEventListener('error', r, { once: true }); setTimeout(r, 5000) })
    await new Promise((r) => setTimeout(r, 200))
  })()`)
  const entries = (await page.evaluate('window.__got')) as unknown[]
  const device = (await page.evaluate(`(${ext.deviceInfo.toString()})()`)) as Record<string, unknown>
  // Turned off at the end of the take: nothing more is reported.
  await page.evaluate(`(${ext.pageUnhook.toString()})(${JSON.stringify(channel)})`)
  await page.evaluate(`console.error('after the take')`)
  const after = (await page.evaluate('window.__got')) as { text?: string }[]
  expect(after.some((e) => e.text === 'after the take'), JSON.stringify(after)).toBe(false)
  await page.close()
  return { entries, device, startedAt }
}

beforeAll(async () => {
  fake = await fakeServices()
  app = createApp({ dataDir: await tempDir('formrec-bug-'), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await call('/api/ai/settings', TOKEN, { method: 'PUT', body: JSON.stringify({ auto: [], provider: 'local' }) })
  browser = await chromium.launch()
}, 120_000)
afterAll(async () => {
  await browser?.close()
  await app?.close()
  await fake?.close()
})

describe('bug report mode (item 34)', () => {
  it('captures the tab, saves through the extension route, and reaches ai and integrations', async () => {
    const token = await pair()
    const id = await take(token, 'Checkout breaks')
    const got = await captured()
    const levels = got.entries.map((e: any) => `${e.kind}:${e.level ?? e.via ?? ''}`)
    expect(levels).toEqual(expect.arrayContaining(['console:error', 'console:warn', 'console:log', 'network:fetch', 'network:xhr', 'network:resource', 'navigation:']))

    // The service worker's part: device and page, the entries, the size check (lib/bugreport.js).
    const page = { url: ext.redactUrl(String(got.device.url)), title: String(got.device.title) }
    delete got.device.url
    delete got.device.title
    const report = ext.fitReport(ext.addEntries(ext.emptyReport(got.startedAt, got.device, page), got.entries))
    expect(report.network.map((n: any) => n.status).sort()).toEqual([0, 0, 404, 500])
    expect(report.network.find((n: any) => n.status === 500).url).toBe('https://shop.example/api/cart?id=7&token=redacted')
    expect(report.console.some((c: any) => c.source === 'exception' && c.text.includes('total is undefined'))).toBe(true)
    expect(report.console.some((c: any) => c.source === 'rejection' && c.text.includes('payment refused'))).toBe(true)

    // Saved by the browser that recorded it, through its scoped route only.
    const saved = await call(`/api/extension/x/recordings/${id}/bugreport`, token, { method: 'POST', body: JSON.stringify(report) })
    expect(saved.status).toBe(201)
    expect(saved.body).toMatchObject({ saved: true, failed: 4 })
    expect(saved.body.errors).toBeGreaterThanOrEqual(3)
    const owner = await call(`/api/extension/recordings/${id}/bugreport`, TOKEN)
    expect(owner.status).toBe(200)
    expect(owner.body.bugReport.browser.name).toBe('Bug Chrome')
    expect(owner.body.bugReport.device.userAgent).toContain('Chrome')
    expect(owner.body.bugReport.page.url).toBe('https://shop.example/')

    // ai: the Jira bug draft, the agent prompt and the material carry the console and the failed requests.
    const made = await call(`/api/ai/recordings/${id}/generate`, TOKEN, { method: 'POST', body: JSON.stringify({ kinds: ['issue-jira', 'issue-github', 'agent-prompt'] }) })
    expect(made.status).toBe(200)
    const jira = made.body.outputs['issue-jira'].text as string
    expect(jira).toContain('**Console errors**')
    expect(jira).toContain('Checkout failed')
    expect(jira).toContain('] Uncaught TypeError: total is undefined')
    expect(jira).toContain('] Unhandled rejection: Error: payment refused')
    expect(jira).toContain('GET https://shop.example/api/cart?id=7&token=redacted: 500')
    expect(jira).toContain('**Environment**')
    expect(jira).not.toContain('s3cret')
    expect(made.body.outputs['agent-prompt'].text).toContain('## Console and network (captured by the browser extension)')
    const material = await call(`/api/ai/material/${id}?kind=issue-linear`, TOKEN)
    expect(material.body.material).toContain('Bug report (captured by the browser extension')

    // integrations: applying ai's Jira updates creates work items whose body carries the bug report.
    await call(`/api/ai/recordings/${id}/outputs/jira-updates`, TOKEN, { method: 'PUT', body: JSON.stringify({ text: 'Suggested Jira updates:\n- Create or update an item: Fix the checkout total (said at 0:03, Checkout)' }) })
    await call('/api/integrations/services/jira', TOKEN, { method: 'PUT', body: JSON.stringify({ site: fake.base, email: 'me@example.com', token: 'jira-token-1234', project: 'APP' }) })
    fake.on('POST /rest/api/3/issue', { status: 201, json: { id: '1', key: 'APP-9' } })
    const applied = await call(`/api/ai/recordings/${id}/apply`, TOKEN, { method: 'POST', body: JSON.stringify({ kind: 'jira-updates' }) })
    expect(applied.status).toBe(200)
    expect(applied.body.created).toEqual([{ title: 'Fix the checkout total', id: 'APP-9', url: `${fake.base}/browse/APP-9` }])
    const sent = fake.seen.filter((s) => s.path === '/rest/api/3/issue').at(-1)!
    const fields = (sent.json as any).fields
    expect(fields.summary).toBe('Fix the checkout total')
    expect(JSON.stringify(fields.description)).toContain('Checkout failed')
    expect(JSON.stringify(fields.description)).toContain('api/cart')
  }, 60_000)

  it('lets only the browser that recorded a take attach its report, and only in the bounded shape', async () => {
    const mine = await pair()
    const other = await pair()
    const id = await take(mine, 'Mine')
    const report = ext.emptyReport(Date.now(), { userAgent: 'x' }, { url: 'https://a.example/?password=hunter2' })
    expect((await call(`/api/extension/x/recordings/${id}/bugreport`, other, { method: 'POST', body: JSON.stringify(report) })).status).toBe(403)
    const studio = await call('/api/sessions', TOKEN, { method: 'POST', body: JSON.stringify({ title: 'Studio', mode: 'camera' }) })
    expect((await call(`/api/extension/x/recordings/${studio.body.id}/bugreport`, mine, { method: 'POST', body: JSON.stringify(report) })).status).toBe(403)
    expect((await call(`/api/extension/x/recordings/${id}/bugreport`, mine, { method: 'POST', body: JSON.stringify({ ...report, console: 'not a list' }) })).status).toBe(400)
    expect((await call(`/api/extension/x/recordings/${id}/bugreport`, mine, { method: 'GET' })).status).toBe(403)
    expect((await call(`/api/extension/x/recordings/${id}/bugreport`, mine, { method: 'POST', body: JSON.stringify(report) })).status).toBe(201)
    // The server redacts again: a report that skipped the extension's redaction keeps no secret.
    expect((await call(`/api/extension/recordings/${id}/bugreport`, TOKEN)).body.bugReport.page.url).toBe('https://a.example/?password=redacted')
    // The owner route needs the main token; the extension token cannot read it.
    expect((await call(`/api/extension/recordings/${id}/bugreport`, mine)).status).toBe(401)
    expect((await call(`/api/extension/recordings/${id}/bugreport`, TOKEN, { method: 'DELETE' })).body).toEqual({ removed: true })
    expect((await call(`/api/extension/recordings/${id}/bugreport`, TOKEN)).body).toEqual({ bugReport: null })
  })

  it('maps the route, normalises and bounds entries', () => {
    expect(scopeOf('POST', ['recordings', 'r1', 'bugreport'])).toEqual({ kind: 'bugreport', recording: 'r1' })
    expect(scopeOf('GET', ['recordings', 'r1', 'bugreport']).kind).toBe('refused')
    expect(ext.normaliseEntry({ kind: 'network', t: 1500, via: 'fetch', url: 'https://x/', status: 200 }, 1000)).toBeNull()
    expect(ext.normaliseEntry({ kind: 'console', t: 500, level: 'nope', text: 'x' }, 1000)).toMatchObject({ list: 'console', entry: { atMs: 0, level: 'log' } })
    expect(ext.redactUrl('https://u:p@x.example/a?api_key=1&q=shoes#token=abc')).toBe('https://x.example/a?api_key=redacted&q=shoes#redacted')
    expect(serverRedact('https://x.example/?sig=1&page=2')).toBe('https://x.example/?sig=redacted&page=2')
    const big = ext.emptyReport(0, {}, {})
    ext.addEntries(big, Array.from({ length: ext.LIMITS.console + 5 }, (_, i) => ({ kind: 'console', t: i, level: i % 2 ? 'log' : 'error', text: 'y'.repeat(1500), stack: 's'.repeat(1500) })))
    expect(big.console).toHaveLength(ext.LIMITS.console)
    expect(big.truncated).toBe(true)
    const fitted = ext.fitReport(big, 400_000)
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(400_000)
    // Log lines go before errors; stacks go first of all.
    expect(fitted.console.filter((c: any) => c.level === 'log')).toHaveLength(0)
    expect(fitted.console.length).toBeGreaterThan(0)
    expect(fitted.console.some((c: any) => c.stack)).toBe(false)
    expect(BugReportSchema.safeParse(fitted).success).toBe(true)
  })
})

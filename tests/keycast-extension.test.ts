/**
 * Keystrokes from the browser extension, at the seams that can be run here (crosses extension and keycast).
 *
 * 1. The injected function itself (extension/lib/keycast.js keyHook) runs in real Chromium, as chrome.scripting.executeScript
 *    would run it (its source, in a page), with real key presses from Playwright and a stand-in for chrome.runtime.sendMessage.
 *    It reports modifier combinations and named keys, and nothing for plain characters, password fields, secret
 *    autocompletes, held keys, input-method composition or AltGr.
 * 2. The paired browser's scoped route stores them for a recording that browser made, drops anything that is not a shortcut
 *    or a named key even from a misbehaving browser, and refuses a recording another browser made.
 *
 * Not run here: the extension loaded in a real Chrome (chrome.scripting.executeScript, storage.session, the service worker
 * waking between batches). tests/extension-capture-e2e.test.ts runs the extension's tab capture; keys are not part of it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from 'playwright'
import { createApp, type App } from '../src/app.js'
import { scopeOf } from '../src/features/extension/scope.js'
import { readKeys } from '../src/features/keycast/store.js'
import { tempDir } from './helpers.js'

const ext = (await import('../extension/lib/keycast.js' as string)) as {
  keyHook: (channel: string) => void
  keyUnhook: (channel: string) => void
  normaliseKeys: (raws: unknown[], startedAt: number) => { atMs: number; label: string }[]
  addKeys: (keys: unknown[], raws: unknown[], startedAt: number) => { atMs: number; label: string }[]
  KEY_LIMITS: { keys: number }
}

const TOKEN = 'e'.repeat(40)
let browser: Browser
let app: App
let base: string

const PAGE = `<!doctype html><meta charset="utf-8"><title>Keys</title>
<input id="text" aria-label="text">
<input id="pass" type="password" aria-label="pass">
<input id="otp" autocomplete="one-time-code" aria-label="otp">
<input id="card" autocomplete="cc-number" aria-label="card">`

async function hooked(channel: string): Promise<Page> {
  const page = await browser.newPage()
  await page.addInitScript(() => {
    const w = window as unknown as { __sent: { type: string; channel: string; keys: { t: number; label: string }[] }[]; chrome: unknown }
    w.__sent = []
    w.chrome = { runtime: { sendMessage: (m: never) => { w.__sent.push(m); return Promise.resolve() } } }
  })
  await page.route('https://keys.example/', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
  await page.goto('https://keys.example/')
  await page.evaluate(`(${ext.keyHook.toString()})(${JSON.stringify(channel)})`)
  return page
}

const labels = async (page: Page): Promise<string[]> => {
  await page.waitForTimeout(700)
  return page.evaluate(() => (window as unknown as { __sent: { keys: { label: string }[] }[] }).__sent.flatMap((m) => m.keys.map((k) => k.label)))
}

describe('the injected key hook, in real Chromium', () => {
  beforeAll(async () => { browser = await chromium.launch() })

  it('reports shortcuts and named keys, and never a plain character', async () => {
    const page = await hooked('c1')
    await page.focus('#text')
    await page.keyboard.type('hunter2 and more')
    await page.keyboard.press('Control+K')
    await page.keyboard.press('Tab')
    // Tab moved focus into the password field; keys there are not seen, so go back to the ordinary field.
    await page.focus('#text')
    await page.keyboard.press('Shift+Tab')
    await page.focus('#text')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Control+Shift+P')
    await page.keyboard.press('Alt+A')
    await page.keyboard.press('Meta+Slash')
    await page.keyboard.press('Shift+A')
    await page.keyboard.press('Shift+7')
    await page.keyboard.press('Space')
    await page.keyboard.press('F2')
    await page.keyboard.press('Backspace')
    expect(await labels(page)).toEqual(['Ctrl+K', 'Tab', 'Shift+Tab', 'Enter', 'Esc', 'Down', 'Ctrl+Shift+P', 'Alt+A', 'Meta+/', 'F2', 'Backspace'])
    await page.close()
  })

  it('carries none of the typed text, and sends the shape the service worker expects', async () => {
    const page = await hooked('c2')
    await page.focus('#text')
    await page.keyboard.type('correct horse battery staple')
    await page.keyboard.press('Control+C')
    await page.waitForTimeout(700)
    const sent = await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent)
    const text = JSON.stringify(sent)
    for (const word of ['correct', 'horse', 'battery', 'staple']) expect(text).not.toContain(word)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'formrec-keys', channel: 'c2', keys: [{ label: 'Ctrl+C' }] })
    const t = (sent[0] as { keys: { t: number }[] }).keys[0]!.t
    expect(Math.abs(t - Date.now())).toBeLessThan(10_000)
    await page.close()
  })

  it('sees nothing in a password field or a field that expects a secret', async () => {
    const page = await hooked('c3')
    for (const field of ['#pass', '#otp', '#card']) {
      await page.focus(field)
      await page.keyboard.type('topsecret')
      await page.keyboard.press('Control+A')
      await page.keyboard.press('Backspace')
      await page.keyboard.press('Enter')
      await page.keyboard.press('Tab')
    }
    expect(await labels(page)).toEqual([])
    // Back in an ordinary field the same keys count again.
    await page.focus('#text')
    await page.keyboard.press('Control+A')
    expect(await labels(page)).toEqual(['Ctrl+A'])
    await page.close()
  })

  it('ignores held keys, input-method composition and AltGr characters', async () => {
    const page = await hooked('c4')
    await page.focus('#text')
    await page.evaluate(() => {
      const send = (init: KeyboardEventInit): void => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, composed: true, cancelable: true, ...init })) }
      send({ key: 'Tab', code: 'Tab', repeat: true })
      send({ key: 'Enter', code: 'Enter', isComposing: true })
      send({ key: 'Process', code: 'KeyA' })
      send({ key: '@', code: 'KeyQ', ctrlKey: true, altKey: true })
      send({ key: 'å', code: 'KeyA', altKey: true })
      send({ key: 'Control', code: 'ControlLeft', ctrlKey: true })
      send({ key: 'Enter', code: 'Enter' })
    })
    // Option+a on a Mac types "å": the label comes from the physical key, so the character never appears.
    expect(await labels(page)).toEqual(['Alt+A', 'Enter'])
    await page.close()
  })

  it('stops when the take ends', async () => {
    const page = await hooked('c5')
    await page.focus('#text')
    await page.keyboard.press('Enter')
    await page.evaluate(`(${ext.keyUnhook.toString()})("c5")`)
    await page.keyboard.press('Escape')
    expect(await labels(page)).toEqual(['Enter'])
    await page.close()
  })

  it('is hooked once per channel even when the page reloads the script', async () => {
    const page = await hooked('c6')
    await page.evaluate(`(${ext.keyHook.toString()})("c6")`)
    await page.focus('#text')
    await page.keyboard.press('Enter')
    expect(await labels(page)).toEqual(['Enter'])
    await page.close()
  })

  afterAll(async () => { await browser?.close() })
})

describe('placing a batch on the take\'s timeline', () => {
  it('turns times into milliseconds from the start, drops bad entries and keeps the cap', () => {
    const got = ext.normaliseKeys([{ t: 5500, label: 'Ctrl+K' }, { t: 4000, label: 'Tab' }, { label: 'x' }, null, { t: 6000, label: '' }, { t: 7000, label: 'Enter'.repeat(30) }], 5000)
    expect(got).toEqual([{ atMs: 500, label: 'Ctrl+K' }, { atMs: 0, label: 'Tab' }, { atMs: 2000, label: 'Enter'.repeat(30).slice(0, 40) }])
    const full = Array.from({ length: ext.KEY_LIMITS.keys }, (_, i) => ({ atMs: i, label: 'Tab' }))
    expect(ext.addKeys(full, [{ t: 9, label: 'Enter' }], 0)).toHaveLength(ext.KEY_LIMITS.keys)
  })
})

describe('the paired browser\'s route', () => {
  async function call(p: string, token: string | undefined, init: RequestInit = {}): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
    if (token) headers['Authorization'] = `Bearer ${token}`
    if (typeof init.body === 'string') headers['Content-Type'] = 'application/json'
    const res = await fetch(`${base}${p}`, { ...init, headers })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }
  async function pair(name: string): Promise<string> {
    const code = await call('/api/extension/code', TOKEN, { method: 'POST' })
    const paired = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: code.body.pairing, name, browser: 'chrome' }) })
    return paired.body.token as string
  }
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

  beforeAll(async () => {
    app = createApp({ dataDir: await tempDir('formrec-keycast-ext-'), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  }, 60_000)
  afterAll(async () => { await app?.close() })

  it('is one route for a recording, by POST, in the extension\'s scope', () => {
    expect(scopeOf('POST', ['recordings', 'abc', 'keys'])).toEqual({ kind: 'keys', recording: 'abc' })
    expect(scopeOf('GET', ['recordings', 'abc', 'keys']).kind).toBe('refused')
    expect(scopeOf('POST', ['recordings', 'abc', 'keys', 'more']).kind).toBe('refused')
    expect(scopeOf('POST', ['recordings', '../x', 'keys']).kind).toBe('refused')
  })

  it('stores a take\'s shortcuts and named keys, merged, and drops everything else a browser might send', async () => {
    const token = await pair('Keys Chrome')
    const id = await take(token, 'Tab with keys')
    const keys = [
      { atMs: 1000, label: 'Ctrl+K' }, { atMs: 2000, label: 'Tab' }, { atMs: 2300, label: 'Tab' }, { atMs: 2600, label: 'Tab' },
      { atMs: 3000, label: 'a' }, { atMs: 3100, label: 'hunter2' }, { atMs: 3200, label: 'typed 8 characters' }, { atMs: 3300, label: 'Shift+A' },
      { atMs: 3400, label: 'Space' }, { atMs: 4000, label: 'Enter' }, { atMs: -5, label: 'Esc' }, { label: 'Enter' }, 'Enter', null,
    ]
    const sent = await call(`/api/extension/x/recordings/${id}/keys`, token, { method: 'POST', body: JSON.stringify({ keys }) })
    expect(sent.status).toBe(201)
    expect(sent.body).toEqual({ saved: true, keys: 3 })
    const got = await readKeys(app.features.library, (await app.features.library.get(id))!)
    expect(got.source).toBe('extension')
    expect(got.keys).toEqual([{ atMs: 1000, label: 'Ctrl+K' }, { atMs: 2000, label: 'Tab x3' }, { atMs: 4000, label: 'Enter' }])
    const state = await call(`/api/keycast/${id}`, TOKEN)
    expect(state.body.source).toBe('extension')
    expect(JSON.stringify(state.body)).not.toContain('hunter2')
  }, 60_000)

  it('refuses a recording another browser made, an unpaired caller and an oversized list', async () => {
    const mine = await pair('Mine')
    const theirs = await pair('Theirs')
    const id = await take(mine, 'Mine alone')
    const keys = [{ atMs: 10, label: 'Enter' }]
    expect((await call(`/api/extension/x/recordings/${id}/keys`, theirs, { method: 'POST', body: JSON.stringify({ keys }) })).status).toBe(403)
    expect((await call(`/api/extension/x/recordings/${id}/keys`, undefined, { method: 'POST', body: JSON.stringify({ keys }) })).status).toBe(401)
    const big = Array.from({ length: 4001 }, (_, i) => ({ atMs: i, label: 'Enter' }))
    expect((await call(`/api/extension/x/recordings/${id}/keys`, mine, { method: 'POST', body: JSON.stringify({ keys: big }) })).status).toBe(400)
    expect((await call(`/api/extension/x/recordings/no-such-one/keys`, mine, { method: 'POST', body: JSON.stringify({ keys }) })).status).toBe(403)
    expect((await call(`/api/keycast/${id}`, TOKEN)).body.source).toBe('none')
  }, 60_000)
})

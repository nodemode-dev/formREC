/**
 * Click positions as the source of zoom suggestions for a person's recording: clicks.jsonl through the app's route and
 * through the extension's gate (its own token, only a recording its browser recorded), the files it leaves (0600, never
 * served), the fallbacks (the desktop log, the click ripples), the extension's injected script in a real page, and the
 * MCP tool.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stat, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { scopeOf } from '../src/features/extension/scope.js'
import { runtimeFor } from '../src/features/share/index.js'
import { addClick, clickCapture, clickLine, clickRelease, MAX_CLICKS } from '../extension/lib/clicks.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const TOKEN = 'k'.repeat(40)
let app: App
let base: string
let browser: Browser

const take = (id: string): Recording => ({
  formrec: 1, id, title: 'A take', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', tracks: [], pauses: [], durationMs: 60_000, chapters: [],
})

const call = async (p: string, token: string | undefined, init: RequestInit = {}): Promise<{ status: number; body: any }> => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) }
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (typeof init.body === 'string') headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${p}`, { ...init, headers })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body }
}

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir('formrec-autozoom-clicks-'), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  browser = await chromium.launch()
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await runtimeFor(app.features).stop()
  await app?.close()
})

describe('clicks.jsonl through the app', () => {
  it('keeps a take\'s clicks privately, suggests zooms centred on them and drops what is off the surface', async () => {
    const lib = app.features.library
    await lib.save(take('person-a'))
    const put = await call('/api/autozoom/person-a/clicks', TOKEN, {
      method: 'PUT',
      body: JSON.stringify({ clicks: [
        { t: 5000, x: 640, y: 360, w: 1280, h: 720, source: 'studio' },
        { t: 20_000, x: 320, y: 180, w: 1280, h: 720, source: 'studio' },
        { t: 21_000, x: 900, y: 9999, w: 1280, h: 720 },
        { t: 'soon', x: 1, y: 1 },
      ] }),
    })
    expect(put.body).toEqual({ saved: 2, dropped: 2 })
    const file = path.join(lib.folder('person-a'), 'clicks.jsonl')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const lines = (await readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ t: 5000, x: 640, y: 360, w: 1280, h: 720, button: 'left' })
    expect((await call('/api/autozoom/person-a/clicks', TOKEN)).body).toEqual({ count: 2, source: 'studio' })

    const got = await call('/api/autozoom/person-a', TOKEN)
    expect(got.body.from).toBe('clicks.jsonl')
    expect(got.body.suggestions).toHaveLength(2)
    const [first, second] = got.body.suggestions
    expect(first.x).toBeCloseTo(0.5, 3)
    expect(first.y).toBeCloseTo(0.5, 3)
    expect(first.scale).toBeCloseTo(2, 2)
    expect(second.x).toBeCloseTo(0.25, 2)
    expect(first.endMs - first.easeMs - 5000).toBeGreaterThanOrEqual(1000)
    // The file is not one the media route serves.
    expect((await call('/api/recordings/person-a/clicks.jsonl', TOKEN)).status).not.toBe(200)
    // An empty list removes it.
    expect((await call('/api/autozoom/person-a/clicks', TOKEN, { method: 'PUT', body: JSON.stringify({ clicks: [] }) })).body.saved).toBe(0)
    await expect(stat(file)).rejects.toThrow()
    expect((await call('/api/autozoom/person-a', TOKEN)).body.from).toBe('none')
  })

  it('answers badly formed and unknown requests properly', async () => {
    expect((await call('/api/autozoom/nobody', TOKEN)).status).toBe(404)
    expect((await call('/api/autozoom/nobody/clicks', TOKEN, { method: 'PUT', body: JSON.stringify({ clicks: [] }) })).status).toBe(404)
    await app.features.library.save(take('person-b'))
    expect((await call('/api/autozoom/person-b/clicks', TOKEN, { method: 'PUT', body: '{"clicks":5}' })).status).toBe(400)
    expect((await call('/api/autozoom/person-b?maxScale=9', TOKEN)).status).toBe(400)
    expect((await call('/api/autozoom/person-b', undefined)).status).toBe(401)
  })

  it('never goes above 2.5 even when asked, and honours a smaller depth', async () => {
    await app.features.library.save(take('person-c'))
    await call('/api/autozoom/person-c/clicks', TOKEN, { method: 'PUT', body: JSON.stringify({ clicks: [{ t: 4000, x: 640, y: 360, w: 1280, h: 720 }] }) })
    const deep = await call('/api/autozoom/person-c?pointScale=2.5&fill=0.9', TOKEN)
    expect(deep.body.suggestions[0].scale).toBeLessThanOrEqual(2.5)
    const shallow = await call('/api/autozoom/person-c?maxScale=1.5', TOKEN)
    expect(shallow.body.suggestions[0].scale).toBeLessThanOrEqual(1.5)
  })

  it('falls back to the desktop app\'s click log, then to the click ripples', async () => {
    const lib = app.features.library
    await lib.save(take('person-d'))
    await writeFile(path.join(lib.folder('person-d'), 'desktop-clicks.json'), JSON.stringify({
      formrec: 1, kind: 'clicks', screen: { width: 2560, height: 1440 }, origin: { x: 0, y: 0 }, clicks: [{ t: 6000, x: 1280, y: 720, button: 'left' }],
    }))
    const desktop = await call('/api/autozoom/person-d', TOKEN)
    expect(desktop.body.from).toBe('desktop')
    expect(desktop.body.suggestions[0].x).toBeCloseTo(0.5, 3)
    await lib.save(take('person-e'))
    await call('/api/annotate/person-e/items', TOKEN, { method: 'POST', body: JSON.stringify({ items: [{ kind: 'click', id: 'c1', x: 0.3, y: 0.6, startMs: 8000, endMs: 8700 }] }) })
    const ripples = await call('/api/autozoom/person-e', TOKEN)
    expect(ripples.body.from).toBe('annotate')
    expect(ripples.body.suggestions[0].x).toBeCloseTo(0.3, 2)
    expect(ripples.body.suggestions[0].y).toBeCloseTo(0.6, 2)
  })

  it('leaves alone a time the person zoomed themselves', async () => {
    await app.features.library.save(take('person-f'))
    await call('/api/autozoom/person-f/clicks', TOKEN, { method: 'PUT', body: JSON.stringify({ clicks: [{ t: 8000, x: 640, y: 360, w: 1280, h: 720 }, { t: 30_000, x: 640, y: 360, w: 1280, h: 720 }] }) })
    await call('/api/annotate/person-f/items', TOKEN, { method: 'POST', body: JSON.stringify({ items: [{ kind: 'zoom', id: 'mine', x: 0.2, y: 0.2, scale: 2, startMs: 6000, endMs: 12_000 }] }) })
    const got = await call('/api/autozoom/person-f', TOKEN)
    expect(got.body.suggestions).toHaveLength(1)
    expect(got.body.suggestions[0].startMs).toBeGreaterThan(20_000)
    expect(got.body.covered).toBe(1)
    const applied = await call('/api/autozoom/person-f', TOKEN, { method: 'POST', body: '{}' })
    expect(applied.body.applied).toHaveLength(1)
    const track = await call('/api/annotate/person-f', TOKEN)
    expect(track.body.items.map((i: any) => i.id).sort()).toEqual(['mine', applied.body.applied[0]].sort())
  })
})

describe('the extension\'s door', () => {
  const pair = async (): Promise<string> => {
    const code = await call('/api/extension/code', TOKEN, { method: 'POST' })
    const paired = await call('/api/extension/pair', undefined, { method: 'POST', body: JSON.stringify({ code: code.body.pairing, name: 'Chrome', browser: 'chrome' }) })
    return paired.body.token as string
  }
  const record = async (ext: string): Promise<string> => {
    const s = await call('/api/extension/x/sessions', ext, { method: 'POST', body: JSON.stringify({ title: 'Tab', mode: 'screen' }) })
    const id = s.body.id as string
    await call(`/api/extension/x/sessions/${id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'start' }) })
    const now = (await call(`/api/extension/x/sessions/${id}`, ext)).body.now as number
    const track = await call(`/api/extension/x/sessions/${id}/tracks`, ext, { method: 'POST', body: JSON.stringify({ kind: 'screen', mime: 'video/webm', startedAt: now }) })
    await fetch(`${base}/api/extension/x/sessions/${id}/tracks/${track.body.id}/chunks?seq=0`, { method: 'POST', headers: { Authorization: `Bearer ${ext}`, 'Content-Type': 'application/octet-stream' }, body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm')]) })
    await call(`/api/extension/x/sessions/${id}/tracks/${track.body.id}/end`, ext, { method: 'POST', body: JSON.stringify({ durationMs: 30_000 }) })
    await call(`/api/extension/x/sessions/${id}/control`, ext, { method: 'POST', body: JSON.stringify({ action: 'stop' }) })
    return (await call(`/api/extension/x/sessions/${id}/save`, ext, { method: 'POST', body: JSON.stringify({ title: 'Tab', durationMs: 30_000 }) })).body.id as string
  }

  it('scopes the clicks route to one recording and one method', () => {
    expect(scopeOf('POST', ['recordings', 'r1', 'clicks'])).toEqual({ kind: 'clicks', recording: 'r1' })
    expect(scopeOf('GET', ['recordings', 'r1', 'clicks']).kind).toBe('refused')
    expect(scopeOf('POST', ['recordings', 'r1', 'clicks', 'x']).kind).toBe('refused')
  })

  it('takes the clicks of a recording its browser recorded, marked as the extension\'s, and refuses another browser', async () => {
    const ext = await pair()
    const other = await pair()
    const rid = await record(ext)
    const clicks = [{ t: 4000, x: 320, y: 200, w: 800, h: 600, button: 'left', source: 'studio' }, { t: 9000, x: 700, y: 300, w: 800, h: 600 }]
    expect((await call(`/api/extension/x/recordings/${rid}/clicks`, other, { method: 'POST', body: JSON.stringify({ clicks }) })).status).toBe(403)
    expect((await call(`/api/extension/x/recordings/${rid}/clicks`, TOKEN, { method: 'POST', body: JSON.stringify({ clicks }) })).status).toBe(401)
    const sent = await call(`/api/extension/x/recordings/${rid}/clicks`, ext, { method: 'POST', body: JSON.stringify({ clicks }) })
    expect(sent.status).toBe(201)
    expect(sent.body.saved).toBe(2)
    const stored = (await readFile(path.join(app.features.library.folder(rid), 'clicks.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    expect(stored.map((c) => c.source)).toEqual(['extension', 'extension'])
    const got = await call(`/api/autozoom/${rid}`, TOKEN)
    expect(got.body.from).toBe('clicks.jsonl')
    expect(got.body.suggestions[0].x).toBeCloseTo(320 / 800, 2)
    expect(got.body.suggestions[0].y).toBeCloseTo(200 / 600, 2)
    expect((await call(`/api/extension/x/recordings/${rid}/clicks`, ext, { method: 'POST', body: '{"clicks":"no"}' })).status).toBe(400)
  })
})

describe('the extension\'s injected script, in a real page', () => {
  it('reports each press with its place, page size and button, and stops on release', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
    await page.setContent('<body style="margin:0"><div style="width:800px;height:600px"></div></body>')
    await page.evaluate(() => {
      const w = window as unknown as { __sent: unknown[]; chrome: unknown }
      w.__sent = []
      w.chrome = { runtime: { sendMessage: (m: unknown) => { w.__sent.push(m) } } }
    })
    await page.evaluate(clickCapture, 'chan-1')
    await page.evaluate(clickCapture, 'chan-1')
    await page.mouse.click(120, 340)
    await page.mouse.click(700, 50, { button: 'right' })
    const sent = await page.evaluate(() => (window as unknown as { __sent: any[] }).__sent)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ type: 'formrec-click', channel: 'chan-1', x: 120, y: 340, w: 800, h: 600, button: 0 })
    expect(sent[1]).toMatchObject({ x: 700, y: 50, button: 2 })
    const line = clickLine(sent[1], sent[1].t - 4000)
    expect(line).toEqual({ t: 4000, x: 700, y: 50, w: 800, h: 600, button: 'right', source: 'extension' })
    await page.evaluate(clickRelease, 'chan-1')
    await page.mouse.click(10, 10)
    expect(await page.evaluate(() => (window as unknown as { __sent: unknown[] }).__sent.length)).toBe(2)
    await page.close()
  })

  it('refuses reports that are not clicks on the page and caps the list', () => {
    expect(clickLine({ t: 10, x: 1, y: 1, w: 0, h: 5 }, 0)).toBeNull()
    expect(clickLine({ t: 10, x: 900, y: 1, w: 800, h: 600 }, 0)).toBeNull()
    expect(clickLine({ t: 5, x: 1, y: 1, w: 800, h: 600 }, 100)).toBeNull()
    expect(clickLine('click', 0)).toBeNull()
    const full = Array.from({ length: MAX_CLICKS }, () => ({}))
    expect(addClick(full, { t: 1 })).toBe(full)
  })
})

describe('formrec_auto_zoom', () => {
  it('lists with dryRun, applies, and is idempotent', async () => {
    const lib = app.features.library
    await lib.save(take('person-g'))
    await call('/api/autozoom/person-g/clicks', TOKEN, { method: 'PUT', body: JSON.stringify({ clicks: [{ t: 7000, x: 400, y: 300, w: 800, h: 600 }] }) })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library: lib }, '0.1.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tool = (await client.listTools()).tools.find((t) => t.name === 'formrec_auto_zoom')
    expect(tool?.title).toBeTruthy()
    expect(tool?.annotations).toMatchObject({ openWorldHint: false, destructiveHint: false })
    const text = (r: unknown): any => JSON.parse((r as { content: { text: string }[] }).content[0]!.text)
    const dry = text(await client.callTool({ name: 'formrec_auto_zoom', arguments: { id: 'person-g', dryRun: true } }))
    expect(dry.suggestions).toHaveLength(1)
    expect(dry.suggestions[0].applied).toBe(false)
    expect((await call('/api/annotate/person-g', TOKEN)).body.items).toHaveLength(0)
    const done = text(await client.callTool({ name: 'formrec_auto_zoom', arguments: { id: 'person-g' } }))
    expect(done.applied).toHaveLength(1)
    expect((await call('/api/annotate/person-g', TOKEN)).body.items.filter((i: any) => i.kind === 'zoom')).toHaveLength(1)
    expect(text(await client.callTool({ name: 'formrec_auto_zoom', arguments: { id: 'person-g' } })).applied).toEqual([])
    const missing = await client.callTool({ name: 'formrec_auto_zoom', arguments: { id: 'nobody' } }) as { isError?: boolean }
    expect(missing.isError).toBe(true)
  })
})

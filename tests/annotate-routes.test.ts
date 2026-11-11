/** The annotate routes on the loopback server (temp data folder, port 0) and the MCP tools an agent uses. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { addItems, readTrack } from '../src/features/annotate/track.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)
let app: App
let base: string
let library: Library

function sample(id: string): Recording {
  return {
    formrec: 1, id, title: 'Tour', summary: '', source: 'agent', createdAt: '2026-11-09T00:00:00.000Z', video: 'video.webm', durationMs: 10_000,
    chapters: [{ stepId: 'a', title: 'A', say: '', startMs: 0, endMs: 10_000, code: [] }],
  } as Recording
}

beforeAll(async () => {
  const dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  library = app.features.library
  await library.save(sample('tour'))
})
afterAll(async () => { await app?.close() })

async function call(p: string, method = 'GET', body?: unknown, token = TOKEN): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: unknown = text
  try { parsed = JSON.parse(text) } catch { /* a text reply */ }
  return { status: res.status, body: parsed }
}

describe('annotate routes', () => {
  it('needs the token and a real recording', async () => {
    expect((await call('/api/annotate/tour', 'GET', undefined, 'x'.repeat(40))).status).toBe(401)
    expect((await call('/api/annotate/nope')).status).toBe(404)
    expect((await call('/api/annotate/..%2Fx')).status).toBe(400)
    expect((await call('/api/annotate/tour/what')).status).toBe(404)
  })

  it('starts empty, adds, replaces by id, removes, and keeps the file private', async () => {
    expect((await call('/api/annotate/tour')).body).toEqual({ formrec: 1, kind: 'annotate', items: [] })
    const added = await call('/api/annotate/tour/items', 'POST', { items: [
      { kind: 'text', x: 0.1, y: 0.1, text: 'Click Save', color: '#ffffff', startMs: 1000, endMs: 4000 },
      { id: 'blur-1', kind: 'blur', x: 0.5, y: 0.5, w: 0.2, h: 0.1, startMs: 0, endMs: 10_000 },
    ] })
    expect(added.status).toBe(200)
    expect(added.body.added).toHaveLength(2)
    expect(added.body.added[0]).toMatch(/^text-[0-9a-f]{8}$/)
    const moved = await call('/api/annotate/tour/items', 'POST', { items: [{ id: 'blur-1', kind: 'blur', x: 0.6, y: 0.5, w: 0.2, h: 0.1, startMs: 0, endMs: 10_000 }] })
    expect(moved.body.track.items.filter((i: { id: string }) => i.id === 'blur-1')).toEqual([expect.objectContaining({ x: 0.6 })])
    const file = path.join(library.folder('tour'), 'annotate.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await call('/api/annotate/tour/items/blur-1', 'DELETE')).body.items).toHaveLength(1)
    expect((await call('/api/annotate/tour/items/blur-1', 'DELETE')).status).toBe(404)
  })

  it('refuses bad items with the reason, and never half-writes', async () => {
    const before = (await call('/api/annotate/tour')).body.items.length
    const bad = await call('/api/annotate/tour/items', 'POST', { items: [
      { kind: 'box', x: 0.1, y: 0.1, w: 0.2, h: 0.2, color: '#fff', startMs: 0, endMs: 10 },
    ] })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/colour/)
    expect((await call('/api/annotate/tour/items', 'POST', { nope: 1 })).status).toBe(400)
    expect((await call('/api/annotate/tour', 'PUT', { formrec: 1, kind: 'annotate', items: [{ id: 'x', kind: 'zoom', x: 0, y: 0, scale: 2, startMs: 5, endMs: 1 }] })).status).toBe(400)
    expect((await call('/api/annotate/tour')).body.items).toHaveLength(before)
  })

  it('replaces the whole track (the editor\'s save) and sorts it by time', async () => {
    const put = await call('/api/annotate/tour', 'PUT', { formrec: 1, kind: 'annotate', items: [
      { id: 'late', kind: 'confetti', startMs: 5000, endMs: 7000 },
      { id: 'early', kind: 'click', x: 0.4, y: 0.4, startMs: 1000, endMs: 1700 },
    ] })
    expect(put.status).toBe(200)
    expect(put.body.items.map((i: { id: string }) => i.id)).toEqual(['early', 'late'])
    expect(put.body.updatedAt).toMatch(/^\d{4}-/)
  })

  it('imports the desktop agent\'s click log with zooms on the click areas, and auto-zooms', async () => {
    await call('/api/annotate/tour', 'PUT', { formrec: 1, kind: 'annotate', items: [] })
    const log = { formrec: 1, kind: 'clicks', screen: { width: 1000, height: 500 }, clicks: [{ t: 1000, x: 200, y: 100 }, { t: 1800, x: 220, y: 110 }, { t: 7000, x: 900, y: 450 }, { t: 7100, x: 5000, y: 0 }] }
    const res = await call('/api/annotate/tour/clicks?zoom=1', 'POST', log)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ clicks: 3, zooms: 2 })
    expect((await call('/api/annotate/tour/clicks', 'POST', { ...log, kind: 'taps' })).status).toBe(400)
    // Running auto-zoom again adds nothing: those clicks are inside zooms already.
    expect((await call('/api/annotate/tour/auto-zoom', 'POST', {})).body.zooms).toBe(0)
  })

  it('gives the edit feature the FFmpeg graph for the track', async () => {
    const res = await fetch(`${base}/api/annotate/tour/filter?width=1280&height=720`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    const text = await res.text()
    expect(text).toContain('zoompan=')
    expect(text).toContain('[0:v]scale=1280:720')
    expect((await call('/api/annotate/tour/filter?width=1&height=720')).status).toBe(400)
  })

  it('keeps two writers\' items when they add at the same time', async () => {
    await call('/api/annotate/tour', 'PUT', { formrec: 1, kind: 'annotate', items: [] })
    const many = Array.from({ length: 12 }, (_, n) => addItems(library, 'tour', [{ id: `c-${n}`, kind: 'click', x: 0.5, y: 0.5, startMs: n * 100, endMs: n * 100 + 700 }]))
    await Promise.all(many)
    expect((await readTrack(library, 'tour')).items).toHaveLength(12)
  })
})

type Text = { content: { type: string; text: string }[]; isError?: boolean }
const text = (r: unknown): string => (r as Text).content[0]?.text ?? ''

describe('annotate MCP tools', () => {
  it('lets an agent read, add a callout and a blur box, auto-zoom and remove', async () => {
    const lib = new Library(await tempDir())
    await lib.save(sample('demo-take'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library: lib }, '0.1.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const { tools } = await client.listTools()
    const mine = tools.filter((t) => t.name.startsWith('formrec_annotat'))
    expect(mine.map((t) => t.name).sort()).toEqual(['formrec_annotate', 'formrec_annotate_auto_zoom', 'formrec_annotate_remove', 'formrec_annotations'])
    expect(mine.find((t) => t.name === 'formrec_annotations')?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false })
    expect(mine.find((t) => t.name === 'formrec_annotate_remove')?.annotations).toMatchObject({ destructiveHint: true })
    for (const t of mine) expect(t.title).toBeTruthy()

    const callout = JSON.parse(text(await client.callTool({ name: 'formrec_annotate', arguments: { id: 'demo-take', kind: 'text', at: 1.5, for: 3, x: 0.1, y: 0.8, text: 'Here is the button' } })))
    expect(callout.added).toMatchObject({ kind: 'text', startMs: 1500, endMs: 4500, text: 'Here is the button' })
    const blur = JSON.parse(text(await client.callTool({ name: 'formrec_annotate', arguments: { id: 'demo-take', kind: 'blur', at: 0, for: 10, x: 0.7, y: 0.05, w: 0.25, h: 0.08 } })))
    expect(blur.added).toMatchObject({ kind: 'blur', w: 0.25 })
    const noText = await client.callTool({ name: 'formrec_annotate', arguments: { id: 'demo-take', kind: 'text', at: 1, x: 0, y: 0 } }) as Text
    expect(noText.isError).toBe(true)
    const offPicture = await client.callTool({ name: 'formrec_annotate', arguments: { id: 'demo-take', kind: 'box', at: 1, x: 0.9, y: 0.9, w: 0.5, h: 0.5 } }) as Text
    expect(offPicture.isError).toBe(true)
    await client.callTool({ name: 'formrec_annotate', arguments: { id: 'demo-take', kind: 'zoom', at: 2, for: 2, x: 0.5, y: 0.5, scale: 3 } })

    const read = JSON.parse(text(await client.callTool({ name: 'formrec_annotations', arguments: { id: 'demo-take' } })))
    expect(read.counts).toMatchObject({ text: 1, blur: 1, zoom: 1, box: 0 })
    const removed = JSON.parse(text(await client.callTool({ name: 'formrec_annotate_remove', arguments: { id: 'demo-take', items: [callout.added.id] } })))
    expect(removed.removed).toBe(1)
    const missing = await client.callTool({ name: 'formrec_annotations', arguments: { id: 'missing-one' } }) as Text
    expect(missing.isError).toBe(true)
    expect(JSON.parse(text(await client.callTool({ name: 'formrec_annotate_auto_zoom', arguments: { id: 'demo-take' } }))).zooms).toBe(0)
  })
})

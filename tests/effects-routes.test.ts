/** The effects routes on the loopback server and the MCP tools, against a temporary data folder. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { EffectsSchema } from '../src/features/effects/schema.js'
import { toPatch } from '../src/features/effects/index.js'
import { tempDir } from './helpers.js'

const TOKEN = 'f'.repeat(40)
let app: App
let base: string
let dataDir: string

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])

async function save(library: Library, id: string): Promise<void> {
  await library.save({ formrec: 1, id, title: id, summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 1000, chapters: [] })
}

async function req(p: string, method = 'GET', body?: unknown, type = 'application/json', auth = true): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), 'Content-Type': type },
    ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
  })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

beforeAll(async () => {
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await save(app.features.library, 'take-one')
})
afterAll(async () => { await app?.close() })

describe('/api/effects', () => {
  it('needs the token, a real recording and a valid id', async () => {
    expect((await req('/api/effects/take-one', 'GET', undefined, 'application/json', false)).status).toBe(401)
    expect((await req('/api/effects/nothing-here')).status).toBe(404)
    expect((await req('/api/effects/..%2Fetc')).status).toBe(400)
    expect((await req('/api/effects/take-one/other')).status).toBe(404)
  })

  it('gives the defaults until a layout is stored, then stores, merges and forgets it', async () => {
    const first = await req('/api/effects/take-one')
    expect(first.status).toBe(200)
    expect(first.json.stored).toBe(false)
    expect(first.json.effects.bubble).toEqual({ shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' } })

    const put = await req('/api/effects/take-one', 'PUT', {
      bubble: { shape: 'rounded', size: 4, position: { x: 0.25, y: 0.75 } },
      spans: [{ startMs: 3000, endMs: 4000, mode: 'fill' }, { startMs: 0, endMs: 1500, mode: 'hidden' }],
      capture: { source: 'camera', mirror: true, filter: 'warm', touchUp: 0.5, autoLight: true, background: 'blur', segmentation: 'builtin', noiseSuppression: true, strongNoiseFilter: true },
    })
    expect(put.status).toBe(200)
    expect(put.json.effects.spans.map((s: any) => s.startMs)).toEqual([0, 3000])
    const file = path.join(dataDir, 'recordings', 'take-one', 'effects.json')
    const stored = EffectsSchema.parse(JSON.parse(await readFile(file, 'utf8')))
    expect(stored.bubble).toEqual({ shape: 'rounded', size: 4, position: { x: 0.25, y: 0.75 }, frame: { style: 'ring', color: '#ffffff' } })
    expect((await stat(file)).mode & 0o777).toBe(0o600)

    const merged = await req('/api/effects/take-one', 'PUT', { bubble: { size: 2 } })
    expect(merged.json.effects.bubble.shape).toBe('rounded')
    expect(merged.json.effects.bubble.size).toBe(2)
    expect(merged.json.effects.spans).toHaveLength(2)
    expect((await req('/api/effects/take-one')).json.stored).toBe(true)

    expect((await req('/api/effects/take-one', 'PUT', { bubble: { size: 9 } })).status).toBe(400)
    expect((await req('/api/effects/take-one', 'PUT', { spans: 'all' })).status).toBe(400)
    expect((await req('/api/effects/take-one', 'DELETE')).json.stored).toBe(false)
    expect((await req('/api/effects/take-one')).json.stored).toBe(false)
  })

  it('takes an avatar picture as a PNG only, serves it as a recording file, and links it in the layout', async () => {
    expect((await req('/api/effects/take-one', 'PUT', { avatar: { kind: 'image', file: 'effects-avatar.png' } })).status).toBe(409)
    expect((await req('/api/effects/take-one/avatar', 'PUT', Buffer.from('GIF89a not a png'), 'image/png')).status).toBe(415)
    expect((await req('/api/effects/take-one/avatar', 'PUT', Buffer.alloc(600 * 1024, 0x89), 'image/png')).status).toBe(413)
    const up = await req('/api/effects/take-one/avatar', 'PUT', PNG, 'image/png')
    expect(up.json).toEqual({ recordingId: 'take-one', file: 'effects-avatar.png', bytes: PNG.length })
    const media = await fetch(`${base}/api/recordings/take-one/effects-avatar.png?token=${TOKEN}`)
    expect(media.status).toBe(200)
    expect(media.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await media.arrayBuffer()).equals(PNG)).toBe(true)
    expect((await fetch(`${base}/api/recordings/take-one/effects-other.png?token=${TOKEN}`)).status).toBe(404)
    const linked = await req('/api/effects/take-one', 'PUT', { avatar: { kind: 'image', file: 'effects-avatar.png' } })
    expect(linked.json.effects.avatar).toEqual({ kind: 'image', file: 'effects-avatar.png' })
    expect((await req('/api/effects/take-one', 'PUT', { avatar: null })).json.effects.avatar).toBeUndefined()
  })
})

describe('the bubble layout MCP tools', () => {
  it('reads and changes a layout, and refuses bad input', async () => {
    const library = new Library(await tempDir())
    await save(library, 'agent-take')
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library }, '0.4.0').connect(a)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(b)
    const tools = (await client.listTools()).tools
    const read = tools.find((t) => t.name === 'formrec_bubble_layout')
    const write = tools.find((t) => t.name === 'formrec_set_bubble_layout')
    expect(read?.annotations?.readOnlyHint).toBe(true)
    expect(write?.annotations?.readOnlyHint).toBe(false)
    expect(write?.annotations?.destructiveHint).toBe(false)
    const text = (r: any): string => r.content[0].text
    expect(JSON.parse(text(await client.callTool({ name: 'formrec_bubble_layout', arguments: { id: 'agent-take' } }))).stored).toBe(false)
    const set = await client.callTool({ name: 'formrec_set_bubble_layout', arguments: { id: 'agent-take', shape: 'portrait', corner: 'top-left', frame: { style: 'thick', color: '#FF0000' }, spans: [{ startMs: 0, endMs: 500, mode: 'hidden' }], avatar: { kind: 'initials', text: 'AI', color: '#000000' } } })
    const effects = JSON.parse(text(set))
    expect(effects.bubble).toEqual({ shape: 'portrait', size: 3, position: { corner: 'top-left' }, frame: { style: 'thick', color: '#ff0000' } })
    expect(effects.avatar.text).toBe('AI')
    const after = JSON.parse(text(await client.callTool({ name: 'formrec_bubble_layout', arguments: { id: 'agent-take' } })))
    expect(after.stored).toBe(true)
    const bad = await client.callTool({ name: 'formrec_set_bubble_layout', arguments: { id: 'nope', size: 2 } })
    expect(bad.isError).toBe(true)
    const badText = await client.callTool({ name: 'formrec_set_bubble_layout', arguments: { id: 'agent-take', avatar: { kind: 'initials', text: '<>', color: '#000000' } } })
    expect(badText.isError).toBe(true)
  })

  it('turns the flat tool input into a patch', () => {
    expect(toPatch({ at: { x: 0.1, y: 0.2 }, size: 5 })).toEqual({ bubble: { size: 5, position: { x: 0.1, y: 0.2 } } })
    expect(toPatch({})).toEqual({})
  })
})

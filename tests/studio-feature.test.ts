/** The studio feature's routes and MCP tools over a temporary data folder: state, take meta, Live Rewind, screenshots, recovery. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { deflateSync } from 'node:zlib'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApp, type App } from '../src/app.js'
import { EBML_MAGIC } from '../src/store/sessions.js'
import { feature } from '../src/features/studio/index.js'
import { addTrim, mergeRanges } from '../src/studio/meta.js'
import { pngSize } from '../src/studio/screenshots.js'
import { tempDir } from './helpers.js'

const TOKEN = 's'.repeat(40)
let app: App
let base: string
let dataDir: string

beforeAll(async () => {
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => { await app?.close() })

async function call(p: string, method = 'GET', body?: unknown, raw?: Buffer): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
  })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

/** A real 2 x 1 PNG. */
function png(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))])
}

describe('studio routes', () => {
  it('keeps the live state the studio reports', async () => {
    expect((await call('/api/studio/state')).json).toEqual({ state: 'idle' })
    const put = await call('/api/studio/state', 'PUT', { state: 'recording', layout: 'meeting', target: 'window', quality: '1080p', elapsedMs: 1200, systemAudio: true, mic: true })
    expect(put.status).toBe(200)
    expect((await call('/api/studio/state')).json).toMatchObject({ state: 'recording', layout: 'meeting', systemAudio: true })
    expect((await call('/api/studio/state', 'PUT', { state: 'dancing' })).status).toBe(400)
  })

  it('keeps the device report and hands a refresh request to the studio', async () => {
    expect((await call('/api/studio/devices/request')).json).toEqual({})
    const asked = await call('/api/studio/devices/refresh', 'POST', { askPermission: true })
    expect(asked.status).toBe(200)
    const pending = (await call('/api/studio/devices/request')).json
    expect(pending).toMatchObject({ id: asked.json.id, askPermission: true })
    const report = { requestId: pending.id, mics: [{ label: 'Desk mic', chosen: true }], cameras: [{ label: 'Camera', chosen: true }], cameraInUse: true, permission: 'granted', text: 'Found 1 microphone and 1 camera.' }
    expect((await call('/api/studio/devices', 'PUT', report)).status).toBe(200)
    expect((await call('/api/studio/devices')).json).toMatchObject({ ...report, reportedAt: expect.any(String) })
    expect((await call('/api/studio/devices', 'PUT', { mics: 'many' })).status).toBe(400)
  })

  it('records the take meta, Live Rewind trims and camera ranges on the take timeline', async () => {
    const s = (await call('/api/sessions', 'POST', { title: 'Rewind me', mode: 'screen' })).json
    expect((await call(`/api/studio/takes/${s.id}`, 'PUT', { layout: 'presentation', target: 'current-tab', quality: '2160p', systemAudio: false, composedCamera: true })).json)
      .toMatchObject({ layout: 'presentation', quality: '2160p', trims: [] })
    expect((await call(`/api/studio/takes/${s.id}/trims`, 'POST', { lengthMs: 500 })).status).toBe(409)
    await call(`/api/sessions/${s.id}/control`, 'POST', { action: 'start' })
    await new Promise((r) => setTimeout(r, 300))
    const trimmed = (await call(`/api/studio/takes/${s.id}/trims`, 'POST', { lengthMs: 60_000 })).json
    expect(trimmed.trims).toHaveLength(1)
    expect(trimmed.trims[0].atMs).toBe(0)
    expect(trimmed.trims[0].lengthMs).toBeGreaterThan(200)
    await call(`/api/studio/takes/${s.id}/camera`, 'POST', { on: false })
    await new Promise((r) => setTimeout(r, 100))
    const back = (await call(`/api/studio/takes/${s.id}/camera`, 'POST', { on: true })).json
    expect(back.cameraOff).toHaveLength(1)
    expect(back.cameraOffSince).toBeUndefined()
    expect((await call(`/api/studio/takes/${s.id}/trims`, 'DELETE')).json.trims).toEqual([])
    expect((await call(`/api/studio/takes/${s.id}`)).json.layout).toBe('presentation')
    expect((await call('/api/studio/takes/..%2Fx')).status).toBe(404)
    // the meta is a sidecar in the take's folder, private
    const info = await stat(path.join(dataDir, 'recordings', s.id, 'studio.json'))
    expect(info.mode & 0o777).toBe(0o600)
    await call(`/api/sessions/${s.id}/control`, 'POST', { action: 'stop' })
  })

  it('stores screenshots as PNGs with ids it makes, and nothing else', async () => {
    const made = await call('/api/studio/screenshots?title=Settings%20page&source=screen', 'POST', undefined, png())
    expect(made.status).toBe(201)
    expect(made.json).toMatchObject({ kind: 'screenshot', title: 'Settings page', source: 'screen', width: 2, height: 1 })
    expect((await call('/api/studio/screenshots', 'POST', undefined, Buffer.from('<svg onload=x>'))).status).toBe(415)
    const list = (await call('/api/studio/screenshots')).json.screenshots
    expect(list.map((s: any) => s.id)).toEqual([made.json.id])
    const img = await fetch(`${base}/api/studio/screenshots/${made.json.id}/image?token=${TOKEN}`)
    expect(img.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await img.arrayBuffer()).equals(png())).toBe(true)
    expect((await fetch(`${base}/api/studio/screenshots/${made.json.id}/image`)).status).toBe(401)
    expect((await call(`/api/studio/screenshots/${made.json.id}`, 'PATCH', { title: 'Renamed' })).json.title).toBe('Renamed')
    expect((await call('/api/studio/screenshots/..%2F..%2Fsecret/image')).status).toBe(404)
    expect((await call(`/api/studio/screenshots/${made.json.id}`, 'DELETE')).json.removed).toBe(true)
    expect((await call(`/api/studio/screenshots/${made.json.id}`)).status).toBe(404)
  })

  it('lists, recovers and discards unsaved takes over the API', async () => {
    const s = (await call('/api/sessions', 'POST', { title: 'Crashed', mode: 'audio' })).json
    await call(`/api/sessions/${s.id}/control`, 'POST', { action: 'start' })
    const track = (await call(`/api/sessions/${s.id}/tracks?source=system`, 'POST', { kind: 'mic', mime: 'audio/webm', startedAt: Date.now() })).json
    expect(track).toMatchObject({ id: 'host-system', person: 'System audio' })
    await fetch(`${base}/api/sessions/${s.id}/tracks/host-system/chunks?seq=0`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: Buffer.concat([EBML_MAGIC, Buffer.from('x')]) })
    const unsaved = (await call('/api/sessions?unsaved=1')).json.takes
    expect(unsaved.find((t: any) => t.id === s.id)).toMatchObject({ live: true, recoverable: true })
    // the room's live take cannot be recovered from outside the studio, nor discarded while it records
    expect((await call(`/api/sessions/${s.id}/recover`, 'POST', {})).status).toBe(409)
    expect((await call(`/api/sessions/${s.id}`, 'DELETE')).status).toBe(409)
    await call(`/api/sessions/${s.id}/control`, 'POST', { action: 'stop' })
    expect((await call(`/api/sessions/${s.id}`, 'DELETE')).json).toEqual({ discarded: s.id })
    expect((await call('/api/studio/unsaved')).json.takes.some((t: any) => t.id === s.id)).toBe(false)
  })
})

describe('studio MCP tools', () => {
  it('registers state, unsaved, recover and discard with truthful annotations', () => {
    const seen: Record<string, any> = {}
    const server = { registerTool: (name: string, def: any) => { seen[name] = def } } as unknown as McpServer
    feature.mcp!(server, { library: app.features.library, dataDir, playerBase: async () => undefined })
    expect(Object.keys(seen).sort()).toEqual(['formrec_discard_take', 'formrec_recover_take', 'formrec_studio_refresh_devices', 'formrec_studio_state', 'formrec_unsaved_takes'])
    expect(seen['formrec_studio_refresh_devices'].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false })
    expect(seen['formrec_discard_take'].annotations.destructiveHint).toBe(true)
    expect(seen['formrec_unsaved_takes'].annotations.readOnlyHint).toBe(true)
    expect(seen['formrec_recover_take'].annotations.destructiveHint).toBe(false)
  })
})

describe('meta helpers', () => {
  it('trims from the end and merges overlapping ranges', () => {
    expect(addTrim([], 10_000, 3000)).toEqual([{ atMs: 7000, lengthMs: 3000 }])
    expect(addTrim([], 2000, 5000)).toEqual([{ atMs: 0, lengthMs: 2000 }])
    expect(addTrim([{ atMs: 7000, lengthMs: 3000 }], 12_000, 4000)).toEqual([{ atMs: 7000, lengthMs: 5000 }])
    expect(mergeRanges([{ atMs: 5, lengthMs: 0 }])).toEqual([])
    expect(pngSize(png())).toEqual({ width: 2, height: 1 })
  })
})

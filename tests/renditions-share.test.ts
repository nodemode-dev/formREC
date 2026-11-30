/**
 * Share and the renditions (R3-33), crossing share, edit and content with real FFmpeg and a real HTTPS listener:
 * making a share queues the ladder in the background with progress in the owner's view; the media route answers
 * video?q=<height> with the rendition, the nearest one below, the highest at or below 720 without q, and the original
 * when there is none or q=original; downloads stay the original; the page offers the qualities; an edit makes the
 * renditions again and the stale ones are removed; stopping the share removes them; the MCP tools list the qualities.
 * Needs `npm run build` (serves dist/web) for the page test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { queueFor } from '../src/features/share/renditions.js'
import { pickRendition, qualityParam } from '../src/features/share/content.js'
import { shareTool, sharesTool } from '../src/features/share/mcp.js'
import { ff } from './edit-helpers.js'
import { tempDir } from './helpers.js'

const TOKEN = 'r'.repeat(40)
const WEB = path.resolve('dist/web')
const ID = 'quality-2026-11-10-aaaaaa'
let app: App
let base: string
let shareBase: string
let shareId: string
let folder: string

interface Reply { status: number; body: Buffer; headers: http.IncomingHttpHeaders; json: any }

function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? https : http
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers }, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        let json: unknown
        try { json = JSON.parse(buf.toString('utf8')) } catch { json = undefined }
        resolve({ status: res.statusCode ?? 0, body: buf, headers: res.headers, json })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const owner = (p: string, method = 'GET', body?: unknown) => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
const video = (q?: string) => request(`${shareBase}/s-api/${shareId}/media/video${q === undefined ? '' : `?q=${q}`}`)

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir('formrec-renditions-share-'), token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await owner('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  shareBase = `https://127.0.0.1:${on.json.listener.port}`
  folder = await app.features.library.prepare(ID)
  ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=15:d=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(folder, 'video.mp4'))
  await app.features.library.save({ formrec: 1, id: ID, title: 'Qualities', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'video.mp4', durationMs: 4000, chapters: [] })
}, 60_000)

afterAll(async () => {
  queueFor(app.features.library).stop()
  await runtimeFor(app.features).stop()
  await app.close()
})

describe('the choice of a rendition', () => {
  const list = [{ height: 360 }, { height: 720 }, { height: 1080 }]
  it('picks the exact height, else the nearest below, else the smallest; no q is the highest at or below 720', () => {
    expect(pickRendition(list, 1080)?.height).toBe(1080)
    expect(pickRendition(list, 900)?.height).toBe(720)
    expect(pickRendition(list, 2160)?.height).toBe(1080)
    expect(pickRendition(list, 240)?.height).toBe(360)
    expect(pickRendition(list, undefined)?.height).toBe(720)
    expect(pickRendition([{ height: 1080 }], undefined)).toBeUndefined()
    expect(pickRendition(list, 'original')).toBeUndefined()
    expect(pickRendition([], 720)).toBeUndefined()
  })
  it('reads q as a height or original and ignores anything else', () => {
    expect(qualityParam('720')).toBe(720)
    expect(qualityParam('original')).toBe('original')
    for (const bad of ['', 'abc', '72', '-720', '7.2', '99999', null]) expect(qualityParam(bad)).toBeUndefined()
  })
})

describe('a share makes its renditions in the background', () => {
  it('serves the original at first, shows progress, then lists the qualities', async () => {
    const made = await owner(`/api/share/recordings/${ID}`, 'PUT', { privacy: 'link' })
    expect(made.status).toBe(200)
    shareId = made.json.share.shareId
    // the owner's view carries the job's state: queued or running, then idle with the heights
    expect(['queued', 'running', 'idle']).toContain(made.json.preparing.state)
    await queueFor(app.features.library).idle()
    const after = await owner(`/api/share/recordings/${ID}`)
    expect(after.json.preparing.state).toBe('idle')
    expect(after.json.qualities.map((q: { height: number }) => q.height)).toEqual([360, 720, 1080])
    expect(after.json.qualities[0]).toEqual(expect.objectContaining({ width: 640, height: 360 }))
    expect((await readdir(folder)).filter((n) => /^share-\d+\.mp4$/.test(n))).toEqual(['share-1080.mp4', 'share-360.mp4', 'share-720.mp4'])
  }, 120_000)

  it('reports the encoding while it runs (a second, longer recording)', async () => {
    const id = 'progress-2026-11-10-bbbbbb'
    const dir = await app.features.library.prepare(id)
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=20', '-f', 'lavfi', '-i', 'sine=f=440:d=20', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(dir, 'video.mp4'))
    await app.features.library.save({ formrec: 1, id, title: 'Long', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'video.mp4', durationMs: 20_000, chapters: [] })
    await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })
    const seen = new Set<string>()
    for (let i = 0; i < 400 && queueFor(app.features.library).statusOf(id).state !== 'idle'; i++) {
      const s = queueFor(app.features.library).statusOf(id)
      if (s.state === 'running') seen.add(`${s.height}`)
      await new Promise((r) => setTimeout(r, 25))
    }
    expect([...seen].some((h) => ['360', '720', '1080'].includes(h))).toBe(true)
    await queueFor(app.features.library).idle()
    expect(queueFor(app.features.library).statusOf(id).state).toBe('idle')
  }, 240_000)
})

describe('the media route', () => {
  let original: Buffer
  beforeAll(async () => { original = await readFile(path.join(folder, 'video.mp4')) })

  it('without q serves the highest rendition at or below 720', async () => {
    const r = await video()
    expect(r.status).toBe(200)
    expect(r.headers['x-formrec-quality']).toBe('720')
    expect(r.headers['content-type']).toBe('video/mp4')
    expect(r.body.equals(await readFile(path.join(folder, 'share-720.mp4')))).toBe(true)
  })

  it('serves video?q=<height> and the nearest rendition below an absent height', async () => {
    expect((await video('360')).headers['x-formrec-quality']).toBe('360')
    const hd = await video('1080')
    expect(hd.headers['x-formrec-quality']).toBe('1080')
    expect(hd.body.equals(await readFile(path.join(folder, 'share-1080.mp4')))).toBe(true)
    expect((await video('900')).headers['x-formrec-quality']).toBe('720')
    expect((await video('2160')).headers['x-formrec-quality']).toBe('1080')
    expect((await video('240')).headers['x-formrec-quality']).toBe('360')
  })

  it('serves the original for q=original, and the default for a q it does not understand', async () => {
    const o = await video('original')
    expect(o.headers['x-formrec-quality']).toBe('original')
    expect(o.body.equals(original)).toBe(true)
    expect((await video('abc')).headers['x-formrec-quality']).toBe('720')
  })

  it('answers ranges, so a player can seek in a rendition', async () => {
    const r = await request(`${shareBase}/s-api/${shareId}/media/video?q=360`, 'GET', undefined, { Range: 'bytes=0-99' })
    expect(r.status).toBe(206)
    expect(r.body.length).toBe(100)
  })

  it('keeps downloads at the original quality', async () => {
    await owner(`/api/share/recordings/${ID}`, 'PUT', { download: true })
    await owner('/api/share/settings', 'PUT', { policy: { downloads: true } })
    const d = await request(`${shareBase}/s-api/${shareId}/media/download`)
    expect(d.status).toBe(200)
    expect(d.body.equals(original)).toBe(true)
  })

  it('serves the original when a recording has no renditions', async () => {
    const id = 'none-2026-11-10-cccccc'
    const dir = await app.features.library.prepare(id)
    await writeFile(path.join(dir, 'video.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(500, 3)]))
    await app.features.library.save({ formrec: 1, id, title: 'Broken', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 1000, chapters: [] })
    const made = await owner(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })
    await queueFor(app.features.library).idle()
    const r = await request(`${shareBase}/s-api/${made.json.share.shareId}/media/video?q=720`)
    expect(r.status).toBe(200)
    expect(r.headers['x-formrec-quality']).toBe('original')
    expect(queueFor(app.features.library).statusOf(id).state).toBe('failed')
    const view = await owner(`/api/share/recordings/${id}`)
    expect(view.json.qualities).toEqual([])
    expect(view.json.preparing.state).toBe('failed')
  }, 60_000)
})

describe('the share page and the tools', () => {
  it('draws the quality control and hands the heights to the player', async () => {
    const page = await request(`${shareBase}/v/${shareId}`)
    const html = page.body.toString('utf8')
    // The select itself is made by the player bar from the heights in the page's data.
    expect(html).toContain('data-sv-hold')
    expect(html).toContain('data-sv-bar')
    expect(html).toMatch(/"qualities":\[\{"height":360,"width":640/)
    const embed = await request(`${shareBase}/e/${shareId}`)
    expect(embed.body.toString('utf8')).toMatch(/"qualities":\[\{"height":360,"width":640/)
  })

  it('names the file its video plays, so a rendition finished later never changes the bytes under it', async () => {
    const file = path.join(folder, 'share-renditions.json')
    const full = await readFile(file, 'utf8')
    const src = (html: string): string => new URL(/data-sv-video[^>]* src="([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, '&'), `${shareBase}/v/`).toString()
    const head = (url: string) => request(url, 'GET', undefined, { Range: 'bytes=0-65535' })
    try {
      for (const kept of [1, 0]) {
        // The ladder part made: the page is drawn now, and the rest of the ladder finishes while it plays.
        await writeFile(file, JSON.stringify({ ...JSON.parse(full), renditions: JSON.parse(full).renditions.slice(0, kept) }))
        const url = src((await request(`${shareBase}/v/${shareId}`)).body.toString('utf8'))
        expect(url).toMatch(kept ? /media\/video\?q=360$/ : /media\/video\?q=original$/)
        const before = (await head(url)).body
        await writeFile(file, full)
        expect((await head(url)).body.equals(before)).toBe(true)
      }
    } finally {
      await writeFile(file, full)
    }
  })

  it('formrec_share and formrec_shares report the available qualities', async () => {
    const deps = { library: app.features.library, dataDir: app.features.dataDir } as never
    const rt = runtimeFor(app.features)
    const one = await shareTool({ deps, rt }, { id: ID })
    expect(one.qualities.map((q) => q.height)).toEqual([360, 720, 1080])
    expect(one.preparing).toBeDefined()
    const all = await sharesTool({ deps, rt }, {})
    expect(all.shares.find((s) => s.recordingId === ID)?.qualities).toHaveLength(3)
    await queueFor(app.features.library).idle()
  })
})

describe('an edit changes the renditions', () => {
  it('removes the stale ones, makes them again from the edited picture, and a stopped share loses them', async () => {
    const before = JSON.parse(await readFile(path.join(folder, 'share-renditions.json'), 'utf8')) as { source: string }
    const edited = await owner(`/api/edit/${ID}/ops`, 'POST', { op: 'trim', startMs: 0, endMs: 1500 })
    expect(edited.status).toBe(200)
    // the edit queued the job (changed): wait for it, then the files are the trimmed picture
    for (let i = 0; i < 200 && queueFor(app.features.library).statusOf(ID).state === 'idle'; i++) await new Promise((r) => setTimeout(r, 25))
    await queueFor(app.features.library).idle()
    const after = JSON.parse(await readFile(path.join(folder, 'share-renditions.json'), 'utf8')) as { source: string; renditions: unknown[] }
    expect(after.source).not.toBe(before.source)
    expect(after.renditions).toHaveLength(3)
    const served = await video('720')
    expect(served.headers['x-formrec-quality']).toBe('720')
    expect(served.body.equals(await readFile(path.join(folder, 'share-720.mp4')))).toBe(true)
    expect(served.body.length).toBeLessThan((await readFile(path.join(folder, 'video.mp4'))).length)
    const stopped = await owner(`/api/share/recordings/${ID}`, 'DELETE')
    expect(stopped.json.stopped).toBe(true)
    expect((await readdir(folder)).filter((n) => /^share-(\d+\.mp4|renditions\.json)$/.test(n))).toEqual([])
  }, 180_000)
})

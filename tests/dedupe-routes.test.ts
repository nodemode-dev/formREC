/**
 * The 0.4.0 de-duplication across features, on the real app (createApp, port 0, a temp data folder), each check
 * crossing two features with the shapes they really produce:
 * - item 19: the workspace feature's GET /api/workspace/profiles (profilesView, `dir`) read by the library's transfer
 *   picker (transferTargets), and the library's transfer route moving a recording there;
 * - item 26: one rename (src/mcp/tools.ts renameRecording) behind formrec_rename, documents' PATCH and the library's
 *   title route: the same rules and results whichever is called;
 * - item 27: documents' import and open hand every video to the library's importer (library-import.mp4, WMV and AVI
 *   converted, noted as imported in the library) and keep .frec packages to themselves;
 * - item 28: the poster the edit feature makes on save (edit-thumb.png) reported by GET /api/library/posters and the
 *   library overview, and served by the media route;
 * - item 40: documents' recent list (GET /api/documents/recent) ordering Home's Recent (recentOrder).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { renameTool } from '../src/mcp/tools.js'
import { mediaTools } from '../src/features/library/media.js'
import { addProfile } from '../src/features/workspace/profiles.js'
import { recentOrder, transferTargets } from '../web/src/library-model.js'
import type { Recording } from '../web/src/api.js'
import { tempDir } from './helpers.js'

const TOKEN = 'd'.repeat(40)
let app: App
let base: string
let dataDir: string
let clips: string
let hasFfmpeg = false

function ffmpeg(out: string, extra: string[]): void {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-shortest', ...extra, out])
}

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

async function send(p: string, file: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(file) })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

const poll = <T>(fn: () => Promise<T> | T) => expect.poll(fn, { timeout: 30_000, interval: 200 })

beforeAll(async () => {
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  clips = await tempDir('formrec-dedupe-clips-')
  hasFfmpeg = (await mediaTools()).ffmpeg
  if (hasFfmpeg) {
    ffmpeg(path.join(clips, 'Team sync.mp4'), ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'])
    ffmpeg(path.join(clips, 'legacy.wmv'), ['-c:v', 'wmv2', '-c:a', 'wmav2'])
    ffmpeg(path.join(clips, 'clip.webm'), ['-c:v', 'libvpx', '-c:a', 'libopus'])
  }
}, 60_000)
afterAll(async () => { await app?.close() })

describe('one owner for each duplicated feature', () => {
  it('item 27: documents hands videos to the library importer and keeps packages', async (t) => {
    if (!hasFfmpeg) return t.skip()
    // A WMV through documents' import: converted by the library (documents' own importer could not).
    const wmv = await send(`/api/documents/import?name=${encodeURIComponent('legacy.wmv')}`, path.join(clips, 'legacy.wmv'))
    expect(wmv.status).toBe(201)
    expect(wmv.json).toMatchObject({ kind: 'wmv', recording: { title: 'legacy', video: 'library-import.mp4', mode: 'screen' } })
    expect(wmv.json.recording.durationMs).toBeGreaterThan(500)
    // An MP4 opened by path (File > Open, the file association): copied in by the library's importer, never moved.
    const mp4 = await call('/api/documents/open', 'POST', { path: path.join(clips, 'Team sync.mp4') })
    expect(mp4.status).toBe(201)
    expect(mp4.json).toMatchObject({ kind: 'mp4', recording: { title: 'Team sync', video: 'library-import.mp4' } })
    expect(existsSync(path.join(clips, 'Team sync.mp4'))).toBe(true)
    // A WebM keeps its name and gets a seek index; documents' kind is still 'webm'.
    const webm = await send(`/api/documents/import?name=${encodeURIComponent('My clip.webm')}`, path.join(clips, 'clip.webm'))
    expect(webm.json).toMatchObject({ kind: 'webm', recording: { title: 'My clip', video: 'video.webm' } })
    // Every one is noted as imported in the library (its Imported filter), and none of documents' video files exist.
    const ov = (await call('/api/library')).json
    for (const r of [wmv, mp4, webm]) {
      expect(ov.org.placements[r.json.recording.id]?.importedFrom).toBeTruthy()
      expect(existsSync(path.join(dataDir, 'recordings', r.json.recording.id, 'documents-video.mp4'))).toBe(false)
    }
    expect(ov.org.placements[wmv.json.recording.id].importedFrom).toBe('legacy.wmv')
    // Each opened one is first in documents' recent list.
    const recent = (await call('/api/documents/recent')).json.items.map((i: { id: string }) => i.id)
    expect(recent.slice(0, 3)).toEqual([webm.json.recording.id, mp4.json.recording.id, wmv.json.recording.id])
    // A .frec stays with documents: export the WMV's package and import it back.
    const pkg = await fetch(`${base}/api/documents/package/${wmv.json.recording.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const back = await fetch(`${base}/api/documents/import?name=legacy.frec`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: Buffer.from(await pkg.arrayBuffer()) })
    expect(back.status).toBe(201)
    expect(await back.json()).toMatchObject({ kind: 'package', importedFrom: wmv.json.recording.id })
    // Neither a package nor a video: refused, as before.
    const text = await fetch(`${base}/api/documents/import?name=notes.txt`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: 'hello' })
    expect(text.status).toBe(400)
  }, 120_000)

  it('item 26: one rename behind the MCP tool, documents and the library', async () => {
    const library = new Library(dataDir)
    await library.save({ formrec: 1, id: 'name-me', title: 'First', summary: 'Kept summary', source: 'person', createdAt: '2026-11-01T00:00:00Z', durationMs: 1000, chapters: [] })
    const viaDocs = await call('/api/documents/recordings/name-me', 'PATCH', { title: '  From documents  ' })
    expect(viaDocs.status).toBe(200)
    expect(viaDocs.json).toMatchObject({ id: 'name-me', title: 'From documents', summary: 'Kept summary' })
    const viaLib = await call('/api/library/title/name-me', 'PUT', { title: 'From the library' })
    expect(viaLib.json).toMatchObject({ id: 'name-me', title: 'From the library', summary: 'Kept summary' })
    const viaMcp = await renameTool({ library }, { id: 'name-me', title: 'From the library' })
    expect(viaMcp).toEqual({ id: 'name-me', title: 'From the library', summary: 'Kept summary', changed: false })
    // The same rules whichever route: an over-long title and an unknown id are refused the same way.
    const long = 'x'.repeat(201)
    expect((await call('/api/documents/recordings/name-me', 'PATCH', { title: long })).status).toBe(400)
    expect((await call('/api/library/title/name-me', 'PUT', { title: long })).status).toBe(400)
    await expect(renameTool({ library }, { id: 'name-me', title: long })).rejects.toThrow(/longer than 200/)
    expect((await call('/api/library/title/nobody-here', 'PUT', { title: 'x' })).status).toBe(404)
    expect((await call('/api/documents/recordings/nobody-here', 'PATCH', { title: 'x' })).status).toBe(404)
    expect((await library.get('name-me'))?.title).toBe('From the library')
  })

  it('item 19: the transfer picker reads workspace profiles and the transfer moves there', async () => {
    const other = await tempDir('formrec-other-lib-')
    await addProfile(dataDir, { name: 'Work', dir: other })
    const profiles = (await call('/api/workspace/profiles')).json
    const targets = transferTargets(profiles)
    expect(targets).toContainEqual({ value: other, label: 'Work' })
    // This library itself is never offered.
    expect(targets.some((t) => path.resolve(t.value) === path.resolve(dataDir))).toBe(false)
    const library = new Library(dataDir)
    await library.save({ formrec: 1, id: 'move-me', title: 'Move me', summary: '', source: 'person', createdAt: '2026-11-01T00:00:00Z', durationMs: 1000, chapters: [] })
    const moved = await call('/api/library/transfer', 'POST', { ids: ['move-me'], dataDir: targets.find((t) => t.label === 'Work')!.value })
    expect(moved.json.moved).toEqual(['move-me'])
    expect(await new Library(other).get('move-me')).toMatchObject({ title: 'Move me' })
  })

  it('item 28: edit\'s poster made on save is what library and Home cards are told to draw', async (t) => {
    if (!hasFfmpeg) return t.skip()
    const up = await send(`/api/library/import?name=${encodeURIComponent('Poster.mp4')}`, path.join(clips, 'Team sync.mp4'))
    const id = up.json.recording.id as string
    // The edit feature makes edit-thumb.png in the background after the save.
    await poll(async () => (await call(`/api/library/posters?ids=${id},not-a-recording,../x`)).json.posters[id]).toBeGreaterThan(0)
    const { posters } = (await call(`/api/library/posters?ids=${id},not-a-recording`)).json
    expect(Object.keys(posters)).toEqual([id])
    expect((await call('/api/library')).json.posters[id]).toBe(posters[id])
    const png = await fetch(`${base}/api/recordings/${id}/edit-thumb.png?token=${TOKEN}&v=${posters[id]}`)
    expect(png.status).toBe(200)
    expect(png.headers.get('content-type')).toBe('image/png')
  }, 60_000)

  it('item 40: Home\'s Recent follows documents\' recent list, then the newest', async () => {
    const library = new Library(dataDir)
    for (const [id, at] of [['old-one', '2026-01-01T00:00:00Z'], ['new-one', '2099-12-01T00:00:00Z']] as const) {
      await library.save({ formrec: 1, id, title: id, summary: '', source: 'person', createdAt: at, durationMs: 1000, chapters: [] })
    }
    expect((await call('/api/documents/recent', 'POST', { id: 'old-one' })).status).toBe(200)
    const opened = (await call('/api/documents/recent')).json.items
    const all = (await call('/api/recordings')).json as Recording[]
    const order = recentOrder(opened, all).map((r) => r.id)
    expect(order[0]).toBe('old-one')
    expect(order).toContain('new-one')
    expect(order.length).toBe(Math.min(6, all.length))
    expect(new Set(order).size).toBe(order.length)
  })
})

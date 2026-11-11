/**
 * The library's routes on the real app (createApp, port 0, a temp data folder): the overview, the token, uploads of
 * small FFmpeg-made videos (MP4 remuxed, AVI converted, WebM kept, other types refused), the media route serving the
 * import, trash and restore, search, a zip export read back by unzip, a folder export, a folder import that skips what
 * it imported before, a synced space, and moving recordings to another library.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { mediaTools } from '../src/features/library/media.js'
import { tempDir } from './helpers.js'

const TOKEN = 'l'.repeat(40)
let app: App
let base: string
let clips: string
let hasFfmpeg = false

function ffmpeg(out: string, extra: string[]): void {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-shortest', ...extra, out])
}

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir(), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  clips = await tempDir('formrec-clips-')
  hasFfmpeg = (await mediaTools()).ffmpeg
  if (hasFfmpeg) {
    ffmpeg(path.join(clips, 'Team sync.mp4'), ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'])
    ffmpeg(path.join(clips, 'old_capture.avi'), ['-c:v', 'mpeg4', '-c:a', 'mp3'])
    ffmpeg(path.join(clips, 'clip.webm'), ['-c:v', 'libvpx', '-c:a', 'libopus'])
  }
}, 60_000)
afterAll(async () => { await app?.close() })

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

async function upload(file: string, name = path.basename(file)): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/library/import?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(file) })
  return { status: res.status, json: await res.json() }
}

describe('library routes', () => {
  it('needs the token and answers an overview', async () => {
    expect((await fetch(`${base}/api/library`)).status).toBe(401)
    const { status, json } = await call('/api/library')
    expect(status).toBe(200)
    expect(json).toMatchObject({ org: { folders: [], spaces: [] }, playlists: [], trash: [], settings: { trashDays: 30 } })
    expect((await call('/api/library/nope')).status).toBe(404)
    expect((await call('/api/library/folders', 'POST', { name: '' })).status).toBe(400)
  })

  it('imports MP4, AVI and WebM, probed with ffprobe, and refuses other types', async (t) => {
    if (!hasFfmpeg) return t.skip()
    const mp4 = await upload(path.join(clips, 'Team sync.mp4'))
    expect(mp4.status).toBe(200)
    expect(mp4.json.recording).toMatchObject({ title: 'Team sync', video: 'library-import.mp4', mode: 'screen', viewport: { width: 160, height: 90 } })
    expect(mp4.json.recording.durationMs).toBeGreaterThan(800)
    expect(mp4.json.probed).toBe(true)
    const avi = await upload(path.join(clips, 'old_capture.avi'))
    expect(avi.json.recording).toMatchObject({ title: 'old capture', video: 'library-import.mp4' })
    expect(avi.json.converted).toBe(true)
    const webm = await upload(path.join(clips, 'clip.webm'))
    expect(webm.json.recording.video).toBe('video.webm')
    const media = await fetch(`${base}/api/recordings/${mp4.json.recording.id}/library-import.mp4?token=${TOKEN}`, { headers: { Range: 'bytes=0-7' } })
    expect(media.status).toBe(206)
    expect((await fetch(`${base}/api/recordings/${mp4.json.recording.id}/library-original.mp4?token=${TOKEN}`)).status).toBe(404)
    const bad = await upload(path.join(clips, 'clip.webm'), 'notes.txt')
    expect(bad.status).toBe(415)
    const broken = await fetch(`${base}/api/library/import?name=x.mp4`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: 'not a video' })
    expect(broken.status).toBeGreaterThanOrEqual(400)
    expect((await call('/api/library')).json.org.placements[mp4.json.recording.id].importedFrom).toBe('Team sync.mp4')
    const ids = (await call('/api/recordings')).json.map((r: any) => r.id)
    expect(ids).toHaveLength(3)
  }, 60_000)

  it('trashes, lists, searches and restores over HTTP', async () => {
    const rec = await app.features.library.save({ formrec: 1, id: 'trash-me', title: 'Weekly numbers', summary: '', source: 'person', createdAt: '2026-11-02T00:00:00Z', durationMs: 1, chapters: [] })
    expect((await call('/api/library/search?q=weekly')).json.hits.map((h: any) => h.id)).toEqual([rec.id])
    expect((await call('/api/library/trash', 'POST', { ids: [rec.id] })).json).toEqual({ trashed: [rec.id] })
    expect((await call(`/api/recordings/${rec.id}`)).status).toBe(404)
    expect((await call('/api/library')).json.trash.map((t: any) => t.recording.id)).toEqual([rec.id])
    expect((await call('/api/library/search?q=weekly')).json.hits).toEqual([])
    expect((await call('/api/library/search?q=weekly&trash=1')).json.hits[0]).toMatchObject({ id: rec.id, inTrash: true })
    expect((await call('/api/library/restore', 'POST', { ids: [rec.id] })).json).toEqual({ restored: [rec.id] })
    expect((await call(`/api/recordings/${rec.id}`)).status).toBe(200)
    expect((await call('/api/library/trash', 'POST', { ids: ['../x'] })).status).toBe(400)
  })

  it('organises with folders, tags, playlists, duplicate and rename', async () => {
    const f = (await call('/api/library/folders', 'POST', { name: 'Clients' })).json
    const sub = (await call('/api/library/folders', 'POST', { name: 'Acme', parentId: f.id })).json
    expect(sub.parentId).toBe(f.id)
    expect((await call('/api/library/place', 'POST', { ids: ['trash-me'], folderId: sub.id })).json['trash-me'].folderId).toBe(sub.id)
    expect((await call('/api/library/tags', 'POST', { ids: ['trash-me'], add: ['Numbers'] })).json).toEqual({ 'trash-me': ['numbers'] })
    // The one Duplicate is edit's route; the library route gives the copy the original's place.
    const dup = (await call('/api/edit/trash-me/duplicate', 'POST')).json
    expect(dup.title).toBe('Copy of Weekly numbers')
    expect((await call(`/api/library/placement/${dup.id}`, 'POST', { from: 'trash-me' })).json.placement.folderId).toBe(sub.id)
    expect((await call('/api/library/duplicate/trash-me', 'POST')).status).toBe(404)
    expect((await call(`/api/library/title/${dup.id}`, 'PUT', { title: 'Numbers, again' })).json.title).toBe('Numbers, again')
    const pl = (await call('/api/library/playlists', 'POST', { name: 'Run', items: [dup.id, 'trash-me'] })).json
    expect(pl.items).toEqual([dup.id, 'trash-me'])
    // Opening writes nothing: the count comes from the one play log (engage's plays), where nothing played yet.
    expect((await call('/api/library/history/trash-me', 'POST')).json).toEqual({ views: 0 })
    expect((await call('/api/library/folders/' + f.id, 'PATCH', { name: 'Customers' })).json.name).toBe('Customers')
    expect((await call('/api/library/folders/' + f.id, 'DELETE')).json.deleted).toEqual([f.id, sub.id])
  })

  it('exports a zip that unzip reads, and a folder copy with a manifest', async () => {
    const res = await fetch(`${base}/api/library/export.zip?ids=trash-me&token=${TOKEN}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    const dir = await tempDir('formrec-zip-')
    const zip = path.join(dir, 'out.zip')
    await writeFile(zip, Buffer.from(await res.arrayBuffer()))
    const listing = execFileSync('unzip', ['-l', zip], { encoding: 'utf8' })
    expect(listing).toContain('formrec-library.json')
    expect(listing).toContain('trash-me/recording.json')
    expect(execFileSync('unzip', ['-p', zip, 'trash-me/recording.json'], { encoding: 'utf8' })).toContain('Weekly numbers')
    execFileSync('unzip', ['-tq', zip])
    const out = (await call('/api/library/export', 'POST', { dest: dir })).json
    expect(out.count).toBeGreaterThanOrEqual(2)
    expect(existsSync(path.join(out.folder, 'trash-me', 'recording.json'))).toBe(true)
    expect(JSON.parse(await readFile(path.join(out.folder, 'formrec-library.json'), 'utf8')).recordings).toContain('trash-me')
    expect((await call('/api/library/export', 'POST', { dest: 'relative/path' })).status).toBe(400)
    expect((await call('/api/library/export.zip?ids=..%2Fx')).status).toBe(400)
  })

  it('imports a folder once and skips what it imported before', async (t) => {
    if (!hasFfmpeg) return t.skip()
    const zoom = await tempDir('formrec-zoom-')
    await mkdir(path.join(zoom, '2026-11-03 Standup'))
    ffmpeg(path.join(zoom, '2026-11-03 Standup', 'zoom_0.mp4'), ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'])
    await writeFile(path.join(zoom, 'chat.txt'), 'not a video')
    const first = (await call('/api/library/import-folder', 'POST', { path: zoom })).json
    expect(first.imported).toHaveLength(1)
    expect(first.imported[0].title).toBe('zoom 0')
    const again = (await call('/api/library/import-folder', 'POST', { path: zoom })).json
    expect(again.imported).toHaveLength(0)
    expect(again.skipped[0].reason).toBe('imported before')
    expect((await call('/api/library/import-folder', 'POST', { path: path.join(zoom, 'missing') })).status).toBe(404)
  }, 60_000)

  it('syncs a team space through a folder in both directions', async () => {
    const team = await tempDir('formrec-team-')
    const space = (await call('/api/library/spaces', 'POST', { name: 'Team', kind: 'synced', syncPath: team })).json
    expect(space.kind).toBe('synced')
    await call('/api/library/place', 'POST', { ids: ['trash-me'], spaceId: space.id, mode: 'add' })
    await mkdir(path.join(team, 'from-a-teammate'))
    await writeFile(path.join(team, 'from-a-teammate', 'recording.json'), JSON.stringify({ formrec: 1, id: 'from-a-teammate', title: 'Shared demo', summary: '', source: 'person', createdAt: '2026-11-05T00:00:00Z', durationMs: 1, chapters: [] }))
    await mkdir(path.join(team, 'bad-one'))
    await writeFile(path.join(team, 'bad-one', 'recording.json'), '{"id":"bad-one"}')
    const r = (await call(`/api/library/spaces/${space.id}/sync`, 'POST')).json
    expect(r).toEqual({ pushed: ['trash-me'], pulled: ['from-a-teammate'] })
    expect(existsSync(path.join(team, 'trash-me', 'recording.json'))).toBe(true)
    expect((await call('/api/recordings/from-a-teammate')).status).toBe(200)
    expect((await call('/api/recordings/bad-one')).status).toBe(404)
    expect((await call('/api/library')).json.org.placements['from-a-teammate'].spaces).toEqual([space.id])
    expect((await call('/api/library/spaces', 'POST', { name: 'Nowhere', kind: 'synced', syncPath: path.join(team, 'missing') })).status).toBe(404)
  })

  it('moves recordings to another library with their tags', async () => {
    const other = await tempDir('formrec-profile-')
    expect((await call('/api/library/transfer', 'POST', { ids: ['trash-me'], dataDir: other })).json).toEqual({ moved: ['trash-me'] })
    expect((await call('/api/recordings/trash-me')).status).toBe(404)
    expect(existsSync(path.join(other, 'recordings', 'trash-me', 'recording.json'))).toBe(true)
    const theirs = JSON.parse(await readFile(path.join(other, 'library', 'organisation.json'), 'utf8'))
    expect(theirs.placements['trash-me'].tags).toEqual(['numbers'])
    expect((await readdir(path.join(other, 'recordings')))).toEqual(['trash-me'])
    expect((await call('/api/library/transfer', 'POST', { ids: ['from-a-teammate'], dataDir: app.features.dataDir })).status).toBe(409)
  })
})

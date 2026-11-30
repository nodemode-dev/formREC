/**
 * A track may be WebM or fragmented MP4 (WebKit's MediaRecorder writes only MP4). The first-chunk check for both
 * formats, the track's file name and format, the live feed's pieces of an MP4, and a real take whose tracks are
 * fragmented MP4 made with FFmpeg: posted in 2 s pieces through the session routes, finished into a recording
 * (seek index written), served with ranges, exported through edit to MP4 and shared. Needs FFmpeg.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import https from 'node:https'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { EBML_MAGIC, Sessions, SessionError, formatOfMime, sniffFormat } from '../src/store/sessions.js'
import { TRACK_FILE, RecordedTrackSchema } from '../src/model/recording.js'
import { clusterAt, initSegment } from '../src/features/live/compose.js'
import { runtimeFor } from '../src/features/share/index.js'
import { boxes, fragmentedMp4, pieces, postMp4Take } from './mp4-fixture.js'
import { tempDir } from './helpers.js'

const ftyp = (text = ''): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(12), Buffer.from(text)])
const stream = (b: Buffer): Readable => Readable.from([b])
const track = (mime: string, id = 'host-screen') => ({ id, kind: 'screen' as const, person: 'Host', host: true, owner: 'host', mime, startedAt: 1_000_000 })

async function started() {
  const sessions = new Sessions(new Library(await tempDir()), () => 1_000_000)
  const s = await sessions.create('MP4', 'screen')
  await sessions.control(s.id, 'start')
  return { sessions, id: s.id }
}

describe('the first-chunk check', () => {
  it('knows WebM by its EBML magic and MP4 by its ftyp box, and nothing else', () => {
    expect(sniffFormat(Buffer.concat([EBML_MAGIC, Buffer.from('x')]))).toBe('webm')
    expect(sniffFormat(ftyp())).toBe('mp4')
    expect(sniffFormat(Buffer.from('not media at all'))).toBeUndefined()
    expect(sniffFormat(Buffer.from([0x1a, 0x45]))).toBeUndefined()
    expect(sniffFormat(Buffer.from('ftyp'))).toBeUndefined()
    expect(sniffFormat(Buffer.concat([Buffer.alloc(4), Buffer.from('moov')]))).toBeUndefined()
  })

  it('reads the announced format from the mime, WebM when it says nothing', () => {
    expect(formatOfMime('video/mp4;codecs=avc1.640028,mp4a.40.2')).toBe('mp4')
    expect(formatOfMime('audio/mp4')).toBe('mp4')
    expect(formatOfMime('video/webm;codecs=vp9,opus')).toBe('webm')
    expect(formatOfMime('audio/webm')).toBe('webm')
  })

  it('accepts an MP4 first chunk: the track is MP4, its file track-<id>.mp4, and later chunks append to it', async () => {
    const { sessions, id } = await started()
    const t = await sessions.addTrack(id, track('video/mp4;codecs=avc1,mp4a.40.2'))
    expect(t.format).toBe('mp4')
    expect(await sessions.appendChunk(id, t.id, 'host', 0, stream(ftyp('aa')))).toMatchObject({ accepted: true, next: 1 })
    expect(await sessions.appendChunk(id, t.id, 'host', 1, stream(Buffer.from('bbb')))).toMatchObject({ accepted: true, next: 2 })
    const file = sessions.library.trackFile(id, t.id, 'mp4')
    expect(path.basename(file)).toBe('track-host-screen.mp4')
    expect((await readFile(file)).subarray(-5).toString()).toBe('aabbb')
    expect((await readdir(sessions.library.folder(id))).includes('track-host-screen.webm')).toBe(false)
    expect((await sessions.get(id)).tracks[0]).toMatchObject({ format: 'mp4', bytes: 29 })
  })

  it('accepts a WebM first chunk as before, named .webm', async () => {
    const { sessions, id } = await started()
    const t = await sessions.addTrack(id, track('video/webm;codecs=vp9,opus'))
    expect(t.format).toBe('webm')
    await sessions.appendChunk(id, t.id, 'host', 0, stream(Buffer.concat([EBML_MAGIC, Buffer.from('w')])))
    expect((await readdir(sessions.library.folder(id))).filter((f) => f.startsWith('track-'))).toEqual(['track-host-screen.webm'])
  })

  it('refuses a first chunk that is neither, writes nothing, and lets a good first chunk in after it', async () => {
    const { sessions, id } = await started()
    const t = await sessions.addTrack(id, track('video/mp4'))
    await expect(sessions.appendChunk(id, t.id, 'host', 0, stream(Buffer.from('<html>no</html>')))).rejects.toMatchObject({ status: 415 })
    expect((await readdir(sessions.library.folder(id))).filter((f) => f.startsWith('track-'))).toEqual([])
    await sessions.appendChunk(id, t.id, 'host', 0, stream(ftyp()))
    expect((await sessions.get(id)).tracks[0]!.chunks).toBe(1)
  })

  it('lets the first chunk have the last word on the format: an MP4 under a WebM mime is an MP4 track', async () => {
    const { sessions, id } = await started()
    const t = await sessions.addTrack(id, track('video/webm'))
    await sessions.appendChunk(id, t.id, 'host', 0, stream(ftyp()))
    expect((await sessions.get(id)).tracks[0]).toMatchObject({ format: 'mp4' })
    expect((await readdir(sessions.library.folder(id))).filter((f) => f.startsWith('track-'))).toEqual(['track-host-screen.mp4'])
  })

  it('fixes one format per track: a later chunk is never sniffed or renamed', async () => {
    const { sessions, id } = await started()
    const t = await sessions.addTrack(id, track('video/mp4'))
    await sessions.appendChunk(id, t.id, 'host', 0, stream(ftyp()))
    await sessions.appendChunk(id, t.id, 'host', 1, stream(Buffer.concat([EBML_MAGIC, Buffer.from('later')])))
    expect((await readdir(sessions.library.folder(id))).filter((f) => f.startsWith('track-'))).toEqual(['track-host-screen.mp4'])
    expect((await sessions.get(id)).tracks[0]!.format).toBe('mp4')
  })

  it('refuses an announced mime that is not a media type, and a track file that is not track-<id>.webm or .mp4', async () => {
    expect(TRACK_FILE.test('track-host-screen.mp4')).toBe(true)
    expect(TRACK_FILE.test('track-host-screen.webm')).toBe(true)
    expect(TRACK_FILE.test('track-host-screen.mkv')).toBe(false)
    expect(TRACK_FILE.test('track-../x.mp4')).toBe(false)
    expect(TRACK_FILE.test('video.mp4')).toBe(false)
    const base = { id: 'host-screen', kind: 'screen', person: 'Host', host: true, offsetMs: 0, durationMs: 1, bytes: 1, complete: true }
    expect(RecordedTrackSchema.safeParse({ ...base, file: 'track-host-screen.mp4' }).success).toBe(true)
    expect(RecordedTrackSchema.safeParse({ ...base, file: 'track-host-screen.mov' }).success).toBe(false)
    const { NewTrackSchema } = await import('../src/model/session.js')
    expect(NewTrackSchema.safeParse({ kind: 'screen', mime: 'video/mp4;codecs=avc1.640028,mp4a.40.2', startedAt: 1 }).success).toBe(true)
    expect(NewTrackSchema.safeParse({ kind: 'screen', mime: 'text/html', startedAt: 1 }).success).toBe(false)
    expect(SessionError).toBeTypeOf('function')
  })
})

describe('fragmented MP4 as a growing live input', () => {
  it('finds the first fragment and the init segment before it, as it does for a WebM cluster', async () => {
    const dir = await tempDir()
    const data = await fragmentedMp4(dir, 'live', 'camera', 4)
    const kinds = boxes(data).map((b) => b.type)
    expect(kinds.slice(0, 2)).toEqual(['ftyp', 'moov'])
    expect(kinds).toContain('moof')
    const init = initSegment(data.subarray(0, 256 * 1024), 'mp4')!
    expect(init.length).toBe(boxes(data).slice(0, 2).reduce((n, b) => n + b.bytes.length, 0))
    expect(clusterAt(Buffer.concat([Buffer.from([9, 9, 9]), data.subarray(init.length)]), 'mp4')).toBe(3)
    expect(clusterAt(Buffer.from('moof but no header'), 'mp4')).toBe(-1)
    expect(initSegment(Buffer.from([1, 2, 3]), 'mp4')).toBeUndefined()
  })

  it('feeds FFmpeg an MP4 track piped as it grows, a piece at a time, with the init segment first', async () => {
    const dir = await tempDir()
    const data = await fragmentedMp4(dir, 'pipe', 'screen', 4)
    const parts = pieces(data)
    expect(parts.length).toBe(2)
    const out = execFileSync('ffmpeg', ['-v', 'error', '-f', 'mov', '-i', 'pipe:0', '-map', '0:v', '-f', 'null', '-'], { input: Buffer.concat(parts), stdio: ['pipe', 'pipe', 'pipe'] })
    expect(out.length).toBe(0)
    const resumed = Buffer.concat([initSegment(data, 'mp4')!, parts[1]!])
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'mov', '-i', 'pipe:0', '-map', '0:v', '-f', 'null', '-'], { input: resumed, stdio: ['pipe', 'pipe', 'pipe'] })
  })
})

describe('a real take recorded as fragmented MP4', () => {
  const TOKEN = 'm'.repeat(40)
  const WEB = path.resolve('dist/web')
  let app: App
  let base: string
  let shareBase: string
  let dataDir: string
  let work: string
  let id: string

  const call = async (p: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    return { status: res.status, json: await res.json().catch(() => undefined) }
  }
  const probe = (file: string, entries: string): string => execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()

  beforeAll(async () => {
    dataDir = await tempDir('formrec-mp4-')
    work = await tempDir('formrec-mp4-work-')
    app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    id = await postMp4Take(call, base, TOKEN, work, 'MP4 take')
  }, 120_000)
  afterAll(async () => {
    await runtimeFor(app.features).stop()
    await app.close()
  })

  it('finishes into a recording whose tracks are MP4 files with a seek index', async () => {
    const rec = (await call(`/api/recordings/${id}`)).json
    expect(rec.tracks.map((t: { file: string }) => t.file).sort()).toEqual(['track-host-mic.mp4', 'track-host-screen.mp4'])
    expect(rec.video).toBe('track-host-screen.mp4')
    const folder = app.features.library.folder(id)
    expect((await readdir(folder)).filter((f) => f.startsWith('track-')).sort()).toEqual(['track-host-mic.mp4', 'track-host-screen.mp4'])
    // The recorder's fragmented file became a plain one: the index first, the duration known.
    const screen = path.join(folder, 'track-host-screen.mp4')
    const types = boxes(await readFile(screen)).map((b) => b.type)
    expect(types.slice(0, 2)).toEqual(['ftyp', 'moov'])
    expect(types).not.toContain('moof')
    expect(types.indexOf('moov')).toBeLessThan(types.indexOf('mdat'))
    expect(Number(probe(screen, 'format=duration'))).toBeGreaterThan(5.5)
    expect(probe(screen, 'stream=codec_name')).toBe('h264')
    expect(probe(path.join(folder, 'track-host-mic.mp4'), 'stream=codec_name')).toBe('aac')
  })

  it('serves a track with its type and byte ranges', async () => {
    const whole = await fetch(`${base}/api/recordings/${id}/track-host-screen.mp4`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    expect(whole.status).toBe(200)
    expect(whole.headers.get('content-type')).toBe('video/mp4')
    const size = (await stat(path.join(app.features.library.folder(id), 'track-host-screen.mp4'))).size
    expect((await whole.arrayBuffer()).byteLength).toBe(size)
    const part = await fetch(`${base}/api/recordings/${id}/track-host-screen.mp4`, { headers: { Authorization: `Bearer ${TOKEN}`, Range: 'bytes=0-99' } })
    expect(part.status).toBe(206)
    expect((await part.arrayBuffer()).byteLength).toBe(100)
    expect((await fetch(`${base}/api/recordings/${id}/track-host-screen.mkv`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(404)
  })

  it('exports through edit to an MP4 that FFmpeg reads whole', async () => {
    const started = await call(`/api/edit/${id}/export`, 'POST', { format: 'mp4', height: 360 })
    expect(started.status).toBe(202)
    let job = started.json
    for (let i = 0; i < 600 && job.state === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 200))
      job = (await call(`/api/edit/-/jobs/${job.id}`)).json
    }
    expect(job).toMatchObject({ state: 'done' })
    const file = path.join(app.features.library.folder(id), job.file)
    expect(job.file).toMatch(/\.mp4$/)
    expect(Number(probe(file, 'format=duration'))).toBeGreaterThan(5)
    expect(probe(file, 'stream=codec_name')).toContain('h264')
    expect(probe(file, 'stream=codec_name')).toContain('aac')
  }, 120_000)

  it('shares: the viewer is served the MP4 with its type', async () => {
    const on = await call('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
    shareBase = `https://127.0.0.1:${on.json.listener.port}`
    const made = await call(`/api/share/recordings/${id}`, 'PUT', { privacy: 'link' })
    expect(made.status).toBe(200)
    const get = (p: string, headers: Record<string, string> = {}) => new Promise<{ status: number; type: string; length: number }>((resolve, reject) => {
      https.get(`${shareBase}${p}`, { rejectUnauthorized: false, headers }, (res) => {
        let n = 0
        res.on('data', (c: Buffer) => { n += c.length })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), length: n }))
      }).on('error', reject)
    })
    const video = await get(`/s-api/${made.json.share.shareId}/media/video`)
    const size = (await stat(path.join(app.features.library.folder(id), 'track-host-screen.mp4'))).size
    expect(video).toMatchObject({ status: 200, type: 'video/mp4', length: size })
    expect((await get(`/s-api/${made.json.share.shareId}/media/video`, { Range: 'bytes=10-19' }))).toMatchObject({ status: 206, length: 10 })
    const page = await new Promise<string>((resolve, reject) => {
      https.get(`${shareBase}/v/${made.json.share.shareId}`, { rejectUnauthorized: false }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve(text))
      }).on('error', reject)
    })
    // The page names the file it plays: the original, or a rendition when one was finished before the page was drawn.
    expect(page).toMatch(new RegExp(`src="/s-api/${made.json.share.shareId}/media/video\\?q=(original|\\d{3,4})"`))
  })
})

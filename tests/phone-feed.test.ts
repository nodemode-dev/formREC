/**
 * A phone as the take's picture (issue #7), on a real server (port 0, a temp data folder): the routes need the token,
 * a phone recording file is uploaded and narrated over (the take keeps the part that played, picture and sound on
 * their own tracks), a recorded-here source is joined across a pause, the source list answers, and the export
 * layouts are built. Media are made with FFmpeg; the tests that need it skip without it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { copyFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { concatList, durationOf, joinArgs, PhoneFeed, PhoneSourceSchema } from '../src/features/phone/feed.js'
import { exportArgs, phoneTracks, videoGraph } from '../src/features/phone/export.js'
import { sweepPhoneFiles, videoKind } from '../src/features/phone/files.js'
import { airplayArgs, type Producer } from '../src/features/phone/producers.js'
import { tempDir } from './helpers.js'

const TOKEN = 'p'.repeat(40)
const ffmpeg = (() => {
  try {
    execFileSync(process.env.FORMREC_FFMPEG || 'ffmpeg', ['-version'], { stdio: 'ignore' })
    return process.env.FORMREC_FFMPEG || 'ffmpeg'
  } catch {
    return undefined
  }
})()
let app: App
let dataDir: string
let base: string
let port = 0
let media = ''

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const raw = body instanceof Uint8Array
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}

async function newTake(title: string): Promise<string> {
  const { json: session } = await call('/api/sessions', 'POST', { title, mode: 'screen' })
  await call(`/api/sessions/${session.id}/control`, 'POST', { action: 'start' })
  return session.id as string
}

async function saveTake(id: string, durationMs: number): Promise<any> {
  await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
  const { status, json } = await call(`/api/sessions/${id}/save`, 'POST', { title: 'Phone take', durationMs })
  expect(status).toBe(200)
  return json
}

beforeAll(async () => {
  dataDir = await tempDir('formrec-phone-feed-')
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  port = (app.server.address() as AddressInfo).port
  base = `http://127.0.0.1:${port}`
  if (ffmpeg) {
    media = path.join(dataDir, 'phone-made.mp4')
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=390x844:rate=60', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4', '-c:v', 'libx264', '-g', '30', '-c:a', 'aac', '-shortest', media])
  }
}, 60_000)
afterAll(async () => {
  await app?.close()
})

describe('phone capture routes', () => {
  it('need the token', async () => {
    expect((await fetch(`${base}/api/phone/sources`)).status).toBe(401)
    expect((await fetch(`${base}/api/phone/feed/start`, { method: 'POST' })).status).toBe(401)
  })

  it('list what can be recorded here and what is missing', async () => {
    const { status, json } = await call('/api/phone/sources')
    expect(status).toBe(200)
    expect(json).toMatchObject({ platform: process.platform, scrcpy: '3.3.1' })
    expect(Array.isArray(json.android)).toBe(true)
    expect(Array.isArray(json.simulators)).toBe(true)
    expect(Array.isArray(json.airplay)).toBe(true)
    expect(typeof json.adb.found).toBe('boolean')
    if (!json.adb.found) expect(json.adb.howTo).toContain('adb')
  }, 30_000)

  it('refuse a source they do not know, a take that is not recording, and a file that is not a video', async () => {
    expect((await call('/api/phone/feed/start', 'POST', { sessionId: 'x', source: { kind: 'android', serial: '-s evil' } })).status).toBe(400)
    const { json: session } = await call('/api/sessions', 'POST', { title: 'Not started', mode: 'screen' })
    const r = await call('/api/phone/feed/start', 'POST', { sessionId: session.id, source: { kind: 'file', file: `f${'0'.repeat(24)}` } })
    expect(r.status).toBe(409)
    const bad = await call('/api/phone/files?name=notes.txt', 'POST', new TextEncoder().encode('hello, not a video'))
    expect(bad.status).toBe(415)
    expect((await call('/api/phone/feed/stop', 'POST', { sessionId: session.id })).status).toBe(404)
  })

  it.skipIf(!ffmpeg)('narrate over a phone recording: the take keeps what played, picture and phone sound on their own tracks', async () => {
    const up = await call('/api/phone/files?name=ScreenRecording.mp4', 'POST', new Uint8Array(await readFile(media)))
    expect(up.status).toBe(200)
    expect(up.json.id).toMatch(/^f[a-f0-9]{24}$/)
    expect(up.json.durationMs).toBeGreaterThan(3500)
    const served = await fetch(`${base}/api/phone/files/${up.json.id}?token=${TOKEN}`, { headers: { Range: 'bytes=0-11' } })
    expect(served.status).toBe(206)
    const id = await newTake('Narrated')
    const started = await call('/api/phone/feed/start', 'POST', { sessionId: id, source: { kind: 'file', file: up.json.id } })
    expect(started.status).toBe(200)
    expect(started.json).toMatchObject({ source: 'file', state: 'recording', audio: true })
    expect((await call(`/api/phone/feed?sessionId=${id}`)).json.feed.state).toBe('recording')
    const stopped = await call('/api/phone/feed/stop', 'POST', { sessionId: id, durationMs: 2500 })
    expect(stopped.status).toBe(200)
    expect(stopped.json.tracks).toEqual(['host-screen', 'host-phone'])
    expect(stopped.json.durationMs).toBeGreaterThan(2000)
    expect(stopped.json.durationMs).toBeLessThan(3200)
    const rec = await saveTake(id, 2500)
    const screen = rec.tracks.find((t: any) => t.id === 'host-screen')
    const sound = rec.tracks.find((t: any) => t.id === 'host-phone')
    expect(screen).toMatchObject({ kind: 'screen', person: 'Phone', file: 'track-host-screen.mp4', complete: true })
    expect(sound).toMatchObject({ kind: 'mic', person: 'Phone audio', file: 'track-host-phone.mp4', complete: true })
    // Native size and frame rate, picture stream copied.
    let log = ''
    try { execFileSync(ffmpeg!, ['-hide_banner', '-i', path.join(dataDir, 'recordings', rec.id, screen.file)], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (e) { log = String((e as { stderr: Buffer }).stderr) }
    expect(log).toMatch(/390x844/)
    expect(log).toMatch(/60 fps/)
    expect(log).not.toMatch(/Audio:/)
  }, 60_000)

  it.skipIf(!ffmpeg)('build the phone layouts on export', async () => {
    const id = await newTake('Layouts')
    const up = await call('/api/phone/files?name=a.mp4', 'POST', new Uint8Array(await readFile(media)))
    await call('/api/phone/feed/start', 'POST', { sessionId: id, source: { kind: 'file', file: up.json.id } })
    await call('/api/phone/feed/stop', 'POST', { sessionId: id, durationMs: 1000 })
    const rec = await saveTake(id, 1000)
    const made = await call(`/api/phone/recordings/${rec.id}/export`, 'POST', { layout: 'portrait-blur' })
    expect(made.status).toBe(200)
    expect(made.json.bytes).toBeGreaterThan(1000)
    const got = await fetch(`${base}${made.json.url}?token=${TOKEN}`)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-disposition')).toContain('phone-portrait-blur.mp4')
    let log = ''
    try { execFileSync(ffmpeg!, ['-hide_banner', '-i', path.join(dataDir, 'recordings', rec.id, 'phone-export-portrait-blur.mp4')], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (e) { log = String((e as { stderr: Buffer }).stderr) }
    expect(log).toMatch(/1080x1920/)
    expect((await call(`/api/phone/recordings/${rec.id}/export`, 'POST', { layout: 'sideways' })).status).toBe(400)
  }, 120_000)
})

describe('a recorded-here phone source', () => {
  it.skipIf(!ffmpeg)('is joined across a pause into one picture track', async () => {
    const segment = path.join(dataDir, 'seg-src.mkv')
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x640:rate=30', '-t', '1', '-c:v', 'libx264', '-f', 'matroska', segment])
    const begun: number[] = []
    const fake: Producer & { segment: string } = {
      audio: false, audioNote: 'a test source has no sound', segment: '',
      async begin(dir, n) { this.segment = path.join(dir, `seg-${n}.mkv`); await copyFile(segment, this.segment); begun.push(n); return Date.now() },
      async end() { return { video: [this.segment], audio: [] } },
      async close() {},
    }
    const feed = new PhoneFeed({ port: () => port, token: TOKEN, dataDir, ffmpeg: async () => ffmpeg, producer: async () => fake })
    const id = await newTake('Joined')
    const started = await feed.start(id, PhoneSourceSchema.parse({ kind: 'simulator', udid: 'B1EF7B37-C466-47B6-AD70-6C4A270406FD' }))
    expect(started.notes).toEqual(['No phone sound: a test source has no sound.'])
    await feed.pause(id)
    expect(feed.status(id)!.state).toBe('paused')
    await feed.resume(id)
    const done = await feed.stop(id)
    expect(begun).toEqual([0, 1])
    expect(done.tracks).toEqual(['host-screen'])
    expect(done.durationMs).toBeGreaterThan(1800)
    expect(done.durationMs).toBeLessThan(2300)
    await expect(feed.stop(id)).rejects.toThrow(/no phone/)
    const rec = await saveTake(id, done.durationMs)
    expect(rec.tracks.map((t: any) => t.id)).toEqual(['host-screen'])
  }, 60_000)
})

describe('pure parts', () => {
  it('validate sources strictly', () => {
    expect(PhoneSourceSchema.safeParse({ kind: 'android', serial: 'R58M123ABC' }).success).toBe(true)
    expect(PhoneSourceSchema.parse({ kind: 'android', serial: '192.168.1.20:5555' })).toMatchObject({ showTaps: true, demoMode: false, audio: true })
    expect(PhoneSourceSchema.safeParse({ kind: 'android', serial: '--help' }).success).toBe(false)
    expect(PhoneSourceSchema.safeParse({ kind: 'simulator', udid: 'booted; rm' }).success).toBe(false)
    expect(PhoneSourceSchema.safeParse({ kind: 'file', file: '../../etc/passwd' }).success).toBe(false)
  })

  it('join with FFmpeg arguments that copy the picture and keep only local files', () => {
    expect(concatList(["/a/seg-0.mkv", "/a/it's.mkv"])).toBe("file '/a/seg-0.mkv'\nfile '/a/it'\\''s.mkv'\n")
    const v = joinArgs('/a/list.txt', undefined, '/a/out.mp4', 'video', 2500)
    expect(v).toEqual(expect.arrayContaining(['-f', 'concat', '-safe', '0', '-t', '2.500', '-c:v', 'copy', '-an']))
    const a = joinArgs(undefined, '/a/in.mov', '/a/out.m4a', 'audio')
    expect(a).toEqual(expect.arrayContaining(['-i', '/a/in.mov', '-vn', '-c:a', 'aac']))
    expect(a).not.toContain('-t')
    expect(durationOf('  Duration: 00:01:02.50, start: 0')).toBe(62_500)
    expect(durationOf('nothing')).toBeUndefined()
  })

  it('crop the AirPlay window on the display it is on', () => {
    const args = airplayArgs({ id: 1, owner: 'AirPlayUIAgent', screen: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, crop: { x: 10, y: 20, width: 300, height: 600 } }, 'h264_videotoolbox', '/a/seg.mkv')
    expect(args).toEqual(expect.arrayContaining(['-f', 'avfoundation', '-i', 'Capture screen 1:none', '-vf', 'crop=300:600:10:20,format=yuv420p', '-c:v', 'h264_videotoolbox']))
  })

  it('lay out the export', () => {
    expect(videoGraph('portrait-blur', false)).toContain('1080:1920')
    expect(videoGraph('beside-camera', false)).toBe(videoGraph('landscape-frame', false))
    expect(videoGraph('beside-camera', true)).toContain('[1:v]')
    const args = exportArgs({ file: '/r/phone.mp4', offsetMs: 500 }, { file: '/r/cam.webm', offsetMs: 0 }, [{ file: '/r/mic.webm', offsetMs: 0 }, { file: '/r/phone-a.mp4', offsetMs: 500 }], 'beside-camera', 3000, '/r/out.mp4')
    expect(args).toEqual(expect.arrayContaining(['-itsoffset', '-0.500', '-i', '/r/cam.webm', '-t', '3.000']))
    expect(args.join(' ')).toContain('[2:a][3:a]amix=inputs=2')
    const rec = { tracks: [{ kind: 'mic', person: 'Host' }, { kind: 'screen', person: 'Screen' }, { kind: 'screen', person: 'Phone' }] } as any
    expect(phoneTracks(rec).phone.person).toBe('Phone')
  })

  it('know a video by its first bytes and sweep what was left', async () => {
    expect(videoKind(Buffer.from('\0\0\0\x20ftypqt  ', 'latin1'))).toBe('mp4')
    expect(videoKind(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBe('webm')
    expect(videoKind(Buffer.from('hello world!'))).toBeUndefined()
    const dir = await tempDir('formrec-phone-sweep-')
    expect(await sweepPhoneFiles(dir)).toBe(0)
  })
})

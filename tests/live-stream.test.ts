/**
 * Live streaming against a real RTMP server (FFmpeg listening on 127.0.0.1) with a real take driven over the studio's
 * HTTP routes: the stream arrives with video and audio of the expected size, a destination that refuses or drops leaves
 * the recording whole, keys stay private everywhere they could leak. Needs FFmpeg with libx264 and RTMP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { tempDir } from './helpers.js'

const TOKEN = 'l'.repeat(40)
const KEY = 'sk-live-0123456789abcdef'
const ffmpegOk = (() => {
  const v = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const p = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' })
  return v.status === 0 && v.stdout.includes('libx264') && v.stdout.includes('libvpx') && /\brtmp\b/.test(p.stdout)
})()
const maybe = ffmpegOk ? describe : describe.skip

let app: App
let base: string
let dataDir: string
let work: string

beforeAll(async () => {
  if (!ffmpegOk) return
  dataDir = await tempDir('formrec-live-')
  work = await tempDir('formrec-live-media-')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => { await app?.close() })

async function call(p: string, method = 'GET', body?: unknown, raw?: Buffer): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : undefined, text }
}

const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 40_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

/** A real WebM (VP8 and Opus) the way MediaRecorder would send one: a picture, or a sound. */
async function webm(name: string, kind: 'screen' | 'camera' | 'mic', seconds: number): Promise<Buffer> {
  const file = path.join(work, `${name}.webm`)
  const video = ['-f', 'lavfi', '-i', `${kind === 'screen' ? 'testsrc2' : 'smptebars'}=size=${kind === 'screen' ? '960x540' : '320x240'}:rate=30`, '-c:v', 'libvpx', '-b:v', '400k', '-g', '30', '-deadline', 'realtime', '-cpu-used', '8']
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-c:a', 'libopus', '-b:a', '64k']
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...(kind === 'mic' ? audio : video), '-t', String(seconds), file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return readFile(file)
}

interface Rtmp { done: Promise<number>; out: string; proc: ChildProcess; kill(): void }

/** FFmpeg listening as an RTMP server: the stream a destination would receive, copied to a file. */
function rtmpServer(port: number, name: string): Rtmp {
  const out = path.join(work, `${name}.flv`)
  const proc = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${KEY}`, '-c', 'copy', out], { stdio: ['ignore', 'ignore', 'ignore'] })
  return { done: new Promise((r) => proc.on('close', (c) => r(c ?? -1))), out, proc, kill: () => proc.kill('SIGKILL') }
}

function probe(file: string): { video?: { codec: string; width: number; height: number }; audio?: { codec: string }; seconds: number } {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' })
  const j = JSON.parse(r.stdout || '{}') as { streams?: { codec_type: string; codec_name: string; width: number; height: number }[]; format?: { duration?: string } }
  const v = j.streams?.find((s) => s.codec_type === 'video')
  const a = j.streams?.find((s) => s.codec_type === 'audio')
  return { ...(v ? { video: { codec: v.codec_name, width: v.width, height: v.height } } : {}), ...(a ? { audio: { codec: a.codec_name } } : {}), seconds: Number(j.format?.duration ?? 0) }
}

/** The colour of one pixel of the frame at 3 s. */
function pixel(file: string, x: number, y: number): { r: number; g: number; b: number } {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-ss', '3', '-i', file, '-frames:v', '1', '-vf', `crop=4:4:${x}:${y},scale=1:1:flags=area,format=rgb24`, '-f', 'rawvideo', '-'], { encoding: 'buffer' })
  return { r: r.stdout[0] ?? 0, g: r.stdout[1] ?? 0, b: r.stdout[2] ?? 0 }
}

interface Parts { kind: 'screen' | 'camera' | 'mic'; data: Buffer; trackId?: string }

/** A take being recorded: tracks registered, chunks posted a part at a time, the way the studio's uploader does. */
class Take {
  id = ''
  seq = new Map<string, number>()
  constructor(readonly parts: Parts[]) {}

  async begin(): Promise<void> {
    this.id = (await call('/api/sessions', 'POST', { title: 'Live take', mode: 'screen' })).json.id
    await call(`/api/sessions/${this.id}/control`, 'POST', { action: 'start' })
    for (const p of this.parts) p.trackId = (await call(`/api/sessions/${this.id}/tracks`, 'POST', { kind: p.kind, mime: p.kind === 'mic' ? 'audio/webm' : 'video/webm', startedAt: Date.now() })).json.id
  }

  /** Send part n of `of` of every track. */
  async send(n: number, of: number): Promise<void> {
    for (const p of this.parts) {
      const size = Math.ceil(p.data.length / of)
      const piece = p.data.subarray(n * size, (n + 1) * size)
      const seq = this.seq.get(p.trackId!) ?? 0
      const r = await call(`/api/sessions/${this.id}/tracks/${p.trackId}/chunks?seq=${seq}`, 'POST', undefined, piece)
      expect(r.status).toBe(200)
      this.seq.set(p.trackId!, seq + 1)
    }
  }

  /** Send the whole take in `of` parts, one every `gapMs`, in the background, as a recorder with a timeslice would. */
  play(of: number, gapMs: number): Promise<void> {
    return (async () => {
      for (let n = 0; n < of; n += 1) {
        if (n > 0) await new Promise((r) => setTimeout(r, gapMs))
        await this.send(n, of)
      }
    })()
  }

  async finish(): Promise<void> {
    for (const p of this.parts) await call(`/api/sessions/${this.id}/tracks/${p.trackId}/end`, 'POST', { durationMs: 8000 })
    await call(`/api/sessions/${this.id}/control`, 'POST', { action: 'stop' })
  }

  /** The recording is whole: every byte sent is stored and every track ended; it saves. */
  async expectWhole(): Promise<void> {
    const s = (await call(`/api/sessions/${this.id}`)).json.session
    for (const p of this.parts) {
      const t = s.tracks.find((x: { id: string }) => x.id === p.trackId)
      expect(t.bytes).toBe(p.data.length)
      expect(t.ended).toBe(true)
      const onDisk = await stat(path.join(dataDir, 'recordings', this.id, `track-${p.trackId}.webm`))
      expect(onDisk.size).toBe(p.data.length)
    }
    // Saving turns the take into a recording; what was stored is the same bytes in the recording's own files.
    const saved = await call(`/api/sessions/${this.id}/save`, 'POST', { title: 'Live take', durationMs: 8000 })
    expect(saved.status).toBe(200)
  }
}

const media = async (tag: string, seconds = 8): Promise<Parts[]> => [
  { kind: 'screen', data: await webm(`${tag}-screen`, 'screen', seconds) },
  { kind: 'camera', data: await webm(`${tag}-camera`, 'camera', seconds) },
  { kind: 'mic', data: await webm(`${tag}-mic`, 'mic', seconds) },
]

async function addDestination(port: number, enabled: boolean, name = 'Local server'): Promise<string> {
  const r = await call('/api/live/destinations', 'PUT', { name, url: `rtmp://127.0.0.1:${port}/live`, key: KEY, enabled })
  expect(r.status).toBe(200)
  return r.json.id
}

maybe('live destinations', () => {
  it('keeps keys write-only: private file, masked reads, a change without a key keeps the key', async () => {
    const id = await addDestination(1935, false, 'Mask me')
    const list = await call('/api/live/destinations')
    expect(list.text).not.toContain(KEY)
    expect(list.json.destinations.find((d: { id: string }) => d.id === id)).toEqual({ id, name: 'Mask me', url: 'rtmp://127.0.0.1:1935/live', enabled: false, keySet: true })
    const file = path.join(dataDir, 'live', 'destinations.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
    expect(await readFile(file, 'utf8')).toContain(KEY)
    const renamed = await call('/api/live/destinations', 'PUT', { id, name: 'Renamed', url: 'rtmp://127.0.0.1:1935/live', enabled: false })
    expect(renamed.status).toBe(200)
    expect(renamed.text).not.toContain(KEY)
    expect(await readFile(file, 'utf8')).toContain(KEY)
    expect((await call('/api/live/destinations', 'PUT', { name: 'No key', url: 'rtmp://127.0.0.1:1935/live' })).status).toBe(400)
    const bad = await call('/api/live/destinations', 'PUT', { name: 'Web', url: 'https://example.com/live', key: KEY })
    expect(bad.status).toBe(400)
    expect(bad.text).not.toContain(KEY)
    expect((await call(`/api/live/destinations/${id}`, 'DELETE')).status).toBe(200)
    expect((await call(`/api/live/destinations/${id}`, 'DELETE')).status).toBe(404)
  })

  it('sends what the player shows to an RTMP server, with video and audio of the expected size, and the recording is whole', async () => {
    const port = await freePort()
    const server = rtmpServer(port, 'arrives')
    const dest = await addDestination(port, false)
    const take = new Take(await media('arrives'))
    await take.begin()
    const started = await call(`/api/live/${take.id}`, 'POST', { destinationIds: [dest], height: 480 })
    expect(started.status).toBe(202)
    expect(started.text).not.toContain(KEY)
    const playing = take.play(8, 1000)
    await until('the destination to be live', async () => (await call(`/api/live/${take.id}`)).json.status?.destinations[0]?.state === 'live')
    await new Promise((r) => setTimeout(r, 1500))
    const midway = (await call(`/api/live/${take.id}`)).json
    expect(midway.status.state).toBe('live')
    expect(midway.status.destinations[0].secondsSent).toBeGreaterThan(0)
    expect(JSON.stringify(midway)).not.toContain(KEY)
    await playing
    await take.finish()
    await until('the stream to end', async () => (await call(`/api/live/${take.id}`)).json.active === false)
    await Promise.race([server.done, new Promise((r) => setTimeout(r, 20_000))])
    server.kill()
    const got = probe(server.out)
    expect(got.video).toEqual({ codec: 'h264', width: 854, height: 480 })
    expect(got.audio?.codec).toBe('aac')
    expect(got.seconds).toBeGreaterThan(4)
    // The picture is the player's: the screen, with the camera (colour bars) in a bubble at the bottom right, the corner of its box left to the screen.
    const centre = pixel(server.out, 748, 373)
    expect(centre.g).toBeGreaterThan(120)
    expect(Math.max(centre.r, centre.b)).toBeLessThan(90)
    const corner = pixel(server.out, 664, 290)
    expect(corner.g > 120 && Math.max(corner.r, corner.b) < 90).toBe(false)
    if (process.env['FORMREC_SHOTS']) spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '3', '-i', server.out, '-frames:v', '1', path.join(process.env['FORMREC_SHOTS'], 'live-frame.png')])
    await take.expectWhole()
    expect((await call(`/api/live/${take.id}`)).json.status.state).toBe('stopped')
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 120_000)

  it('starts with the take for enabled destinations and stops with it', async () => {
    const port = await freePort()
    const server = rtmpServer(port, 'auto')
    const dest = await addDestination(port, true, 'Automatic')
    const take = new Take(await media('auto'))
    await take.begin()
    const playing = take.play(8, 1000)
    await until('the stream to be live', async () => (await call(`/api/live/${take.id}`)).json.status?.state === 'live')
    expect((await call(`/api/live/${take.id}`)).json.status.height).toBe(720)
    await playing
    await take.finish()
    await until('the stream to end', async () => (await call(`/api/live/${take.id}`)).json.active === false)
    await Promise.race([server.done, new Promise((r) => setTimeout(r, 20_000))])
    server.kill()
    expect(probe(server.out).video).toEqual({ codec: 'h264', width: 1280, height: 720 })
    await take.expectWhole()
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 120_000)

  it('retries a destination that refuses, tells why without the key, and the recording is whole', async () => {
    const port = await freePort()
    const dest = await addDestination(port, false, 'Refuses')
    const take = new Take(await media('refused'))
    await take.begin()
    await call(`/api/live/${take.id}`, 'POST', { destinationIds: [dest], height: 360 })
    const playing = take.play(4, 1500)
    await until('a retry', async () => {
      const d = (await call(`/api/live/${take.id}`)).json.status?.destinations[0]
      return d?.state === 'reconnecting' && d.attempts >= 2
    })
    const status = (await call(`/api/live/${take.id}`)).json
    expect(status.status.state).toBe('reconnecting')
    expect(status.status.destinations[0].reason).toMatch(/refused|failed|error/i)
    expect(JSON.stringify(status)).not.toContain(KEY)
    await playing
    await take.finish()
    await take.expectWhole()
    const stopped = await call(`/api/live/${take.id}`, 'DELETE')
    expect(stopped.json.status.state).toBe('stopped')
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 120_000)

  it('goes on after a destination drops: it reconnects when the server is back, and the recording is whole', async () => {
    const port = await freePort()
    const first = rtmpServer(port, 'drop-a')
    const dest = await addDestination(port, false, 'Drops')
    const take = new Take(await media('drop', 20))
    await take.begin()
    await call(`/api/live/${take.id}`, 'POST', { destinationIds: [dest], height: 360 })
    const playing = take.play(20, 1000)
    const state = async (): Promise<string | undefined> => (await call(`/api/live/${take.id}`)).json.status?.destinations[0]?.state
    await until('live', async () => (await state()) === 'live')
    first.kill()
    await until('the drop to show', async () => (await state()) === 'reconnecting')
    const second = rtmpServer(port, 'drop-b')
    await until('live again', async () => (await state()) === 'live', 60_000)
    await playing
    await take.finish()
    await call(`/api/live/${take.id}`, 'DELETE')
    await Promise.race([second.done, new Promise((r) => setTimeout(r, 15_000))])
    second.kill()
    expect(probe(second.out).video?.codec).toBe('h264')
    await take.expectWhole()
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 180_000)

  it('refuses a take that is not recording, and a start with no destination', async () => {
    for (const d of (await call('/api/live/destinations')).json.destinations) await call(`/api/live/destinations/${d.id}`, 'DELETE')
    const s = (await call('/api/sessions', 'POST', { title: 'Idle', mode: 'screen' })).json
    const idle = await call(`/api/live/${s.id}`, 'POST', {})
    expect(idle.status).toBe(409)
    expect((await call(`/api/live/${s.id}`)).json).toEqual({ active: false })
    expect((await call(`/api/live/${s.id}`, 'DELETE')).status).toBe(404)
    await call(`/api/sessions/${s.id}/control`, 'POST', { action: 'start' })
    expect((await call(`/api/live/${s.id}`, 'POST', {})).status).toBe(409)
  })
})

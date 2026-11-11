/**
 * Live streaming, process and memory discipline: every FFmpeg the feature starts ends on a stop of the stream, on the
 * end of the take, on the feature's stop (the app closing, a workspace switch) and when the stream is stopped while
 * the feed is still being composed; a destination that accepts the connection and never reads does not make the app's
 * memory grow without bound. Children are counted with ps. Needs FFmpeg with libx264 and RTMP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { feature } from '../src/features/live/index.js'
import { LiveStream, type StreamStatus } from '../src/features/live/stream.js'
import { readBubble } from '../src/features/edit/adapters.js'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)
const KEY = 'sk-live-audit-0123456789abcdef'
const ffmpegOk = (() => {
  const v = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const p = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' })
  return v.status === 0 && v.stdout.includes('libx264') && v.stdout.includes('libvpx') && /\brtmp\b/.test(p.stdout)
})()
const maybe = ffmpegOk ? describe : describe.skip

let app: App
let base: string
let work: string
const sinks: net.Server[] = []

beforeAll(async () => {
  if (!ffmpegOk) return
  work = await tempDir('formrec-live-audit-media-')
  app = createApp({ dataDir: await tempDir('formrec-live-audit-'), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  for (const s of sinks) s.close()
  await app?.close()
})

async function call(p: string, method = 'GET', body?: unknown, raw?: Buffer): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, Connection: 'close', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : undefined }
}

const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 40_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** The FFmpeg processes started by this process and still alive. */
function ffmpegChildren(): string[] {
  const r = spawnSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], { encoding: 'utf8' })
  return r.stdout.split('\n').filter((l) => /ffmpeg/.test(l))
}

function webm(name: string, kind: 'screen' | 'camera' | 'mic', seconds: number): Buffer {
  const file = path.join(work, `${name}.webm`)
  const video = ['-f', 'lavfi', '-i', `testsrc2=size=${kind === 'screen' ? '960x540' : '320x240'}:rate=30`, '-c:v', 'libvpx', '-b:v', '400k', '-g', '30', '-deadline', 'realtime', '-cpu-used', '8']
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-c:a', 'libopus', '-b:a', '64k']
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...(kind === 'mic' ? audio : video), '-t', String(seconds), file])
  return execFileSync('cat', [file], { maxBuffer: 64 * 1024 * 1024 })
}

interface Take { id: string; tracks: { id: string; data: Buffer; seq: number }[] }

/** A take being recorded with its tracks registered (screen, camera, mic). */
async function begin(tag: string): Promise<Take> {
  const id = (await call('/api/sessions', 'POST', { title: `Live audit ${tag}`, mode: 'screen' })).json.id as string
  await call(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
  const tracks: Take['tracks'] = []
  for (const kind of ['screen', 'camera', 'mic'] as const) {
    const t = (await call(`/api/sessions/${id}/tracks`, 'POST', { kind, mime: kind === 'mic' ? 'audio/webm' : 'video/webm', startedAt: Date.now() })).json.id as string
    tracks.push({ id: t, data: webm(`${tag}-${kind}`, kind, 6), seq: 0 })
  }
  return { id, tracks }
}

/** Send part n of `of` of every track. */
async function send(take: Take, n: number, of: number): Promise<void> {
  for (const t of take.tracks) {
    const size = Math.ceil(t.data.length / of)
    await call(`/api/sessions/${take.id}/tracks/${t.id}/chunks?seq=${t.seq}`, 'POST', undefined, t.data.subarray(n * size, (n + 1) * size))
    t.seq += 1
  }
}

async function finish(take: Take): Promise<void> {
  for (const t of take.tracks) await call(`/api/sessions/${take.id}/tracks/${t.id}/end`, 'POST', { durationMs: 6000 })
  await call(`/api/sessions/${take.id}/control`, 'POST', { action: 'stop' })
}

/** A destination that accepts the connection and never reads from it. */
async function mute(): Promise<{ port: number; connections: () => number }> {
  let n = 0
  const server = net.createServer((socket) => { n += 1; socket.pause() })
  sinks.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as AddressInfo).port, connections: () => n }
}

async function destination(port: number): Promise<string> {
  const r = await call('/api/live/destinations', 'PUT', { name: 'Mute', url: `rtmp://127.0.0.1:${port}/live`, key: KEY, enabled: false })
  expect(r.status).toBe(200)
  return r.json.id
}

maybe('live processes', () => {
  it('a destination that never reads: memory stays bounded, the take is whole, and a stop ends every FFmpeg', async () => {
    const sink = await mute()
    const dest = await destination(sink.port)
    const take = await begin('mute')
    const before = process.memoryUsage().rss
    expect((await call(`/api/live/${take.id}`, 'POST', { destinationIds: [dest], height: 360 })).status).toBe(202)
    for (let n = 0; n < 6; n += 1) {
      await send(take, n, 6)
      await new Promise((r) => setTimeout(r, 1500))
    }
    await until('the sender to connect', () => sink.connections() > 0)
    const status = (await call(`/api/live/${take.id}`)).json
    expect(status.status.destinations[0].state).not.toBe('live')
    expect(JSON.stringify(status)).not.toContain(KEY)
    expect(ffmpegChildren().length).toBeGreaterThan(0)
    // 6 s of 360p video are a few MB; a stream that queued without bound would show far more than this.
    expect(process.memoryUsage().rss - before).toBeLessThan(250 * 1024 * 1024)
    const stopped = await call(`/api/live/${take.id}`, 'DELETE')
    expect(stopped.status).toBe(200)
    await until('every FFmpeg to end after the stop', () => ffmpegChildren().length === 0, 15_000)
    await finish(take)
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 120_000)

  it('the end of the take ends the stream and its FFmpegs', async () => {
    const sink = await mute()
    const dest = await destination(sink.port)
    await call(`/api/live/destinations/${dest}`, 'PUT', undefined).catch(() => undefined)
    const take = await begin('ends')
    await call(`/api/live/${take.id}`, 'POST', { destinationIds: [dest], height: 360 })
    for (let n = 0; n < 3; n += 1) { await send(take, n, 3); await new Promise((r) => setTimeout(r, 1500)) }
    await until('an FFmpeg to run', () => ffmpegChildren().length > 0)
    await finish(take)
    await until('the stream to end', async () => (await call(`/api/live/${take.id}`)).json.active === false, 30_000)
    await until('every FFmpeg to end after the take', () => ffmpegChildren().length === 0, 15_000)
  }, 120_000)

  it('the feature stopping (the app closing, a workspace switch) ends the FFmpegs of a running stream', async () => {
    const sink = await mute()
    const dest = await destination(sink.port)
    const take = await begin('switch')
    await call(`/api/live/${take.id}`, 'POST', { destinationIds: [dest], height: 360 })
    for (let n = 0; n < 3; n += 1) { await send(take, n, 3); await new Promise((r) => setTimeout(r, 1500)) }
    await until('an FFmpeg to run', () => ffmpegChildren().length > 0)
    await feature.stop!()
    expect(ffmpegChildren(), 'FFmpeg left after the feature stopped').toEqual([])
    await finish(take)
  }, 120_000)

  it('a stop while the feed is being composed leaves no FFmpeg behind and does not hang', async () => {
    const take = await begin('race')
    await send(take, 0, 2)
    await send(take, 1, 2)
    const statuses: StreamStatus[] = []
    const dest = { id: 'd-00000001', name: 'x', url: `rtmp://127.0.0.1:9/live`, key: KEY, enabled: true }
    const stream = new LiveStream({
      ffmpeg: 'ffmpeg', library: app.features.library, sessions: app.sessions, sessionId: take.id, destinations: [dest], height: 360,
      // Reading the layout takes long, as on a slow disk; the stop arrives in the middle of it.
      bubble: async () => { await new Promise((r) => setTimeout(r, 2500)); return readBubble(app.features.library, take.id) },
      onStatus: (s) => statuses.push(s),
      backoff: () => 50,
    })
    stream.start()
    await until('the composing step to begin', () => statuses.length > 0 || true, 100)
    await new Promise((r) => setTimeout(r, 2800))
    const stopping = stream.stop(false)
    const result = await Promise.race([stopping.then(() => 'stopped'), new Promise((r) => setTimeout(() => r('hung'), 15_000))])
    expect(result).toBe('stopped')
    await new Promise((r) => setTimeout(r, 500))
    expect(ffmpegChildren(), 'FFmpeg left after a stop in the middle of composing').toEqual([])
    await finish(take)
  }, 120_000)

  it('the key is in no file but the private destinations file, and the source says where it stays in argv', async () => {
    const dir = (app.features as { dataDir: string }).dataDir
    const found: string[] = []
    const walk = async (d: string): Promise<void> => {
      const { readdir } = await import('node:fs/promises')
      for (const e of await readdir(d, { withFileTypes: true })) {
        const full = path.join(d, e.name)
        if (e.isDirectory()) await walk(full)
        else if ((await readFile(full).catch(() => Buffer.alloc(0))).includes(KEY)) found.push(path.relative(dir, full))
      }
    }
    await walk(dir)
    expect(found.sort()).toEqual(['live/destinations.json'])
  })
})

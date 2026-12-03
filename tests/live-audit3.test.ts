/**
 * Audit of the two branches that met in live/stream.ts: one take with an RTMP destination AND a live link at once,
 * paused and resumed (the destination's server gets one continuous stream, timestamps never go back, the link's
 * playlist keeps moving), the destination failing while the link runs, the link gated for the playlist and the
 * segments, then stop: no FFmpeg child, no live folder, no slate folder, no leaked file descriptor.
 * Needs `npm run build`, FFmpeg with libx264, libvpx and RTMP.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createApp, type App } from '../src/app.js'
import { runtimeFor } from '../src/features/share/index.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve(import.meta.dirname, '..', 'dist', 'web')
const TOKEN = 'q'.repeat(40)
const KEY = 'sk-live-audit3-0123456789'
const ffmpegOk = (() => {
  const v = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const p = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' })
  return v.status === 0 && v.stdout.includes('libx264') && v.stdout.includes('libvpx') && /\brtmp\b/.test(p.stdout)
})()
const maybe = ffmpegOk ? describe : describe.skip

let app: App
let base: string
let share: string
let dataDir: string
let work: string

beforeAll(async () => {
  if (!ffmpegOk) return
  if (!existsSync(path.join(WEB, 'live-view.js'))) throw new Error('run npm run build first')
  dataDir = await tempDir('formrec-a3-')
  work = await tempDir('formrec-a3-media-')
  app = createApp({ dataDir, token: TOKEN, webDir: WEB, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await call('/api/share/settings', 'PUT', { listener: { enabled: true, port: 0 } })
  share = `https://127.0.0.1:${on.json.listener.port}`
}, 60_000)
afterAll(async () => {
  if (app) await runtimeFor(app.features).stop()
  await app?.close()
})

async function call(p: string, method = 'GET', body?: unknown, raw?: Buffer): Promise<{ status: number; json: any; text: string }> {
  const once = (): Promise<Response> => fetch(`${base}${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw } : {}),
  })
  // The test's own encoder blocks this process (which hosts the server) for seconds; a kept-alive socket is then reset.
  const res = await once().catch(() => once())
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : undefined, text }
}

function viewer(p: string, cookie?: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(`${share}${p}`), { rejectUnauthorized: false, headers: cookie ? { Cookie: cookie } : {} }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }))
    })
    req.on('error', reject)
    req.end()
  })
}

function unlockPost(liveId: string, password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ password })
    const url = new URL(`${share}/s-api/${liveId}/unlock`)
    const req = https.request(url, { method: 'POST', rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Origin: url.origin } }, (res) => {
      res.resume()
      res.on('end', () => resolve(((res.headers['set-cookie'] ?? []) as string[]).map((c) => c.split(';')[0]).join('; ')))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

const until = async (what: string, check: () => Promise<boolean> | boolean, ms = 40_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`timed out waiting for ${what}`)
}

const freePort = async (): Promise<number> => {
  const s = net.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

function ffmpegChildren(): string[] {
  const r = spawnSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], { encoding: 'utf8' })
  return r.stdout.split('\n').filter((l) => /ffmpeg/.test(l))
}

const fdCount = (): number => readdirSync('/proc/self/fd').length

function webm(name: string, kind: 'screen' | 'camera' | 'mic', seconds: number): Buffer {
  const file = path.join(work, `${name}.webm`)
  const video = ['-f', 'lavfi', '-i', `testsrc2=size=${kind === 'screen' ? '960x540' : '320x240'}:rate=30`, '-c:v', 'libvpx', '-b:v', '400k', '-g', '30', '-deadline', 'realtime', '-cpu-used', '8']
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-c:a', 'libopus', '-b:a', '64k']
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...(kind === 'mic' ? audio : video), '-t', String(seconds), file])
  if (r.status !== 0) throw new Error('ffmpeg failed')
  return spawnSync('cat', [file], { maxBuffer: 64 * 1024 * 1024 }).stdout
}

function rtmpServer(port: number, name: string): { out: string; proc: ChildProcess; done: Promise<void> } {
  const out = path.join(work, `${name}.flv`)
  const proc = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${KEY}`, '-c', 'copy', out], { stdio: 'ignore' })
  return { out, proc, done: new Promise((r) => proc.on('close', () => r())) }
}

/**
 * An ingest server that takes a publisher again after a connection ends, as a real one does (FFmpeg's -listen 1 serves
 * one connection, so an attempt the sender retries would find the port closed). Each connection writes its own file,
 * <name>-1.flv, <name>-2.flv and so on. last() takes no new connection after the current one ends.
 */
function rtmpIngest(port: number, name: string): { files: () => string[]; alive: () => boolean; last: () => void; done: () => Promise<void>; kill: () => void } {
  let more = true
  let n = 0
  let proc: ChildProcess | undefined
  let closed: Promise<void> = Promise.resolve()
  const listen = (): void => {
    n += 1
    const p = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${KEY}`, '-c', 'copy', path.join(work, `${name}-${n}.flv`)], { stdio: 'ignore' })
    proc = p
    closed = new Promise((r) => p.on('close', () => { r(); if (more) listen() }))
  }
  listen()
  return {
    files: () => Array.from({ length: n }, (_, i) => path.join(work, `${name}-${i + 1}.flv`)),
    alive: () => proc?.exitCode === null && proc.signalCode === null,
    last: () => { more = false },
    done: () => closed,
    kill: () => { more = false; proc?.kill('SIGKILL') },
  }
}

/** dts (seconds) of every packet by stream, in file order. */
function dtsOf(file: string): Map<number, number[]> {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=stream_index,dts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  const by = new Map<number, number[]>()
  for (const line of r.stdout.split('\n')) {
    const [i, t] = line.split(',')
    if (i === undefined || t === undefined || t === 'N/A' || t === '') continue
    by.set(Number(i), [...(by.get(Number(i)) ?? []), Number(t)])
  }
  return by
}

/** The last dts (seconds) of any stream in a file an ingest server writes (0 while it has none). */
const feedSeconds = (file: string): number => Math.max(0, ...[...dtsOf(file).values()].map((l) => l.length > 0 ? l[l.length - 1]! : 0))

/** Whether something listens on this TCP port (from /proc/net/tcp, without connecting: FFmpeg's -listen 1 takes one). */
function listening(port: number): boolean {
  const hex = `:${port.toString(16).toUpperCase().padStart(4, '0')}`
  return ['/proc/net/tcp', '/proc/net/tcp6'].some((f) => existsSync(f) && readFileSync(f, 'utf8').split('\n').some((l) => {
    const [, local, , st] = l.trim().split(/\s+/)
    return local?.endsWith(hex) === true && st === '0A'
  }))
}

/** The number of the newest segment the playlist lists (the media sequence only moves once the window is full). */
const sequenceOf = (playlist: string): number => Math.max(-1, ...[...playlist.matchAll(/seg-(\d+)\.m4s/g)].map((m) => Number(m[1])))

maybe('one take with an RTMP destination and a live link at once', () => {
  it('pauses, resumes, loses the destination and stops cleanly, with the link gated throughout', async () => {
    const before = fdCount()
    const slates = (): string[] => readdirSync(os.tmpdir()).filter((n) => n.startsWith('formrec-slate-'))
    const slatesBefore = slates().length
    // Made before anything runs: the encoder blocks this process, which also hosts the server under test.
    const made = { screen: webm('a3-screen', 'screen', 90), camera: webm('a3-camera', 'camera', 90), mic: webm('a3-mic', 'mic', 90) }
    const port = await freePort()
    const first = rtmpServer(port, 'a3-a')
    const dest = (await call('/api/live/destinations', 'PUT', { name: 'Local', url: `rtmp://127.0.0.1:${port}/live`, key: KEY, enabled: true })).json.id as string
    const id = (await call('/api/sessions', 'POST', { title: 'Audit3', mode: 'screen' })).json.id as string
    const link = await call(`/api/live/${id}/link`, 'POST', { privacy: 'password', password: 'hunter22' })
    expect(link.status).toBe(201)
    const liveId = link.json.link.liveId as string
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
    const tracks: { id: string; data: Buffer; seq: number }[] = []
    for (const kind of ['screen', 'camera', 'mic'] as const) {
      const t = (await call(`/api/sessions/${id}/tracks`, 'POST', { kind, mime: kind === 'mic' ? 'audio/webm' : 'video/webm', startedAt: Date.now() })).json.id as string
      tracks.push({ id: t, data: made[kind], seq: 0 })
    }
    const parts = 90
    let sent = 0
    const sendNext = async (): Promise<void> => {
      for (const t of tracks) {
        const size = Math.ceil(t.data.length / parts)
        await call(`/api/sessions/${id}/tracks/${t.id}/chunks?seq=${t.seq}`, 'POST', undefined, t.data.subarray(sent * size, (sent + 1) * size))
        t.seq += 1
      }
      sent += 1
    }
    let running = true
    const player = (async () => {
      while (running && sent < parts) {
        await sendNext()
        await new Promise((r) => setTimeout(r, 1000))
      }
    })()

    // The gate holds for the page, the playlist and every segment before a password is given.
    const cookie = await (async () => {
      expect((await viewer(`/s-api/${liveId}/live/index.m3u8`)).status).toBe(403)
      expect((await viewer(`/s-api/${liveId}/live/init.mp4`)).status).toBe(403)
      expect((await viewer(`/s-api/${liveId}/live/seg-0.m4s`)).status).toBe(403)
      return unlockPost(liveId, 'hunter22')
    })()
    const jar = await cookie
    expect(jar).toContain(`frs_pw_${liveId}`)
    await until('the playlist', async () => (await viewer(`/s-api/${liveId}/live/index.m3u8`, jar)).status === 200, 60_000)
    await until('the destination live', async () => (await call(`/api/live/${id}`)).json.status?.destinations[0]?.state === 'live', 60_000)
    expect(ffmpegChildren().length).toBeGreaterThanOrEqual(3)

    const playlist = async (): Promise<string> => (await viewer(`/s-api/${liveId}/live/index.m3u8`, jar)).body
    const seqBefore = sequenceOf(await playlist())
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'pause' })
    const grows = async (what: string, from: number): Promise<number> => {
      let now = from
      await until(what, async () => { now = sequenceOf(await playlist()); return now > from }, 40_000)
      return now
    }
    // Two more segments: the playlist moved on by itself, not by one late write.
    const seqPaused = await grows('segments while paused', seqBefore + 1)
    expect((await call(`/api/live/${id}`)).json.status.destinations[0].state).toBe('live')
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'resume' })
    await grows('segments after the resume', seqPaused)

    // The destination fails while the link runs.
    first.proc.kill('SIGKILL')
    await first.done
    await until('reconnecting', async () => (await call(`/api/live/${id}`)).json.status?.destinations[0]?.state === 'reconnecting')
    const seqDown = sequenceOf(await playlist())
    await grows('the link while the destination is down', seqDown)
    const second = rtmpServer(port, 'a3-b')
    await until('live again', async () => (await call(`/api/live/${id}`)).json.status?.destinations[0]?.state === 'live', 70_000).catch(async (e: Error) => {
      throw new Error(`${e.message}: ${JSON.stringify((await call(`/api/live/${id}`)).json)} server exit ${second.proc.exitCode} sent ${sent}/${parts}`)
    })
    await new Promise((r) => setTimeout(r, 3000))

    running = false
    await player
    for (const t of tracks) await call(`/api/sessions/${id}/tracks/${t.id}/end`, 'POST', { durationMs: 30000 })
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
    await until('the stream to end', async () => (await call(`/api/live/${id}`)).json.active === false, 60_000)
    await Promise.race([second.done, new Promise((r) => setTimeout(r, 15_000))])
    second.proc.kill('SIGKILL')

    // Timestamps never go back on the destination's second connection or the first.
    for (const name of ['a3-a', 'a3-b']) {
      for (const [stream, list] of dtsOf(path.join(work, `${name}.flv`))) {
        for (let i = 1; i < list.length; i += 1) expect(list[i]!, `${name} stream ${stream} packet ${i}`).toBeGreaterThanOrEqual(list[i - 1]! - 0.001)
      }
    }
    // Stop leaves nothing: no FFmpeg, no live folder, no slate folder, the link says ended.
    await until('no ffmpeg child', () => ffmpegChildren().length === 0, 15_000)
    expect(ffmpegChildren()).toEqual([])
    expect(existsSync(path.join(dataDir, 'recordings', id, 'live'))).toBe(false)
    expect(slates().length).toBe(slatesBefore)
    expect(JSON.parse((await viewer(`/s-api/${liveId}/live/state`, jar)).body).state).toBe('ended')
    expect((await viewer(`/s-api/${liveId}/live/index.m3u8`, jar)).status).toBe(404)
    expect((await readFile(path.join(dataDir, 'live', 'links.json'), 'utf8'))).not.toContain('hunter22')
    await call(`/api/live/destinations/${dest}`, 'DELETE')
    await new Promise((r) => setTimeout(r, 500))
    expect(fdCount() - before, 'file descriptors left open').toBeLessThan(12)
  }, 300_000)

  it('stopping the destinations ("the take goes on") leaves the live link playing', async () => {
    const made = { screen: webm('a3b-screen', 'screen', 40), camera: webm('a3b-camera', 'camera', 40), mic: webm('a3b-mic', 'mic', 40) }
    const port = await freePort()
    const server = rtmpServer(port, 'a3-c')
    const dest = (await call('/api/live/destinations', 'PUT', { name: 'Local2', url: `rtmp://127.0.0.1:${port}/live`, key: KEY, enabled: true })).json.id as string
    const id = (await call('/api/sessions', 'POST', { title: 'Audit3 stop', mode: 'screen' })).json.id as string
    const link = await call(`/api/live/${id}/link`, 'POST', { privacy: 'link' })
    const liveId = link.json.link.liveId as string
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
    const tracks: { id: string; data: Buffer; seq: number }[] = []
    for (const kind of ['screen', 'camera', 'mic'] as const) {
      const t = (await call(`/api/sessions/${id}/tracks`, 'POST', { kind, mime: kind === 'mic' ? 'audio/webm' : 'video/webm', startedAt: Date.now() })).json.id as string
      tracks.push({ id: t, data: made[kind], seq: 0 })
    }
    let sent = 0
    let running = true
    const player = (async () => {
      while (running && sent < 40) {
        for (const t of tracks) {
          const size = Math.ceil(t.data.length / 40)
          await call(`/api/sessions/${id}/tracks/${t.id}/chunks?seq=${t.seq}`, 'POST', undefined, t.data.subarray(sent * size, (sent + 1) * size))
          t.seq += 1
        }
        sent += 1
        await new Promise((r) => setTimeout(r, 1000))
      }
    })()
    const playlist = async (): Promise<string> => (await viewer(`/s-api/${liveId}/live/index.m3u8`)).body
    await until('the destination live', async () => (await call(`/api/live/${id}`)).json.status?.destinations[0]?.state === 'live', 60_000)
    await until('the playlist', async () => sequenceOf(await playlist()) >= 1, 60_000)
    const stopped = await call(`/api/live/${id}`, 'DELETE')
    expect(stopped.status).toBe(200)
    const at = sequenceOf(await playlist())
    await new Promise((r) => setTimeout(r, 6000))
    expect(sequenceOf(await playlist()), 'the link goes on after the destinations stop').toBeGreaterThan(at)
    expect(JSON.parse((await viewer(`/s-api/${liveId}/live/state`)).body).state).toBe('live')
    expect((await call(`/api/live/${id}/link`)).json.link.ended).toBe(false)
    expect(ffmpegChildren().filter((l) => l.includes('flv')), 'the destination FFmpeg is gone').toEqual([])
    running = false
    await player
    for (const t of tracks) await call(`/api/sessions/${id}/tracks/${t.id}/end`, 'POST', { durationMs: 20000 })
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
    await until('no ffmpeg child', () => ffmpegChildren().length === 0, 30_000)
    expect(existsSync(path.join(dataDir, 'recordings', id, 'live'))).toBe(false)
    server.proc.kill('SIGKILL')
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 200_000)

  it('starts the destinations again on a take whose link is on, after stopping them, and the link never stops', async () => {
    // 120 seconds of feed, a second a chunk: on a slow runner the restarted destination took three connections and the
    // feed ran out before the second server had more than a second of it.
    const parts = 120
    const made = { screen: webm('a3c-screen', 'screen', parts), camera: webm('a3c-camera', 'camera', parts), mic: webm('a3c-mic', 'mic', parts) }
    const port = await freePort()
    const first = rtmpServer(port, 'a3-d')
    const dest = (await call('/api/live/destinations', 'PUT', { name: 'Local3', url: `rtmp://127.0.0.1:${port}/live`, key: KEY, enabled: true })).json.id as string
    const id = (await call('/api/sessions', 'POST', { title: 'Audit3 restart', mode: 'screen' })).json.id as string
    const link = await call(`/api/live/${id}/link`, 'POST', { privacy: 'link' })
    const liveId = link.json.link.liveId as string
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'start' })
    const tracks: { id: string; data: Buffer; seq: number }[] = []
    for (const kind of ['screen', 'camera', 'mic'] as const) {
      const t = (await call(`/api/sessions/${id}/tracks`, 'POST', { kind, mime: kind === 'mic' ? 'audio/webm' : 'video/webm', startedAt: Date.now() })).json.id as string
      tracks.push({ id: t, data: made[kind], seq: 0 })
    }
    let sent = 0
    let running = true
    const player = (async () => {
      while (running && sent < parts) {
        for (const t of tracks) {
          const size = Math.ceil(t.data.length / parts)
          await call(`/api/sessions/${id}/tracks/${t.id}/chunks?seq=${t.seq}`, 'POST', undefined, t.data.subarray(sent * size, (sent + 1) * size))
          t.seq += 1
        }
        sent += 1
        await new Promise((r) => setTimeout(r, 1000))
      }
    })()
    const playlist = async (): Promise<string> => (await viewer(`/s-api/${liveId}/live/index.m3u8`)).body
    await until('the destination live', async () => (await call(`/api/live/${id}`)).json.status?.destinations[0]?.state === 'live', 60_000)
    await until('the playlist', async () => sequenceOf(await playlist()) >= 1, 60_000)
    expect((await call(`/api/live/${id}`, 'DELETE')).status).toBe(200)
    await Promise.race([first.done, new Promise((r) => setTimeout(r, 15_000))])
    first.proc.kill('SIGKILL')
    expect((await call(`/api/live/${id}`)).json.status.destinations).toEqual([])

    // Start them again: the same feed goes to a fresh server, and the link's playlist keeps moving.
    const port2 = await freePort()
    const second = rtmpIngest(port2, 'a3-e')
    await call('/api/live/destinations', 'PUT', { id: dest, name: 'Local3', url: `rtmp://127.0.0.1:${port2}/live`, enabled: true })
    await until('the second server listening', () => listening(port2) || !second.alive(), 15_000)
    expect(second.alive(), 'the second server listens').toBe(true)
    const at = sequenceOf(await playlist())
    const again = await call(`/api/live/${id}`, 'POST', {})
    expect(again.status, again.text).toBe(202)
    await until('the destination live again', async () => (await call(`/api/live/${id}`)).json.status?.destinations[0]?.state === 'live', 60_000).catch(async (e: Error) => {
      throw new Error(`${e.message}: ${JSON.stringify((await call(`/api/live/${id}`)).json)} server connections ${second.files().length} sent ${sent}`)
    })
    // The stream that went live is the last connection: the server takes no other after it ends.
    second.last()
    process.stdout.write(`live-audit3: the restarted destination went live on connection ${second.files().length}\n`)
    expect((await call(`/api/live/${id}`)).json.status.destinations).toHaveLength(1)
    await until('the link moving on', async () => sequenceOf(await playlist()) > at + 1, 40_000)
    expect(JSON.parse((await viewer(`/s-api/${liveId}/live/state`)).body).state).toBe('live')
    // A second start while destinations run still says so.
    expect((await call(`/api/live/${id}`, 'POST', {})).status).toBe(409)
    // The feed runs on until the second server has more than two seconds of it (checked again from the whole file).
    await until('the second server receiving the feed', () => feedSeconds(second.files().at(-1)!) > 2, 60_000)
    // Stop on the take ends the destination server's stream cleanly with data in its file.
    running = false
    await player
    for (const t of tracks) await call(`/api/sessions/${id}/tracks/${t.id}/end`, 'POST', { durationMs: 20000 })
    await call(`/api/sessions/${id}/control`, 'POST', { action: 'stop' })
    await until('no ffmpeg child', () => ffmpegChildren().length === 0, 40_000)
    await Promise.race([second.done(), new Promise((r) => setTimeout(r, 15_000))])
    second.kill()
    expect(feedSeconds(second.files().at(-1)!), 'the second server received the feed').toBeGreaterThan(2)
    await call(`/api/live/destinations/${dest}`, 'DELETE')
  }, 240_000)
})

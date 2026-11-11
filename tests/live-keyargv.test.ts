/**
 * The stream key never on a command line, proven with a real take, real FFmpeg and real sockets: FFmpeg listening as
 * the RTMP server (behind a tap that records what reaches it, and behind a TLS front with a certificate made here for
 * rtmps), the destination's FFmpeg publishing to the loopback forwarder, and /proc read many times a second for the
 * arguments and the environment of every process this test started, which must never hold the key. Needs FFmpeg with
 * libx264 and RTMP, and openssl for the certificate.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { Readable } from 'node:stream'
import { Library } from '../src/store/library.js'
import { Sessions } from '../src/store/sessions.js'
import { DEFAULT_BUBBLE } from '../src/features/edit/adapters.js'
import { openForward } from '../src/features/live/keyforward.js'
import { LiveStream, type StreamStatus } from '../src/features/live/stream.js'
import { tempDir } from './helpers.js'

const KEY = 'live_9f8e7d6c5b4a39281706_zQxWvUtS'
const ffmpegOk = (() => {
  const e = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const p = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' })
  return e.status === 0 && e.stdout.includes('libx264') && e.stdout.includes('libvpx') && /\brtmp\b/.test(p.stdout)
})()
const opensslOk = spawnSync('openssl', ['version']).status === 0
const maybe = ffmpegOk ? describe : describe.skip

const until = async (what: string, check: () => boolean, ms = 60_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** A real WebM (VP8 and Opus). */
function webm(file: string, kind: 'screen' | 'camera' | 'mic', seconds: number): void {
  const video = ['-f', 'lavfi', '-i', `${kind === 'screen' ? 'testsrc2' : 'smptebars'}=size=640x360:rate=30`, '-c:v', 'libvpx', '-b:v', '300k', '-g', '30', '-deadline', 'realtime', '-cpu-used', '8']
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000', '-c:a', 'libopus', '-b:a', '64k']
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...(kind === 'mic' ? audio : video), '-t', String(seconds), file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
}

/** A take that is recording in a library, its tracks given the bytes of real WebM files in parts, as the studio uploads. */
async function recordingTake(seconds: number) {
  const dataDir = await tempDir()
  const library = new Library(dataDir)
  const sessions = new Sessions(library)
  const session = await sessions.create('Live key', 'screen')
  await sessions.control(session.id, 'start')
  const files: { id: string; data: Buffer }[] = []
  for (const kind of ['screen', 'camera', 'mic'] as const) {
    const file = path.join(dataDir, `${kind}.webm`)
    webm(file, kind, seconds)
    const t = await sessions.addTrack(session.id, { kind, person: 'Host', host: true, owner: 'host', mime: kind === 'mic' ? 'audio/webm' : 'video/webm', startedAt: sessions.now(), id: `host-${kind}` })
    files.push({ id: t.id, data: await readFile(file) })
  }
  let seq = 0
  const send = async (n: number, of: number): Promise<void> => {
    for (const f of files) {
      const size = Math.ceil(f.data.length / of)
      await sessions.appendChunk(session.id, f.id, 'host', seq, Readable.from([f.data.subarray(n * size, (n + 1) * size)]))
    }
    seq += 1
  }
  return { library, sessions, id: session.id, send }
}

/** Every process that is a descendant of this one, except the listed ones (the test's own servers) and their children. */
async function children(except: ReadonlySet<number>): Promise<number[]> {
  const parent = new Map<number, number>()
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = await readFile(`/proc/${name}/stat`, 'utf8')
      parent.set(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]))
    } catch {
      // gone
    }
  }
  const inside = (pid: number): boolean => {
    for (let at: number | undefined = pid, hops = 0; at !== undefined && at > 1 && hops < 32; at = parent.get(at), hops += 1) {
      if (except.has(at)) return false
      if (at === process.pid && pid !== process.pid) return true
    }
    return false
  }
  return [...parent.keys()].filter(inside)
}

interface Seen { samples: number; commandLines: string[]; leaks: string[] }

/** Reads /proc/<pid>/cmdline and /proc/<pid>/environ of every child, over and over, until stopped. */
function watchProcesses(except: ReadonlySet<number>, secret: string): { stop(): Seen } {
  const seen: Seen = { samples: 0, commandLines: [], leaks: [] }
  let running = true
  const loop = (async () => {
    while (running) {
      for (const pid of await children(except)) {
        for (const file of ['cmdline', 'environ']) {
          const bytes = await readFile(`/proc/${pid}/${file}`).catch(() => undefined)
          if (!bytes) continue
          const text = bytes.toString('utf8').replace(/\0/g, ' ')
          if (file === 'cmdline' && !seen.commandLines.includes(text)) seen.commandLines.push(text)
          if (text.includes(secret) || text.includes(encodeURIComponent(secret))) seen.leaks.push(`${pid} ${file}: ${text.slice(0, 200)}`)
          seen.samples += 1
        }
      }
      await new Promise((r) => setTimeout(r, 30))
    }
  })()
  return { stop: () => { running = false; void loop; return seen } }
}

interface Tap { port: number; toServer: Buffer[]; close(): void }

/** A TCP (or TLS) front for the RTMP server that keeps every byte the client sent. */
async function tap(serverPort: number, secure?: { key: string; cert: string }): Promise<Tap> {
  const toServer: Buffer[] = []
  const onConn = (client: net.Socket): void => {
    const server = net.connect(serverPort, '127.0.0.1')
    client.on('data', (b: Buffer) => { toServer.push(b); server.write(b) })
    server.on('data', (b: Buffer) => client.write(b))
    client.on('close', () => server.destroy())
    server.on('close', () => client.destroy())
    client.on('error', () => server.destroy())
    server.on('error', () => client.destroy())
  }
  const front = secure ? tls.createServer({ key: secure.key, cert: secure.cert }, onConn) : net.createServer(onConn)
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
  return { port: (front.address() as AddressInfo).port, toServer, close: () => front.close() }
}

interface Server { port: number; proc: ChildProcess; out: string; stderr: () => string; done: Promise<void> }

/** FFmpeg listening as an RTMP server for /live2/<KEY>: it says on stderr when a publisher names another stream. */
async function rtmpServer(dir: string, name: string): Promise<Server> {
  const probe = net.createServer()
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((r) => probe.close(() => r()))
  const out = path.join(dir, `${name}.flv`)
  const proc = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'verbose', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live2/${KEY}`, '-c', 'copy', out], { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  proc.stderr!.on('data', (b: Buffer) => { err += b.toString('utf8') })
  setTimeout(() => proc.kill('SIGKILL'), 150_000).unref()
  await new Promise((r) => setTimeout(r, 400))
  return { port, proc, out, stderr: () => err, done: new Promise<void>((r) => proc.on('close', () => r())) }
}

function probe(file: string): { codecs: string[]; seconds: number } {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' })
  const j = JSON.parse(r.stdout || '{}') as { streams?: { codec_name: string }[]; format?: { duration?: string } }
  return { codecs: (j.streams ?? []).map((s) => s.codec_name).sort(), seconds: Number(j.format?.duration ?? 0) }
}

const pending: LiveStream[] = []
const front: Tap[] = []
afterAll(async () => {
  await Promise.allSettled(pending.map((s) => s.stop(false)))
  for (const t of front) t.close()
})

/** Stream a whole take to one destination and report what the server, the tap and /proc saw. */
async function streamTake(url: (tapPort: number) => string, options: { secure?: { key: string; cert: string }; ca?: string; seconds?: number }) {
  const dir = await tempDir()
  const server = await rtmpServer(dir, 'received')
  const front1 = await tap(server.port, options.secure)
  front.push(front1)
  const take = await recordingTake(options.seconds ?? 12)
  let last: StreamStatus | undefined
  const stream = new LiveStream({
    ffmpeg: 'ffmpeg', library: take.library, sessions: take.sessions, sessionId: take.id, height: 360,
    destinations: [{ id: 'd-cccccccc', name: 'Local', url: url(front1.port), key: KEY, enabled: true }],
    bubble: async () => DEFAULT_BUBBLE, onStatus: (s) => { last = s }, backoff: () => 200,
    ...(options.ca ? { forward: { tls: { ca: options.ca } } } : {}),
  })
  pending.push(stream)
  const watch = watchProcesses(new Set([server.proc.pid!]), KEY)
  stream.start()
  const parts = options.seconds ?? 12
  const playing = (async () => { for (let n = 0; n < parts; n += 1) { await take.send(n, parts); await new Promise((r) => setTimeout(r, 1000)) } })()
  await until('live', () => last?.destinations[0]?.state === 'live')
  await playing
  await new Promise((r) => setTimeout(r, 1500))
  await stream.stop(true)
  await Promise.race([server.done, new Promise((r) => setTimeout(r, 10_000))])
  const seen = watch.stop()
  return { server, tap: front1, seen, last, status: JSON.stringify(last), received: probe(server.out) }
}

maybe('the stream key stays off every command line', () => {
  it('sends a take to an RTMP server under the real key, with video and audio whole, and no process ever holds the key', async () => {
    const r = await streamTake((p) => `rtmp://127.0.0.1:${p}/live2`, {})
    expect(r.seen.samples).toBeGreaterThan(50)
    expect(r.seen.leaks).toEqual([])
    const forwarded = r.seen.commandLines.filter((l) => /ffmpeg/.test(l) && /-f flv/.test(l))
    expect(forwarded.length).toBeGreaterThan(0)
    for (const line of forwarded) expect(line).toMatch(/rtmp:\/\/127\.0\.0\.1:\d+\/f\/[0-9a-f]{32}\s*$/)
    expect(r.seen.commandLines.some((l) => /ffmpeg/.test(l) && /pipe:3/.test(l))).toBe(true)
    // The server saw the real key in its own commands and not the token; its own check found nothing to complain of.
    const wire = Buffer.concat(r.tap.toServer)
    expect(wire.includes(Buffer.from(KEY))).toBe(true)
    expect(wire.toString('latin1')).not.toMatch(/\/f\/[0-9a-f]{32}|[0-9a-f]{32}/)
    expect(r.server.stderr()).not.toContain('Unexpected stream')
    expect(r.received.codecs).toEqual(['aac', 'h264'])
    expect(r.received.seconds).toBeGreaterThan(5)
    expect(r.status).not.toContain(KEY)
  }, 180_000)

  it.skipIf(!opensslOk)('does the same over rtmps through a TLS front with a certificate made for the test, and checks that certificate', async () => {
    const certs = await tempDir()
    const keyFile = path.join(certs, 'key.pem')
    const certFile = path.join(certs, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
    const secure = { key: await readFile(keyFile, 'utf8'), cert: await readFile(certFile, 'utf8') }
    const r = await streamTake((p) => `rtmps://127.0.0.1:${p}/live2`, { secure, ca: secure.cert })
    expect(r.seen.leaks).toEqual([])
    expect(r.seen.samples).toBeGreaterThan(50)
    expect(Buffer.concat(r.tap.toServer).includes(Buffer.from(KEY))).toBe(true)
    expect(r.server.stderr()).not.toContain('Unexpected stream')
    expect(r.received.codecs).toEqual(['aac', 'h264'])
    expect(r.received.seconds).toBeGreaterThan(5)

    // Without that certificate being trusted the forwarder refuses the server, says why, and never sends the key.
    const dir = await tempDir()
    const server = await rtmpServer(dir, 'untrusted')
    const untrusted = await tap(server.port, secure)
    front.push(untrusted)
    const take = await recordingTake(8)
    let last: StreamStatus | undefined
    const stream = new LiveStream({
      ffmpeg: 'ffmpeg', library: take.library, sessions: take.sessions, sessionId: take.id, height: 360,
      destinations: [{ id: 'd-dddddddd', name: 'Untrusted', url: `rtmps://127.0.0.1:${untrusted.port}/live2`, key: KEY, enabled: true }],
      bubble: async () => DEFAULT_BUBBLE, onStatus: (s) => { last = s }, backoff: () => 100,
    })
    pending.push(stream)
    stream.start()
    for (let n = 0; n < 8; n += 1) { await take.send(n, 8); await new Promise((r) => setTimeout(r, 500)) }
    await until('a refusal', () => (last?.destinations[0]?.attempts ?? 0) >= 2, 30_000)
    await stream.stop(false)
    server.proc.kill('SIGKILL')
    expect(last?.destinations[0]?.reason).toMatch(/certificate|self.signed|unable to verify/i)
    expect(JSON.stringify(last)).not.toContain(KEY)
    expect(Buffer.concat(untrusted.toServer).length).toBe(0)
  }, 240_000)

  it('reports a server that cannot be reached, without the key, and tries again', async () => {
    const closed = net.createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((r) => closed.close(() => r()))
    const take = await recordingTake(10)
    let last: StreamStatus | undefined
    const stream = new LiveStream({
      ffmpeg: 'ffmpeg', library: take.library, sessions: take.sessions, sessionId: take.id, height: 360,
      destinations: [{ id: 'd-eeeeeeee', name: 'Nobody', url: `rtmp://127.0.0.1:${port}/live2`, key: KEY, enabled: true }],
      bubble: async () => DEFAULT_BUBBLE, onStatus: (s) => { last = s }, backoff: () => 100,
    })
    pending.push(stream)
    const watch = watchProcesses(new Set(), KEY)
    stream.start()
    for (let n = 0; n < 10; n += 1) { await take.send(n, 10); await new Promise((r) => setTimeout(r, 400)) }
    await until('attempts', () => (last?.destinations[0]?.attempts ?? 0) >= 3, 30_000)
    await stream.stop(false)
    const seen = watch.stop()
    expect(last?.destinations[0]?.reason).toMatch(/ECONNREFUSED|refused/i)
    expect(JSON.stringify(last)).not.toContain(KEY)
    expect(seen.leaks).toEqual([])
  }, 120_000)
})

describe('the loopback forwarder', () => {
  const handshake = Buffer.concat([Buffer.from([3]), Buffer.alloc(1536, 1), Buffer.alloc(1536, 2)])
  const text = (s: string): Buffer => { const v = Buffer.from(s); const h = Buffer.alloc(3); h[0] = 2; h.writeUInt16BE(v.length, 1); return Buffer.concat([h, v]) }
  const num = (n: number): Buffer => { const b = Buffer.alloc(9); b.writeDoubleBE(n, 1); return b }
  const command = (...v: Buffer[]): Buffer => {
    const body = Buffer.concat(v)
    const header = Buffer.alloc(12)
    header[0] = 3
    header.writeUIntBE(body.length, 4, 3)
    header[7] = 20
    return Buffer.concat([header, body])
  }

  /** A server that keeps what reaches it. */
  async function sink(): Promise<{ port: number; got: Buffer[]; close(): void }> {
    const got: Buffer[] = []
    const server = net.createServer((s) => { s.on('data', (b: Buffer) => got.push(b)); s.on('error', () => undefined) })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return { port: (server.address() as AddressInfo).port, got, close: () => server.close() }
  }

  const connectTo = (url: string): Promise<net.Socket> => {
    const u = new URL(url)
    const socket = net.connect(Number(u.port), '127.0.0.1')
    socket.on('error', () => undefined)
    return new Promise((r) => socket.once('connect', () => r(socket)))
  }

  it('listens on loopback only, holds no part of the key in its address, takes one connection and then stops listening', async () => {
    const s = await sink()
    const fwd = await openForward({ url: `rtmp://127.0.0.1:${s.port}/live2`, key: KEY })
    expect(fwd.url).toMatch(/^rtmp:\/\/127\.0\.0\.1:\d+\/f\/[0-9a-f]{32}$/)
    expect(fwd.url).not.toContain(KEY)
    const first = await connectTo(fwd.url)
    first.write(Buffer.concat([handshake, command(text('FCPublish'), num(3), Buffer.from([5]), text(fwd.url.split('/').pop()!))]))
    await until('the server to hear', () => Buffer.concat(s.got).includes(Buffer.from(KEY)), 5000)
    const second = net.connect(Number(new URL(fwd.url).port), '127.0.0.1')
    const refused = await new Promise<string>((r) => { second.on('error', (e: NodeJS.ErrnoException) => r(e.code ?? 'error')); second.on('close', () => r('closed')) })
    expect(['ECONNREFUSED', 'closed']).toContain(refused)
    expect(Buffer.concat(s.got).includes(Buffer.from(fwd.url.split('/').pop()!))).toBe(false)
    first.destroy()
    fwd.close()
    s.close()
  })

  it('closes the connection and sends no key when the publisher names another stream than its own', async () => {
    const s = await sink()
    const fwd = await openForward({ url: `rtmp://127.0.0.1:${s.port}/live2`, key: KEY })
    const socket = await connectTo(fwd.url)
    const closed = new Promise<void>((r) => socket.on('close', () => r()))
    socket.write(Buffer.concat([handshake, command(text('publish'), num(5), Buffer.from([5]), text('somebody-elses-stream'), text('live'))]))
    await closed
    expect(fwd.failure()).toMatch(/not this connection/)
    expect(Buffer.concat(s.got).includes(Buffer.from(KEY))).toBe(false)
    fwd.close()
    s.close()
  })

  it('writes the secret nowhere: its source holds no file or log write, and a forwarder to a closed port fails with the reason', async () => {
    const source = await readFile(path.join(__dirname, '..', 'src', 'features', 'live', 'keyforward.ts'), 'utf8')
    expect(source).not.toMatch(/writeFile|appendFile|console\.|process\.env/)
    const closed = net.createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((r) => closed.close(() => r()))
    const fwd = await openForward({ url: `rtmp://127.0.0.1:${port}/live2`, key: KEY })
    const socket = await connectTo(fwd.url)
    const ended = new Promise<void>((r) => socket.on('close', () => r()))
    socket.write(handshake)
    await ended
    expect(fwd.failure()).toMatch(/ECONNREFUSED/)
    expect(fwd.failure()).not.toContain(KEY)
    fwd.close()
    await writeFile(path.join(await tempDir(), 'x'), '')
  })
})

/**
 * Live streaming's pieces: destinations (masking, redaction, the publish address), the composition (edit's graph with
 * the take's tracks as pipes, the bubble where effects puts it), the indicator's text, the MCP tools, and a stream that
 * goes on after its feed or its destination fails (real FFmpeg, a real take in a library).
 */
import { afterAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Library } from '../src/store/library.js'
import { Sessions } from '../src/store/sessions.js'
import { DEFAULT_BUBBLE, bubbleBox } from '../src/features/edit/adapters.js'
import { frameLayer } from '../src/features/edit/bubble-frame.js'
import { clusterAt, compose, initSegment, outputFor, pickInputs } from '../src/features/live/compose.js'
import { DestinationInputSchema, masked, publishUrl, redact, removeDestination, upsertDestination, readDestinations } from '../src/features/live/destinations.js'
import { feature } from '../src/features/live/index.js'
import { LiveStream, reasonFrom, defaultBackoff, type StreamStatus } from '../src/features/live/stream.js'
import { chipFor } from '../web/src/features/live-logic.js'
import { tempDir } from './helpers.js'

const KEY = 'live_abcd1234efgh5678'
const dest = { id: 'd-0a1b2c3d', name: 'YouTube', url: 'rtmps://a.rtmps.youtube.com:443/live2', key: KEY, enabled: true }
const ffmpegOk = (() => {
  const e = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const p = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' })
  return e.status === 0 && e.stdout.includes('libx264') && e.stdout.includes('libvpx') && /\brtmp\b/.test(p.stdout)
})()
const streaming = ffmpegOk ? describe : describe.skip

describe('destinations', () => {
  it('masks a destination: no key, no query', () => {
    const m = masked({ ...dest, url: 'rtmps://live.example.com:443/app?token=SECRET' })
    expect(m).toEqual({ id: dest.id, name: 'YouTube', url: 'rtmps://live.example.com:443/app', enabled: true, keySet: true })
    expect(JSON.stringify(m)).not.toMatch(/SECRET|live_abcd/)
  })

  it('builds the publish address with the key as the last segment, as typed (a Facebook key carries a query)', () => {
    expect(publishUrl(dest)).toBe(`rtmps://a.rtmps.youtube.com:443/live2/${KEY}`)
    expect(publishUrl({ url: 'rtmps://live-api-s.facebook.com:443/rtmp/', key: 'FB-1-0?s_bl=1&s_psm=1' })).toBe('rtmps://live-api-s.facebook.com:443/rtmp/FB-1-0?s_bl=1&s_psm=1')
  })

  it('removes the key and the address from any text, longest first', () => {
    const text = `Error opening output ${publishUrl(dest)}: Connection refused; key ${KEY}; ${dest.url}`
    const clean = redact(text, [dest])
    expect(clean).not.toContain(KEY)
    expect(clean).not.toContain('youtube')
    expect(clean).toContain('Connection refused')
    expect(redact('nothing to hide', [dest])).toBe('nothing to hide')
  })

  it('accepts only rtmp and rtmps addresses without credentials', () => {
    const base = { name: 'x', key: 'k' }
    for (const url of ['rtmp://host/app', 'rtmps://host:443/app']) expect(DestinationInputSchema.safeParse({ ...base, url }).success, url).toBe(true)
    for (const url of ['https://host/app', 'rtmp://user:pw@host/app', 'rtmp://', 'file:///etc/passwd', 'rtmp://host/a b', 'rtmp://host/app\n-i x']) expect(DestinationInputSchema.safeParse({ ...base, url }).success, url).toBe(false)
    expect(DestinationInputSchema.safeParse({ ...base, url: 'rtmp://host/app', key: 'a b' }).success).toBe(false)
  })

  it('keeps destinations in a private file and a change without a key keeps the key', async () => {
    const dataDir = await tempDir()
    const added = await upsertDestination(dataDir, { name: 'A', url: 'rtmp://127.0.0.1:1/live', key: KEY })
    const file = path.join(dataDir, 'live', 'destinations.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    await upsertDestination(dataDir, { id: added.id, name: 'B', url: 'rtmp://127.0.0.1:1/live', enabled: false })
    expect(await readDestinations(dataDir)).toEqual([{ id: added.id, name: 'B', url: 'rtmp://127.0.0.1:1/live', key: KEY, enabled: false }])
    expect(await removeDestination(dataDir, added.id)).toBe(true)
    expect(await removeDestination(dataDir, added.id)).toBe(false)
  })
})

describe('the composition', () => {
  const track = (id: string, kind: 'screen' | 'camera' | 'mic', offset = 0) => ({ id, kind, person: 'Host', host: true, owner: 'host', mime: 'video/webm', startedAt: 0, takeOffsetMs: offset, chunks: 1, bytes: 10, ended: false })

  it('reads the tracks as pipes, with edit\'s graph, the bubble where effects puts it, and no file or network input', () => {
    const inputs = pickInputs([track('host-screen', 'screen'), track('host-camera', 'camera', 120), track('host-mic', 'mic', 40), { ...track('g1-camera', 'camera'), host: false, owner: 'g1' }])
    const made = compose(inputs, DEFAULT_BUBBLE, 720)
    expect(made.pipes.map((t) => t.id)).toEqual(['host-screen', 'host-camera', 'host-mic'])
    const line = made.args.join(' ')
    expect(line).not.toMatch(/-protocol_whitelist|live-track:/)
    expect(line).toContain('-i pipe:3')
    expect(line).toContain('-i pipe:5')
    expect(made.args.filter((a) => a === '-re').length).toBe(3)
    const box = bubbleBox(DEFAULT_BUBBLE, 1280, 720)
    // The frame layer (edit's) reaches beyond the box by its margin; the layer is what is laid at the box's corner minus it.
    const margin = frameLayer({ width: box.width, height: box.height, radius: Math.round(box.radius) }, DEFAULT_BUBBLE.layout.frame.style, DEFAULT_BUBBLE.layout.frame.color, 720)!.margin
    expect(line).toContain(`overlay=${box.x - margin}:${box.y - margin}`)
    expect(made.args.at(-1)).toBe('pipe:1')
    expect(made.args).toEqual(expect.arrayContaining(['libx264', 'aac', 'mpegts']))
  })

  it('shows the camera alone when there is no screen, and no bubble when the camera is part of the picture', () => {
    const cameraOnly = compose(pickInputs([track('host-camera', 'camera'), track('host-mic', 'mic')]), DEFAULT_BUBBLE, 480)
    expect(cameraOnly.pipes.map((t) => t.id)).toEqual(['host-camera', 'host-mic'])
    expect(cameraOnly.args.join(' ')).not.toContain('overlay=')
    const composed = compose(pickInputs([track('host-screen', 'screen'), track('host-camera', 'camera')]), { ...DEFAULT_BUBBLE, hidden: true }, 480)
    expect(composed.pipes.map((t) => t.id)).toEqual(['host-screen'])
  })

  it('has sizes for every height and refuses a take with nothing in it', () => {
    expect(outputFor(480)).toMatchObject({ width: 854, height: 480 })
    expect(outputFor(1080).width).toBe(1920)
    expect(() => compose(pickInputs([]), DEFAULT_BUBBLE, 720)).toThrow(/nothing recorded/)
  })

  it('finds where a piece of a WebM can start', () => {
    const cluster = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0x02])
    const head = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00]), cluster])
    expect(initSegment(head)).toEqual(head.subarray(0, 6))
    expect(initSegment(Buffer.from([1, 2, 3]))).toBeUndefined()
    expect(clusterAt(Buffer.concat([Buffer.from([9, 9]), cluster]))).toBe(2)
    expect(clusterAt(Buffer.from([9, 9]))).toBe(-1)
  })
})

describe('what the record bar says', () => {
  const dst = (state: string, extra: Record<string, unknown> = {}) => ({ id: 'd-1', name: 'YouTube', state, secondsSent: 0, attempts: 0, ...extra })
  const status = (state: StreamStatus['state'], destinations: any[], extra: Record<string, unknown> = {}): StreamStatus => ({ sessionId: 's', state, height: 720, startedAt: 0, destinations, ...extra })

  it('says live with the seconds sent, reconnecting, failed with the reason, ended', () => {
    expect(chipFor(undefined)).toMatchObject({ state: 'off', text: 'Live off' })
    expect(chipFor({ active: true, status: status('starting', [dst('connecting')]) })).toMatchObject({ state: 'connecting', text: 'Live: connecting' })
    expect(chipFor({ active: true, status: status('live', [dst('live', { secondsSent: 65 }), dst('live', { secondsSent: 70 })]) })).toMatchObject({ state: 'live', text: 'Live 1:10' })
    expect(chipFor({ active: true, status: status('reconnecting', [dst('reconnecting', { reason: 'Connection refused' })]) })).toMatchObject({ state: 'reconnecting', text: 'Live: reconnecting' })
    expect(chipFor({ active: true, status: status('failed', [dst('failed')], { reason: 'Connection refused' }) }).text).toBe('Live failed: Connection refused')
    expect(chipFor({ active: false, status: status('stopped', [dst('stopped', { secondsSent: 9 })]) })).toMatchObject({ state: 'stopped', text: 'Live ended 0:09' })
    expect(chipFor({ active: false, error: 'live streaming needs FFmpeg' })).toMatchObject({ state: 'failed', text: 'Live failed: live streaming needs FFmpeg' })
  })

  it('keeps FFmpeg\'s complaint short, without the key, and its backoff growing to 30 s', () => {
    const noise = `[tcp @ 0x1] Connection to tcp://a.example:1935 failed: Connection refused\nError opening output ${publishUrl(dest)}: Connection refused\n`
    expect(reasonFrom(noise, [dest])).toBe('Error opening output [destination]: Connection refused')
    expect([1, 2, 3, 4, 5, 6, 7].map(defaultBackoff)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
  })
})

describe('the MCP tools', () => {
  it('lists, adds, changes and removes destinations without ever returning a key, and reads the status file', async () => {
    const dataDir = await tempDir()
    const tools = new Map<string, (input: any) => Promise<{ content: { text: string }[]; isError?: boolean }>>()
    feature.mcp!({ registerTool: (name: string, _c: unknown, handler: any) => { tools.set(name, handler) } } as unknown as McpServer, { library: new Library(dataDir), dataDir, playerBase: async () => undefined })
    expect([...tools.keys()].sort()).toEqual(['formrec_live_destinations', 'formrec_live_status'])
    const run = async (name: string, input: unknown) => {
      const r = await tools.get(name)!(input)
      expect(r.content[0]!.text).not.toContain(KEY)
      return { ...r, json: r.isError ? undefined : JSON.parse(r.content[0]!.text) }
    }
    const added = await run('formrec_live_destinations', { action: 'add', name: 'Twitch', url: 'rtmp://live.twitch.tv/app', key: KEY })
    expect(added.json.destination).toMatchObject({ name: 'Twitch', keySet: true, enabled: true })
    const id = added.json.destination.id
    expect((await run('formrec_live_destinations', { action: 'list' })).json.destinations).toHaveLength(1)
    expect((await run('formrec_live_destinations', { action: 'update', id, enabled: false })).json.destination.enabled).toBe(false)
    expect((await readDestinations(dataDir))[0]!.key).toBe(KEY)
    const bad = await run('formrec_live_destinations', { action: 'add', name: 'Bad', url: `https://x/${KEY}`, key: KEY })
    expect(bad.isError).toBe(true)
    expect((await run('formrec_live_destinations', { action: 'remove', id })).json).toEqual({ removed: id })
    expect((await run('formrec_live_destinations', { action: 'remove', id })).isError).toBe(true)
    expect((await run('formrec_live_status', {})).json).toEqual({ updatedAt: null, streams: [] })
    await writeFile(path.join(dataDir, 'live', 'status.json'), JSON.stringify({ updatedAt: 't', streams: [{ sessionId: 'a', state: 'live' }, { sessionId: 'b', state: 'failed' }] }))
    expect((await run('formrec_live_status', { sessionId: 'b' })).json.streams).toEqual([{ sessionId: 'b', state: 'failed' }])
  })
})

/** A real WebM (VP8 and Opus). */
function webm(file: string, kind: 'screen' | 'camera' | 'mic', seconds: number): void {
  const video = ['-f', 'lavfi', '-i', `${kind === 'screen' ? 'testsrc2' : 'smptebars'}=size=640x360:rate=30`, '-c:v', 'libvpx', '-b:v', '300k', '-g', '30', '-deadline', 'realtime', '-cpu-used', '8']
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000', '-c:a', 'libopus', '-b:a', '64k']
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...(kind === 'mic' ? audio : video), '-t', String(seconds), file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

const until = async (what: string, check: () => boolean, ms = 45_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timed out waiting for ${what}`)
}

function listen(port: number, out: string): Promise<number> {
  const proc = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${KEY}`, '-c', 'copy', out], { stdio: 'ignore' })
  setTimeout(() => proc.kill('SIGKILL'), 90_000).unref()
  return new Promise((r) => proc.on('close', (c) => r(c ?? -1)))
}

/** A take that is recording in a library, its tracks given the bytes of real WebM files in parts, as the studio uploads. */
async function recordingTake(seconds: number) {
  const dataDir = await tempDir()
  const library = new Library(dataDir)
  const sessions = new Sessions(library)
  const session = await sessions.create('Live logic', 'screen')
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
      const { Readable } = await import('node:stream')
      await sessions.appendChunk(session.id, f.id, 'host', seq, Readable.from([f.data.subarray(n * size, (n + 1) * size)]))
    }
    seq += 1
  }
  return { library, sessions, id: session.id, send, files }
}

streaming('a stream that goes on after failures', () => {
  const pending: LiveStream[] = []
  afterAll(async () => { await Promise.allSettled(pending.map((s) => s.stop(false))) })

  it('shows a destination as failed with its reason after repeated refusals, keeps trying, and leaves the take whole', async () => {
    const take = await recordingTake(14)
    const port = await freePort()
    let last: StreamStatus | undefined
    const stream = new LiveStream({
      ffmpeg: 'ffmpeg', library: take.library, sessions: take.sessions, sessionId: take.id, height: 360,
      destinations: [{ ...dest, id: 'd-aaaaaaaa', url: `rtmp://127.0.0.1:${port}/live` }],
      bubble: async () => DEFAULT_BUBBLE, onStatus: (s) => { last = s }, backoff: () => 100,
    })
    pending.push(stream)
    stream.start()
    for (let n = 0; n < 14; n += 1) {
      await take.send(n, 14)
      await new Promise((r) => setTimeout(r, 1000))
      if (last?.destinations[0]?.state === 'failed') break
    }
    await until('failed', () => last?.destinations[0]?.state === 'failed', 20_000)
    expect(last?.state).toBe('failed')
    expect(last?.destinations[0]!.attempts).toBeGreaterThanOrEqual(6)
    expect(last?.destinations[0]!.reason).toMatch(/refused|failed|error/i)
    expect(JSON.stringify(last)).not.toContain(KEY)
    await stream.stop(false)
    expect(stream.status().state).toBe('stopped')
    const saved = await take.sessions.get(take.id)
    for (const f of take.files) {
      const t = saved.tracks.find((x) => x.id === f.id)!
      expect(t.bytes).toBeGreaterThan(0)
      expect((await stat(take.library.trackFile(take.id, f.id))).size).toBe(t.bytes)
    }
  }, 120_000)

  it('restarts its picture feed when that dies and sends on, from the next cluster of every track', async () => {
    const take = await recordingTake(24)
    const port = await freePort()
    const out1 = path.join(await tempDir(), 'one.flv')
    const out2 = path.join(await tempDir(), 'two.flv')
    let last: StreamStatus | undefined
    const first = listen(port, out1)
    const stream = new LiveStream({
      ffmpeg: 'ffmpeg', library: take.library, sessions: take.sessions, sessionId: take.id, height: 360,
      destinations: [{ ...dest, id: 'd-bbbbbbbb', url: `rtmp://127.0.0.1:${port}/live` }],
      bubble: async () => DEFAULT_BUBBLE, onStatus: (s) => { last = s }, backoff: () => 300,
    })
    pending.push(stream)
    stream.start()
    const playing = (async () => { for (let n = 0; n < 24; n += 1) { await take.send(n, 24); await new Promise((r) => setTimeout(r, 1000)) } })()
    await until('live', () => last?.destinations[0]?.state === 'live')
    ;((stream as unknown as { child: { kill(s: string): void } }).child).kill('SIGKILL')
    await until('the feed to restart', () => last?.state === 'reconnecting')
    await first
    const second = listen(port, out2)
    await until('live again', () => last?.state === 'live' && last.destinations[0]!.state === 'live')
    await playing
    await stream.stop(false)
    await Promise.race([second, new Promise((r) => setTimeout(r, 10_000))])
    const probed = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', out2], { encoding: 'utf8' })
    const streams = (JSON.parse(probed.stdout || '{}').streams ?? []) as { codec_type: string; codec_name: string }[]
    expect(streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264'])
  }, 150_000)
})

/**
 * The live link's pieces: the playlist reader and the codecs of an init segment (the client's, run in Node), the HLS
 * writer on a real feed (fixed names, a short window, old segments deleted, everything removed on stop), the link store
 * (privacy as a share, a password only as a hash, ended links), the slate that carries the feed while a take is paused
 * (a real FFmpeg: the last picture, the note, the timestamps continuing), and a real stream with no destination whose
 * feed keeps coming through a pause. Needs FFmpeg with libx264 and libvpx.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Library } from '../src/store/library.js'
import { Sessions } from '../src/store/sessions.js'
import { DEFAULT_BUBBLE } from '../src/features/edit/adapters.js'
import { encodeArgs } from '../src/features/live/compose.js'
import { FeedClock, readStamp, writeStamp } from '../src/features/live/feedclock.js'
import { hlsArgs, HlsWriter, INIT, liveFileName, liveFolder, liveMime, PLAYLIST, SEGMENT_NAME, WINDOW_SEGMENTS } from '../src/features/live/hls.js'
import { asShare, LinkError, LinkInputSchema, LiveLinks, publicLink } from '../src/features/live/link.js'
import { FeedRing, Packets, slateArgs, slateFilter, lastPicture, TS_PACKET } from '../src/features/live/slate.js'
import { LiveStream, type FeedTap } from '../src/features/live/stream.js'
import { gateFor, Access } from '../src/features/share/access.js'
import { defaultSettings } from '../src/features/share/model.js'
import { checkPassword } from '../src/features/share/store.js'
import { codecsOf, parsePlaylist, pickSegments } from '../web/src/live-hls.js'
import { tempDir } from './helpers.js'

const ffmpegOk = (() => {
  const e = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  return e.status === 0 && e.stdout.includes('libx264') && e.stdout.includes('libvpx')
})()
const real = ffmpegOk ? describe : describe.skip

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 45_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** A real MPEG-TS feed as the composing FFmpeg makes it: H.264 and AAC, a keyframe every two seconds, for `seconds`. */
function feedFile(file: string, seconds: number): void {
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', String(seconds), ...encodeArgs(2500), '-f', 'mpegts', file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
}

describe('the playlist and the codecs, as the page reads them', () => {
  const list = [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:7', '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-MAP:URI="init.mp4"', '#EXTINF:2.000000,', 'seg-7.m4s', '#EXTINF:2.033333,', 'seg-8.m4s', '#EXTINF:1.966667,', 'seg-9.m4s',
  ].join('\n')

  it('reads the init segment, the sequence numbers and the durations, and the end tag', () => {
    const p = parsePlaylist(list)
    expect(p.map).toBe('init.mp4')
    expect(p.firstSeq).toBe(7)
    expect(p.targetS).toBe(2)
    expect(p.segments.map((s) => [s.uri, s.seq, s.durationS])).toEqual([['seg-7.m4s', 7, 2], ['seg-8.m4s', 8, 2.033333], ['seg-9.m4s', 9, 1.966667]])
    expect(p.ended).toBe(false)
    expect(parsePlaylist(`${list}\n#EXT-X-ENDLIST`).ended).toBe(true)
  })

  it('joins two segments from the live edge, then takes only the new ones, and joins again after falling off the window', () => {
    const p = parsePlaylist(list)
    expect(pickSegments(p, undefined).map((s) => s.seq)).toEqual([8, 9])
    expect(pickSegments(p, 8).map((s) => s.seq)).toEqual([9])
    expect(pickSegments(p, 9)).toEqual([])
    expect(pickSegments(p, 2).map((s) => s.seq)).toEqual([8, 9])
    expect(pickSegments(parsePlaylist('#EXTM3U'), undefined)).toEqual([])
  })

  it('says which segments a request may name: the playlist, the init segment and numbered segments only', () => {
    expect(liveFileName(PLAYLIST)).toBe(PLAYLIST)
    expect(liveFileName(INIT)).toBe(INIT)
    expect(liveFileName('seg-0.m4s')).toBe('seg-0.m4s')
    expect(liveFileName('seg-123456789.m4s')).toBe('seg-123456789.m4s')
    for (const bad of ['', '..', '../recording.json', 'seg-.m4s', 'seg-1.m4s/', 'seg-1.m4s\0', 'seg-1234567890.m4s', 'seg-1.mp4', 'track-host-screen.webm', 'index.m3u8.tmp', '%2e%2e', 'SEG-1.m4s', 'seg-a.m4s', 'status']) expect(liveFileName(bad), bad).toBeUndefined()
    expect(SEGMENT_NAME.test('seg-1.m4s')).toBe(true)
    expect(liveMime(PLAYLIST)).toBe('application/vnd.apple.mpegurl')
    expect(liveMime('seg-1.m4s')).toBe('video/mp4')
  })

  it('keeps the take\'s live pictures in a folder of their own', () => {
    expect(liveFolder('/data/recordings/take-1')).toBe('/data/recordings/take-1/live')
    const a = hlsArgs('/data/recordings/take-1/live')
    expect(a).toContain('fmp4')
    expect(a.join(' ')).toContain('delete_segments')
    expect(a.join(' ')).toContain('-c copy')
    expect(a[a.length - 1]).toBe('/data/recordings/take-1/live/index.m3u8')
    expect(a[a.indexOf('-hls_list_size') + 1]).toBe(String(WINDOW_SEGMENTS))
  })
})

describe('the link store', () => {
  it('keeps a link as a share the gates understand, a password only as its hash, and one link per take', async () => {
    const dataDir = await tempDir()
    const links = new LiveLinks(dataDir)
    const made = await links.create('take-1', LinkInputSchema.parse({ privacy: 'password', password: 'open sesame', title: 'Demo' }))
    expect(made.liveId).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(JSON.stringify(publicLink(made))).not.toContain('open sesame')
    expect(JSON.stringify(publicLink(made))).not.toContain(made.password!.hash)
    expect(await readFile(path.join(dataDir, 'live', 'links.json'), 'utf8')).not.toContain('open sesame')
    expect(await checkPassword(made.password, 'open sesame')).toBe(true)
    expect(await checkPassword(made.password, 'nope')).toBe(false)
    await expect(links.create('take-1', LinkInputSchema.parse({}))).rejects.toBeInstanceOf(LinkError)
    // The same gates as /v/: a password link asks for the password, then opens for that browser.
    const access = new Access()
    const share = asShare(made)
    expect(gateFor(access, share, defaultSettings(), {}, new Date())).toBe('password')
    const token = access.grantPassword(share.shareId)
    expect(gateFor(access, share, defaultSettings(), { [`frs_pw_${share.shareId}`]: token }, new Date())).toBeUndefined()
    // A people link opens for the people it names and for nobody else.
    const people = await links.create('take-2', LinkInputSchema.parse({ privacy: 'people', people: ['ana@example.com'], domains: ['team.example.org'] }))
    const verified = (email: string) => ({ email, verified: true })
    expect(gateFor(access, asShare(people), defaultSettings(), {}, new Date(), verified('ana@example.com'))).toBeUndefined()
    expect(gateFor(access, asShare(people), defaultSettings(), {}, new Date(), verified('bo@team.example.org'))).toBeUndefined()
    expect(gateFor(access, asShare(people), defaultSettings(), {}, new Date(), verified('eve@example.net'))).toBe('people')
    expect(gateFor(access, asShare(people), defaultSettings(), {}, new Date())).toBe('people')
    // The records survive a restart; ending a link keeps it as ended.
    const again = new LiveLinks(dataDir)
    expect((await again.get(made.liveId))?.privacy).toBe('password')
    expect((await again.end('take-1'))?.endedAt).toBeDefined()
    expect(await again.active('take-1')).toBeUndefined()
    expect((await again.get(made.liveId))?.endedAt).toBeDefined()
    expect(await again.end('take-1')).toBeUndefined()
    expect((await again.endAll()).map((r) => r.sessionId)).toEqual(['take-2'])
    expect(await again.get('not-a-link-id')).toBeUndefined()
  })

  it('refuses what cannot work: a password link without a password, people without anyone, an unknown field', () => {
    expect(() => LinkInputSchema.parse({ privacy: 'password' })).toThrow(/password/)
    expect(() => LinkInputSchema.parse({ privacy: 'password', password: 'abc' })).toThrow()
    expect(() => LinkInputSchema.parse({ privacy: 'people' })).toThrow(/email or a domain/)
    expect(() => LinkInputSchema.parse({ privacy: 'workspace' })).toThrow()
    expect(() => LinkInputSchema.parse({ privacy: 'link', extra: 1 })).toThrow()
    expect(LinkInputSchema.parse({}).privacy).toBe('link')
  })
})

describe('the feed in packets, and the slate\'s pieces', () => {
  it('passes on whole MPEG-TS packets and keeps the rest for the next chunk', () => {
    const p = new Packets()
    const chunk = (n: number) => Buffer.alloc(n, 0x47)
    expect(p.take(chunk(100))).toBeUndefined()
    expect(p.take(chunk(300))?.length).toBe(TS_PACKET * 2)
    expect(p.take(chunk(TS_PACKET))?.length).toBe(TS_PACKET)
    p.take(chunk(50))
    p.reset()
    expect(p.take(chunk(TS_PACKET))?.length).toBe(TS_PACKET)
  })

  it('keeps the last seconds of the feed and no more', () => {
    let now = 0
    const ring = new FeedRing(1000, 1_000_000, () => now)
    for (let i = 0; i < 10; i += 1) { now = i * 400; ring.push(Buffer.alloc(188, i)) }
    expect(ring.bytes().length).toBeLessThanOrEqual(188 * 4)
    expect(ring.bytes().length).toBeGreaterThanOrEqual(188 * 2)
    ring.clear()
    expect(ring.bytes().length).toBe(0)
  })

  it('writes and reads the 33-bit timestamps of a PES header, markers included', () => {
    for (const value of [0, 1, 90_000, 2 ** 30 - 1, 2 ** 30, 2 ** 32 + 12345, 2 ** 33 - 1]) {
      const b = Buffer.alloc(5)
      writeStamp(b, 0, value, 2)
      expect(readStamp(b, 0), String(value)).toBe(value)
      expect(b[0]! >> 4).toBe(2)
      expect([b[0]! & 1, b[2]! & 1, b[4]! & 1]).toEqual([1, 1, 1])
    }
  })

  it('encodes the slate as the feed is encoded', () => {
    const args = slateArgs({ height: 720, png: '/tmp/x.png', text: true })
    for (const a of encodeArgs(2500)) expect(args).toContain(a)
    expect(args).toContain('mpegts')
    expect(slateFilter(720, true, true)).toContain('drawtext=text=\'Paused\'')
    expect(slateFilter(720, false, true)).not.toContain('drawtext')
    expect(slateFilter(720, true, true)).toContain('drawbox')
  })
})

real('the HLS writer and the slate, on a real feed', () => {
  const pending: HlsWriter[] = []
  afterAll(async () => { await Promise.allSettled(pending.map((w) => w.stop(500))) })

  it('writes fMP4 segments with the fixed names in a short window, deletes old ones as it moves, and removes everything on stop', async () => {
    const work = await tempDir()
    const feed = path.join(work, 'feed.ts')
    feedFile(feed, 26)
    const writer = new HlsWriter('ffmpeg', path.join(work, 'live'))
    pending.push(writer)
    await writer.start()
    const bytes = await readFile(feed)
    // Real time, as the feed arrives: a piece every 100 ms.
    const per = Math.ceil(bytes.length / 260)
    for (let i = 0; i < 260; i += 1) { writer.write(bytes.subarray(i * per, (i + 1) * per)); await sleep(100) }
    expect(await writer.ready()).toBe(true)
    const names = await readdir(path.join(work, 'live'))
    expect(names.every((n) => n === PLAYLIST || n === INIT || SEGMENT_NAME.test(n))).toBe(true)
    expect(names).toContain(INIT)
    const seqs = names.filter((n) => SEGMENT_NAME.test(n)).map((n) => Number(/\d+/.exec(n)![0])).sort((a, b) => a - b)
    expect(seqs.length).toBeLessThanOrEqual(WINDOW_SEGMENTS + 2)
    expect(seqs[0]).toBeGreaterThan(0)
    const list = parsePlaylist(await readFile(path.join(work, 'live', PLAYLIST), 'utf8'))
    expect(list.segments.length).toBeLessThanOrEqual(WINDOW_SEGMENTS)
    expect(list.ended).toBe(false)
    expect(list.segments.every((s) => s.durationS > 1.5 && s.durationS < 2.6)).toBe(true)
    // The init segment says H.264 and AAC, and the pieces play: init plus the segments is a valid fragmented MP4.
    const init = new Uint8Array(await readFile(path.join(work, 'live', INIT)))
    expect(codecsOf(init)).toMatch(/^avc1\.[0-9a-f]{6},mp4a\.40\.2$/)
    const joined = path.join(work, 'joined.mp4')
    await writeFile(joined, Buffer.concat([Buffer.from(init), ...await Promise.all(list.segments.map((s) => readFile(path.join(work, 'live', s.uri))))]))
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', joined], { encoding: 'utf8' })
    const streams = (JSON.parse(probe.stdout).streams as { codec_name: string; width?: number }[])
    expect(streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264'])
    await writer.stop()
    await expect(stat(path.join(work, 'live'))).rejects.toThrow()
  }, 90_000)

  it('makes a slate from the last picture of a feed: same size, H.264 and AAC, the timestamps starting where it is told', async () => {
    const work = await tempDir()
    const feed = path.join(work, 'feed.ts')
    feedFile(feed, 5)
    const png = path.join(work, 'last.png')
    expect(await lastPicture('ffmpeg', await readFile(feed), png)).toBe(true)
    expect((await stat(png)).size).toBeGreaterThan(1000)
    expect(await lastPicture('ffmpeg', Buffer.alloc(10), png)).toBe(false)
    const out = path.join(work, 'slate.ts')
    const proc = spawn('ffmpeg', ['-y', ...slateArgs({ height: 720, png, text: true }).slice(0, -1), out], { stdio: 'ignore' })
    await sleep(4500)
    proc.kill('SIGTERM')
    await new Promise((r) => proc.on('close', r))
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', out], { encoding: 'utf8' })
    const streams = JSON.parse(probe.stdout).streams as { codec_name: string; width?: number; height?: number }[]
    const video = streams.find((s) => s.codec_name === 'h264')!
    expect([video.width, video.height]).toEqual([1280, 720])
    expect(streams.some((s) => s.codec_name === 'aac')).toBe(true)
    // The picture is the feed's last one (dimmed, with the pause mark), not a blank: its bytes carry detail.
    const shot = path.join(work, 'shot.png')
    spawnSync('ffmpeg', ['-y', '-v', 'error', '-ss', '2', '-i', out, '-frames:v', '1', shot])
    expect((await stat(shot)).size).toBeGreaterThan(20_000)
  }, 60_000)

  it('joins producers into one clock: after the first, a producer\'s timestamps start just after the last one sent, audio and video keeping their distance', async () => {
    const work = await tempDir()
    const a = path.join(work, 'a.ts')
    const b = path.join(work, 'b.ts')
    feedFile(a, 4)
    feedFile(b, 4)
    const clock = new FeedClock()
    const first = await readFile(a)
    const second = await readFile(b)
    clock.apply(first)
    clock.next()
    clock.apply(second)
    const joined = path.join(work, 'joined.ts')
    await writeFile(joined, Buffer.concat([first, second]))
    const times = (kind: string): number[] => spawnSync('ffprobe', ['-v', 'error', '-select_streams', kind, '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', joined], { encoding: 'utf8' }).stdout.trim().split('\n').map((l) => Number(l.split(',')[0]))
    const video = times('v:0')
    const audio = times('a:0')
    expect(video.length).toBeGreaterThan(200)
    expect(video).toEqual([...video].sort((x, y) => x - y))
    expect(audio).toEqual([...audio].sort((x, y) => x - y))
    // 4 s and 4 s on one clock: about 8 s from first to last, not 4, and no gap larger than a frame or two at the join.
    expect(video[video.length - 1]! - video[0]!).toBeGreaterThan(7.5)
    expect(video[video.length - 1]! - video[0]!).toBeLessThan(9)
    const gaps = video.slice(1).map((t, i) => t - video[i]!)
    expect(Math.max(...gaps)).toBeLessThan(0.2)
    // The first producer is not touched.
    const untouched = Buffer.from(first)
    new FeedClock().apply(untouched)
    expect(untouched.equals(await readFile(a))).toBe(true)
    // Still a valid stream: it decodes without errors.
    const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', joined, '-f', 'null', '-'], { encoding: 'utf8' })
    expect(decode.stderr.replace(/.*(Continuity|discontinuity).*\n/g, '').trim()).toBe('')
  }, 60_000)
})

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
  const session = await sessions.create('Live link', 'screen')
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

real('a stream with no destination, for the link alone', () => {
  const pending: LiveStream[] = []
  afterAll(async () => { await Promise.allSettled(pending.map((s) => s.stop(false))) })

  it('carries the feed to its tap, goes on through a pause with the slate and the timestamps growing, and sends the composed picture again after', async () => {
    const take = await recordingTake(30)
    const work = await tempDir()
    const writer = new HlsWriter('ffmpeg', liveFolder(take.library.folder(take.id)))
    const fed: { at: number; bytes: number }[] = []
    const tap: FeedTap = { write: (b) => { fed.push({ at: Date.now(), bytes: b.length }); writer.write(b) } }
    const stream = new LiveStream({
      ffmpeg: 'ffmpeg', library: take.library, sessions: take.sessions, sessionId: take.id, height: 360,
      destinations: [], bubble: async () => DEFAULT_BUBBLE, onStatus: () => undefined,
    })
    pending.push(stream)
    await writer.start()
    stream.addTap(tap)
    stream.start()
    const playing = (async () => { for (let n = 0; n < 8; n += 1) { await take.send(n, 30); await sleep(1000) } })()
    await until('the first segment', () => writer.ready(), 40_000)
    expect(stream.status().state).toBe('live')
    expect(stream.destinationCount).toBe(0)
    await playing
    // The take pauses: nothing is recorded, yet segments keep coming.
    const seqNow = async () => Math.max(...(await readdir(writer.dir)).filter((n) => SEGMENT_NAME.test(n)).map((n) => Number(/\d+/.exec(n)![0])))
    const beforePause = await seqNow()
    const bytesBefore = fed.reduce((n, f) => n + f.bytes, 0)
    await take.sessions.control(take.id, 'pause')
    await sleep(12_000)
    expect(await seqNow()).toBeGreaterThanOrEqual(beforePause + 3)
    expect(fed.reduce((n, f) => n + f.bytes, 0)).toBeGreaterThan(bytesBefore + 20_000)
    expect(fed.filter((f) => f.at > Date.now() - 2500).length).toBeGreaterThan(0)
    // The take resumes: the composed picture is back and the segments go on.
    await take.sessions.control(take.id, 'resume')
    const resumed = async () => { for (let n = 8; n < 14; n += 1) { await take.send(n, 30); await sleep(1000) } }
    await resumed()
    const afterResume = await seqNow()
    expect(afterResume).toBeGreaterThan(beforePause + 3)
    // One continuous fragmented MP4 over the whole window: the pieces from before, during and after play in order.
    const dir = writer.dir
    const list = parsePlaylist(await readFile(path.join(dir, PLAYLIST), 'utf8'))
    const joined = path.join(work, 'joined.mp4')
    await writeFile(joined, Buffer.concat([await readFile(path.join(dir, INIT)), ...await Promise.all(list.segments.map((s) => readFile(path.join(dir, s.uri))))]))
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', joined], { encoding: 'utf8' })
    const times = probe.stdout.trim().split('\n').map(Number).filter((n) => Number.isFinite(n))
    expect(times.length).toBeGreaterThan(60)
    const sorted = [...times].sort((a, b) => a - b)
    // Timestamps never go back: the packets, in file order, are in order (no B-frames in this feed).
    expect(times).toEqual(sorted)
    await stream.stop(true)
    await writer.stop()
    await expect(stat(dir)).rejects.toThrow()
    expect(stream.status().state).toBe('stopped')
  }, 150_000)
})

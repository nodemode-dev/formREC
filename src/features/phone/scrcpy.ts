/**
 * Android screen and sound through the scrcpy server (Genymobile/scrcpy, Apache-2.0), against one pinned version.
 * FormRec does not bundle the server: it downloads the release asset once, at first use, into <data>/phone/scrcpy/
 * and accepts it only when its SHA-256 is the one below (the value scrcpy publishes with the release). The client
 * side is written here from scrcpy's doc/develop.md for that version:
 *   adb push <server> /data/local/tmp/formrec-scrcpy.jar
 *   adb forward tcp:<port> localabstract:scrcpy_<scid>
 *   adb shell CLASSPATH=... app_process / com.genymobile.scrcpy.Server 3.3.1 scid=<scid> tunnel_forward=true ...
 * then a video socket and an audio socket are opened, in that order. On the first one the device sends a dummy byte
 * (forward tunnel) and its name (64 bytes); each socket then sends its codec metadata (video: codec id, width, height,
 * 12 bytes; audio: codec id, 4 bytes, where 0 means the device has no audio capture, Android 10 and earlier, and 1
 * that it failed), then packets, each behind a 12-byte header: a u64 whose top bit marks a config packet, the next a
 * key frame, the rest the PTS in microseconds, and a u32 size. Control is off: FormRec only records.
 */
import { createHash, randomInt } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const SCRCPY_VERSION = '3.3.1'
export const SCRCPY_SERVER_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`
export const SCRCPY_SERVER_SHA256 = 'a0f70b20aa4998fbf658c94118cd6c8dab6abbb0647a3bdab344d70bc1ebcbb8'
export const DEVICE_JAR = '/data/local/tmp/formrec-scrcpy.jar'
/** The server is about 90 KB; anything much larger is not it. */
const SERVER_MAX_BYTES = 4 * 1024 * 1024

export const CODEC = { h264: 0x68323634, h265: 0x68323635, av1: 0x61763031, opus: 0x6f707573, aac: 0x00616163, flac: 0x666c6163, raw: 0x00726177 } as const
export const AUDIO_DISABLED = 0
export const AUDIO_FAILED = 1
export const DEVICE_NAME_BYTES = 64
export const HEADER_BYTES = 12
const FLAG_CONFIG = 1n << 63n
const FLAG_KEY = 1n << 62n
const PTS_MASK = FLAG_KEY - 1n
/** A packet larger than this is a broken stream, not a picture. */
export const PACKET_LIMIT = 32 * 1024 * 1024

export interface Packet {
  config: boolean
  key: boolean
  /** Microseconds, from the device's encoder; undefined for config packets. */
  ptsUs?: number
  data: Buffer
}

export function parseHeader(head: Buffer): { config: boolean; key: boolean; ptsUs: number; size: number } {
  if (head.length < HEADER_BYTES) throw new Error('a frame header is 12 bytes')
  const word = head.readBigUInt64BE(0)
  const size = head.readUInt32BE(8)
  return { config: (word & FLAG_CONFIG) !== 0n, key: (word & FLAG_KEY) !== 0n, ptsUs: Number(word & PTS_MASK), size }
}

export function frameHeader(p: { config?: boolean; key?: boolean; ptsUs?: number; size: number }): Buffer {
  const head = Buffer.alloc(HEADER_BYTES)
  let word = BigInt(p.ptsUs ?? 0) & PTS_MASK
  if (p.config) word |= FLAG_CONFIG
  if (p.key) word |= FLAG_KEY
  head.writeBigUInt64BE(word, 0)
  head.writeUInt32BE(p.size, 8)
  return head
}

/** The device name: NUL-padded UTF-8 in 64 bytes. */
export function deviceName(raw: Buffer): string {
  const end = raw.indexOf(0)
  return raw.subarray(0, end < 0 ? raw.length : end).toString('utf8').replace(/[\u0000-\u001f]/g, '').slice(0, 63)
}

export function codecName(id: number): string {
  const found = Object.entries(CODEC).find(([, v]) => v === id)
  return found ? found[0] : `0x${id.toString(16)}`
}

export interface ServerOptions {
  scid: string
  audio: boolean
  /** Longest side in pixels; 0 keeps the device's native size. */
  maxSize?: number
  maxFps?: number
}

/** A scid is 31 random bits, written as eight hex digits (the server reads it in base 16). */
export function newScid(): string {
  return randomInt(1, 0x7fffffff).toString(16).padStart(8, '0')
}

/** The shell command that starts the pinned server: H.264 video, raw 48 kHz stereo PCM sound, no control. */
export function serverCommand(o: ServerOptions): string[] {
  if (!/^[0-9a-f]{8}$/.test(o.scid)) throw new Error('scid must be eight hex digits')
  return [
    `CLASSPATH=${DEVICE_JAR}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
    `scid=${o.scid}`, 'log_level=info', 'tunnel_forward=true', 'control=false', 'cleanup=true',
    'video_codec=h264', 'video_codec_options=i-frame-interval=1',
    `audio=${o.audio ? 'true' : 'false'}`, ...(o.audio ? ['audio_codec=raw'] : []),
    `max_size=${Math.max(0, Math.floor(o.maxSize ?? 0))}`, ...(o.maxFps ? [`max_fps=${Math.floor(o.maxFps)}`] : []),
    'stay_awake=true', 'power_off_on_close=false',
  ]
}

export const socketName = (scid: string): string => `localabstract:scrcpy_${scid}`

/** Reads exact byte counts from a stream; a read past the end rejects. */
export class ByteReader {
  private chunks: Buffer[] = []
  private held = 0
  private ended = false
  private failure: Error | undefined
  private wake: (() => void) | undefined

  constructor(stream: NodeJS.ReadableStream) {
    stream.on('data', (d: Buffer) => { this.chunks.push(d); this.held += d.length; this.poke() })
    stream.on('end', () => { this.ended = true; this.poke() })
    stream.on('close', () => { this.ended = true; this.poke() })
    stream.on('error', (e: Error) => { this.failure = e; this.poke() })
  }

  private poke(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  async take(n: number): Promise<Buffer> {
    while (this.held < n) {
      if (this.failure) throw this.failure
      if (this.ended) throw new Error(this.held === 0 ? 'the stream closed' : 'the stream closed in the middle of a packet')
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks)
    const out = all.subarray(0, n)
    const rest = all.subarray(n)
    this.chunks = rest.length ? [rest] : []
    this.held = rest.length
    return out
  }

  async packet(): Promise<Packet> {
    const head = parseHeader(await this.take(HEADER_BYTES))
    if (head.size > PACKET_LIMIT) throw new Error(`a ${head.size}-byte packet is not a picture`)
    const data = await this.take(head.size)
    return { config: head.config, key: head.key, ...(head.config ? {} : { ptsUs: head.ptsUs }), data }
  }
}

export interface VideoMeta { name: string; codec: string; width: number; height: number }

/** The first socket: the dummy byte, the device name, the video codec metadata. */
export async function readVideoHandshake(r: ByteReader): Promise<VideoMeta> {
  await r.take(1)
  const name = deviceName(await r.take(DEVICE_NAME_BYTES))
  const meta = await r.take(12)
  return { name, codec: codecName(meta.readUInt32BE(0)), width: meta.readUInt32BE(4), height: meta.readUInt32BE(8) }
}

/** The audio socket's codec id: 'raw', or why there is no sound. */
export async function readAudioHandshake(r: ByteReader): Promise<{ codec: string } | { none: string }> {
  const id = (await r.take(4)).readUInt32BE(0)
  if (id === AUDIO_DISABLED) return { none: 'this phone cannot share its sound (Android 11 or later is needed)' }
  if (id === AUDIO_FAILED) return { none: 'the phone could not start sound capture' }
  return { codec: codecName(id) }
}

/** The pinned server, downloaded once and checked; a file that does not match is removed and refused. */
export async function ensureServer(dataDir: string, fetcher: typeof fetch = fetch): Promise<string> {
  const dir = path.join(dataDir, 'phone', 'scrcpy')
  const file = path.join(dir, `scrcpy-server-v${SCRCPY_VERSION}`)
  const have = await readFile(file).catch(() => undefined)
  if (have && sha256(have) === SCRCPY_SERVER_SHA256) return file
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const part = `${file}.part`
  const res = await fetcher(SCRCPY_SERVER_URL, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`the scrcpy server could not be downloaded (HTTP ${res.status})`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > SERVER_MAX_BYTES) throw new Error('the scrcpy server download is larger than expected')
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(part, { mode: 0o600 }))
  const got = await readFile(part)
  if (got.length > SERVER_MAX_BYTES || sha256(got) !== SCRCPY_SERVER_SHA256) {
    await rm(part, { force: true })
    throw new Error('the downloaded scrcpy server does not match its published SHA-256; it was not used')
  }
  await rename(part, file)
  return file
}

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** A free loopback port for the adb forward. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

/**
 * Connect to the forwarded port until the server answers. adb accepts a forward connection before the device side
 * listens and then closes it, so a socket that closes without its first byte is tried again.
 */
export async function connectFirst(port: number, deadlineMs = 10_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<{ socket: net.Socket; reader: ByteReader; meta: VideoMeta }> {
  const until = Date.now() + deadlineMs
  let last: Error = new Error('the phone did not answer')
  while (Date.now() < until) {
    const socket = await new Promise<net.Socket | undefined>((resolve) => {
      const s = net.connect(port, '127.0.0.1')
      s.once('connect', () => resolve(s))
      s.once('error', (e) => { last = e; resolve(undefined) })
    })
    if (socket) {
      const reader = new ByteReader(socket)
      try {
        return { socket, reader, meta: await readVideoHandshake(reader) }
      } catch (error) {
        last = error as Error
        socket.destroy()
      }
    }
    await sleep(200)
  }
  throw new Error(`the scrcpy server did not start on the phone: ${last.message}`)
}

export async function connectNext(port: number): Promise<{ socket: net.Socket; reader: ByteReader }> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1')
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
  return { socket, reader: new ByteReader(socket) }
}

/**
 * The native phone apps' upload (apps/ios, apps/android; the wire contract is apps/mobile-api.md). A native app
 * records the screen to H.264 and AAC in an MP4 file and sends it as an ordered byte stream, in chunks, over the same
 * pairing and the same cookie as the phone page. Unlike a browser take it is one file, not WebM tracks: the chunks are
 * appended to <data>/phone/native/<id>/data.part and, on complete, handed to the library's importer (importVideo), so
 * the recording is made, remuxed with a seek index and probed exactly like any imported MP4. Under /phone/api/native:
 *   POST /uploads                      { mode, title?, source? } -> { id, next: 0, chunkLimit }
 *   GET  /uploads/:id                  { id, state, next, bytes }   (to resume after a drop)
 *   POST /uploads/:id/chunks?seq=n     body = the next bytes of the MP4 -> { accepted, next, bytes }
 *   POST /uploads/:id/complete         { title?, durationMs? } -> { id, title, durationMs } (repeating it answers the same)
 *   POST /uploads/:id/discard          remove the unfinished upload
 * Chunks follow the browser rule: seq below the count held is acknowledged and ignored, above it is refused with the
 * count held, so a lost reply never duplicates or skips bytes. Either one fragmented MP4 sent as it records (the
 * initialization segment first, then each fragment), or a finished MP4 sliced after the stop, is accepted: the bytes
 * only have to concatenate into the file.
 */
import type { IncomingMessage } from 'node:http'
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rm, stat, truncate } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { MAX_TAKE_MS } from '../../model/session.js'
import { atomicWrite, type Library } from '../../store/library.js'
import { CHUNK_LIMIT, SessionError } from '../../store/sessions.js'
import { UPLOAD_LIMIT } from '../../server/http.js'
import { importVideo } from '../library/media.js'
import { LibraryError } from '../library/store.js'
import { OPEN_TAKES } from './takes.js'

export const NativeModeSchema = z.enum(['screen', 'camera', 'audio'])
export const NewNativeSchema = z.object({
  mode: NativeModeSchema,
  title: z.string().trim().min(1).max(200).optional(),
  source: z.enum(['ios-broadcast', 'android-projection', 'other']).default('other'),
})
export const CompleteNativeSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  durationMs: z.number().min(0).max(MAX_TAKE_MS).optional(),
})

const MetaSchema = z.object({
  id: z.string(),
  device: z.string(),
  deviceName: z.string(),
  mode: NativeModeSchema,
  title: z.string(),
  source: z.string(),
  createdAt: z.string(),
  chunks: z.number().int().min(0),
  bytes: z.number().int().min(0),
  recording: z.object({ id: z.string(), title: z.string(), durationMs: z.number() }).optional(),
})
type Meta = z.infer<typeof MetaSchema>

const UPLOAD_ID = /^n[a-f0-9]{24}$/
export const isUploadId = (value: string): boolean => UPLOAD_ID.test(value)

/** An MP4 starts with a box whose type, at byte 4, is ftyp (ISO 14496-12); anything else is not what a native app sends. */
async function looksLikeMp4(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) return false
  try {
    const head = Buffer.alloc(12)
    const { bytesRead } = await handle.read(head, 0, 12, 0)
    return bytesRead >= 12 && head.toString('latin1', 4, 8) === 'ftyp'
  } finally {
    await handle.close()
  }
}

const ffmpegCmd = (): string => process.env['FORMREC_FFMPEG'] || 'ffmpeg'
const ffprobeCmd = (): string => process.env['FORMREC_FFPROBE'] || 'ffprobe'

function runTool(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { if (out.length < 100_000) out += d.toString('utf8') })
    child.on('error', () => resolve({ code: -1, out }))
    child.on('close', (code) => resolve({ code: code ?? -1, out }))
  })
}

/**
 * A broadcast from iOS carries the app's sound and the microphone as two audio tracks (the microphone's is empty when
 * the person left it off), and a browser plays only the first. When FFmpeg is here and the file has more than one
 * audio track, the tracks that hold sound are mixed into one AAC track, or the one that holds sound is kept alone, and
 * the picture is copied; otherwise the file is imported as it is. Returns the file to import and whether it is new.
 */
export async function mixedAudio(file: string): Promise<{ file: string; made: boolean }> {
  const streams = await runTool(ffprobeCmd(), ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file])
  const audio = streams.code === 0 ? streams.out.split('\n').map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number) : []
  if (audio.length < 2) return { file, made: false }
  const packets = await runTool(ffprobeCmd(), ['-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=stream_index', '-of', 'csv=p=0', file])
  const held = new Set(packets.out.split('\n').map((l) => Number(l.trim())).filter((n) => Number.isInteger(n)))
  const sound = audio.filter((index) => held.has(index))
  const out = `${file}.mixed.mp4`
  const picture = ['-map', '0:v?', '-c:v', 'copy']
  const args =
    sound.length >= 2
      ? ['-filter_complex', `${sound.map((i) => `[0:${i}]`).join('')}amix=inputs=${sound.length}:duration=longest:normalize=0[a]`, ...picture, '-map', '[a]', '-c:a', 'aac']
      : sound.length === 1
        ? [...picture, '-map', `0:${sound[0]}`, '-c:a', 'copy']
        : [...picture, '-an']
  const mixed = await runTool(ffmpegCmd(), ['-v', 'error', '-y', '-i', file, ...args, out])
  return mixed.code === 0 ? { file: out, made: true } : { file, made: false }
}

export class NativeUploads {
  private readonly root: string
  private readonly chain = new Map<string, Promise<unknown>>()

  constructor(private readonly library: Library, dataDir: string) {
    this.root = path.join(dataDir, 'phone', 'native')
  }

  private dir(id: string): string {
    if (!isUploadId(id)) throw new SessionError(404, 'no such upload')
    return path.join(this.root, id)
  }

  private async read(id: string, device: string): Promise<Meta> {
    const meta = await readFeatureJsonAt(path.join(this.dir(id), 'meta.json'))
    if (!meta || meta.device !== device) throw new SessionError(404, 'no such upload')
    return meta
  }

  /** One writer at a time per upload. */
  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.chain.get(id) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.chain.set(id, run)
    return run.finally(() => { if (this.chain.get(id) === run) this.chain.delete(id) })
  }

  async ofDevice(device: string): Promise<Meta[]> {
    const names = await readdir(this.root).catch(() => [] as string[])
    const all = await Promise.all(names.filter(isUploadId).map((n) => readFeatureJsonAt(path.join(this.root, n, 'meta.json'))))
    return all.filter((m): m is Meta => Boolean(m) && m!.device === device && !m!.recording)
  }

  async create(device: { id: string; name: string }, input: z.infer<typeof NewNativeSchema>, now: Date): Promise<Meta> {
    if ((await this.ofDevice(device.id)).length >= OPEN_TAKES) throw new SessionError(429, `finish or discard your earlier uploads first (a phone may keep ${OPEN_TAKES} unfinished)`)
    const id = `n${randomBytes(12).toString('hex')}`
    const meta: Meta = {
      id, device: device.id, deviceName: device.name, mode: input.mode, source: input.source, createdAt: now.toISOString(),
      title: input.title ?? `${input.mode === 'audio' ? 'Audio' : 'Screen'} recording by ${device.name}`,
      chunks: 0, bytes: 0,
    }
    await mkdir(this.dir(id), { recursive: true, mode: 0o700 })
    await this.write(meta)
    return meta
  }

  async get(device: string, id: string): Promise<Meta> {
    return this.read(id, device)
  }

  append(device: string, id: string, seq: number, body: IncomingMessage): Promise<{ accepted: boolean; next: number; bytes: number }> {
    return this.serial(id, async () => {
      const meta = await this.read(id, device).catch((error: unknown) => { body.resume(); throw error })
      if (meta.recording) { body.resume(); throw new SessionError(409, 'that upload is complete', { final: true }) }
      if (seq < meta.chunks) { body.resume(); return { accepted: false, next: meta.chunks, bytes: meta.bytes } }
      if (seq > meta.chunks) { body.resume(); throw new SessionError(409, `expected chunk ${meta.chunks}, got ${seq}`, { next: meta.chunks }) }
      const part = path.join(this.dir(id), 'data.part')
      const room = Math.min(CHUNK_LIMIT, UPLOAD_LIMIT - meta.bytes)
      if (room <= 0) { body.resume(); throw new SessionError(413, 'this upload has reached its size limit', { final: true }) }
      // A chunk whose meta.json could not be written is sent again: what it left in the file goes first.
      const held = (await stat(part).catch(() => undefined))?.size ?? 0
      if (held > meta.bytes) await truncate(part, meta.bytes)
      let written = 0
      const counter = new Transform({
        transform(chunk: Buffer, _enc, done) {
          written += chunk.length
          done(written > room ? new SessionError(413, `a chunk may hold at most ${room} bytes`) : null, chunk)
        },
      })
      try {
        await pipeline(body, counter, createWriteStream(part, { flags: 'a', mode: 0o600 }))
      } catch (error) {
        await truncate(part, meta.bytes).catch(() => undefined)
        throw error
      }
      if (written === 0) throw new SessionError(400, 'a chunk has bytes')
      if (meta.chunks === 0 && !(await looksLikeMp4(part))) {
        await rm(part, { force: true })
        throw new SessionError(415, 'the first chunk must start an MP4 file (ftyp box)', { final: true })
      }
      const next = { ...meta, chunks: meta.chunks + 1, bytes: meta.bytes + written }
      await this.write(next)
      return { accepted: true, next: next.chunks, bytes: next.bytes }
    })
  }

  /** Make the recording from the bytes held. Calling it again answers the recording it already made. */
  complete(device: string, id: string, input: z.infer<typeof CompleteNativeSchema>, now: Date): Promise<NonNullable<Meta['recording']>> {
    return this.serial(id, async () => {
      const meta = await this.read(id, device)
      if (meta.recording) return meta.recording
      const part = path.join(this.dir(id), 'data.part')
      const size = (await stat(part).catch(() => undefined))?.size ?? 0
      if (size === 0 || size !== meta.bytes) throw new SessionError(409, 'no bytes yet; send the chunks first')
      const title = (input.title ?? meta.title).slice(0, 200)
      const source = await mixedAudio(part)
      let result
      try {
        result = await importVideo(this.library, createReadStream(source.file), `${title}.mp4`, { title, now })
      } catch (error) {
        if (error instanceof LibraryError) throw new SessionError(error.status, error.message)
        throw error
      } finally {
        if (source.made) await rm(source.file, { force: true })
      }
      const recording = { id: result.recording.id, title: result.recording.title, durationMs: result.recording.durationMs }
      await this.write({ ...meta, recording })
      await rm(part, { force: true })
      return recording
    })
  }

  discard(device: string, id: string): Promise<void> {
    return this.serial(id, async () => {
      const meta = await this.read(id, device)
      if (meta.recording) throw new SessionError(409, 'that upload is complete')
      await rm(this.dir(id), { recursive: true, force: true })
    })
  }

  private write(meta: Meta): Promise<void> {
    return atomicWrite(path.join(this.dir(meta.id), 'meta.json'), `${JSON.stringify(meta)}\n`)
  }
}

async function readFeatureJsonAt(file: string): Promise<Meta | undefined> {
  try {
    return MetaSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return undefined
  }
}

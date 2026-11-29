/**
 * The host microphone's lossless master (the studio's Voice master preset): a 24-bit WAV written beside the Opus
 * track while the take records. It is not one of the session's tracks, so the player, the exports and the transcript
 * keep using the Opus track and nothing plays twice; it is the file for voice training and for a later mix.
 *
 * Chunks arrive in order like a track's (seq, a repeat accepted without writing, a gap refused with the number
 * expected) and are appended to one fixed file name in the take's folder; the request never names a file. The first
 * chunk must start with the canonical header shared/wav.ts writes. The header goes out with its sizes unknown, so the
 * end of the take writes the real ones; a take that never ended still reads to the end of the file.
 */
import { createWriteStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform, type Readable } from 'node:stream'
import { z } from 'zod'
import { readSidecar, writeSidecar } from '../features/store.js'
import type { Library } from '../store/library.js'
import { CHUNK_LIMIT, SessionError, type ChunkResult, type Sessions } from '../store/sessions.js'
import { MAX_WAV_DATA, parseWavHeader, sizeFields, WAV_HEADER_BYTES, wavDurationMs, type WavFormat } from '../../shared/wav.js'

export const MASTER_FILE = 'master-host-mic.wav' as const
/** The sidecar that follows the master's upload (master.json beside session.json). */
const SIDECAR = 'master'

export const MasterStateSchema = z.object({
  chunks: z.number().int().min(0),
  bytes: z.number().int().min(0),
  ended: z.boolean(),
  durationMs: z.number().min(0).optional(),
  format: z.object({ sampleRate: z.number().int(), channels: z.number().int(), bitsPerSample: z.union([z.literal(16), z.literal(24), z.literal(32)]) }).optional(),
})
export type MasterState = z.infer<typeof MasterStateSchema>

const EMPTY: MasterState = { chunks: 0, bytes: 0, ended: false }

/** What recording.json says about the master once the take is saved. */
export interface MasterInfo { file: typeof MASTER_FILE; bytes: number; durationMs: number; complete: boolean; sampleRate: number; bitsPerSample: number; channels: number }

export async function readMasterState(library: Library, id: string): Promise<MasterState | undefined> {
  return readSidecar(library, id, SIDECAR, MasterStateSchema)
}

/** Writes per take are serialised, so chunks land in order and the state file follows them. */
export class Masters {
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly sessions: Sessions) {}

  private get library(): Library {
    return this.sessions.library
  }

  file(id: string): string {
    return path.join(this.library.folder(id), MASTER_FILE)
  }

  append(id: string, seq: number, body: Readable): Promise<ChunkResult> {
    return this.serial(id, async () => {
      await this.writable(id)
      const state = (await readMasterState(this.library, id)) ?? EMPTY
      if (seq < state.chunks) {
        body.resume()
        return { accepted: false, next: state.chunks, bytes: state.bytes }
      }
      if (seq > state.chunks) {
        body.resume()
        throw new SessionError(409, `expected chunk ${state.chunks}, got ${seq}`, { next: state.chunks })
      }
      if (state.ended) {
        body.resume()
        throw new SessionError(409, 'the master has ended', { final: true })
      }
      const room = WAV_HEADER_BYTES + MAX_WAV_DATA - state.bytes
      const data = await readLimited(body, Math.min(CHUNK_LIMIT, room))
      if (data.length === 0) return { accepted: false, next: state.chunks, bytes: state.bytes }
      let format = state.format
      if (state.bytes === 0) {
        const head = parseWavHeader(new Uint8Array(data.buffer, data.byteOffset, data.length))
        if (!head) throw new SessionError(415, 'the master must start with a PCM WAV header')
        format = { sampleRate: head.sampleRate, channels: head.channels, bitsPerSample: head.bitsPerSample }
      }
      await appendTo(this.file(id), data)
      const next: MasterState = { ...state, chunks: state.chunks + 1, bytes: state.bytes + data.length, ...(format ? { format } : {}) }
      await writeSidecar(this.library, id, SIDECAR, MasterStateSchema, next)
      return { accepted: true, next: next.chunks, bytes: next.bytes }
    })
  }

  /** The take's master is complete: write its real sizes and remember its length. */
  end(id: string, durationMs: number): Promise<MasterState> {
    return this.serial(id, async () => {
      await this.writable(id)
      const state = (await readMasterState(this.library, id)) ?? EMPTY
      if (state.bytes > 0) await fixSizes(this.file(id))
      const next: MasterState = { ...state, ended: true, durationMs: Math.round(durationMs) }
      return writeSidecar(this.library, id, SIDECAR, MasterStateSchema, next)
    })
  }

  private async writable(id: string): Promise<void> {
    const s = await this.sessions.get(id)
    if (s.state === 'saved' || s.state === 'saving') throw new SessionError(409, 'this session is saved; nothing more can be added', { final: true })
    if (s.state === 'ready') throw new SessionError(409, 'the take has not started')
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    const tail = run.catch(() => undefined)
    this.locks.set(key, tail)
    void tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key) })
    return run
  }
}

/** Write the RIFF and data sizes of a WAV file from its length on disk. */
export async function fixSizes(file: string): Promise<number> {
  const handle = await open(file, 'r+')
  try {
    const { size } = await handle.stat()
    if (size < WAV_HEADER_BYTES) return size
    const { riff, data } = sizeFields(size)
    const field = Buffer.alloc(4)
    field.writeUInt32LE(riff)
    await handle.write(field, 0, 4, 4)
    field.writeUInt32LE(data)
    await handle.write(field, 0, 4, 40)
    return size
  } finally {
    await handle.close()
  }
}

/**
 * At save: the master as it is on disk (its sizes written, whether its end arrived), or undefined when the take has
 * none. The length is the file's own, from its bytes, not the client's word.
 */
export async function finishMaster(library: Library, id: string): Promise<MasterInfo | undefined> {
  const state = await readMasterState(library, id).catch(() => undefined)
  if (!state?.format || state.bytes === 0) return undefined
  const file = path.join(library.folder(id), MASTER_FILE)
  const size = await stat(file).then((s) => s.size, () => 0)
  if (size <= WAV_HEADER_BYTES) return undefined
  await fixSizes(file)
  const format: WavFormat = state.format
  return { file: MASTER_FILE, bytes: size, durationMs: wavDurationMs(format, size - WAV_HEADER_BYTES), complete: state.ended, ...format }
}

async function readLimited(body: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length
      if (size > limit) return done(new SessionError(413, `a chunk may be at most ${limit} bytes`))
      chunks.push(chunk)
      done()
    },
  })
  await pipeline(body, counter)
  return Buffer.concat(chunks)
}

function appendTo(file: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(file, { flags: 'a', mode: 0o600 })
    out.on('error', reject)
    out.end(data, resolve)
  })
}

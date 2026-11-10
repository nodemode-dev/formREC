/**
 * Optional at-rest sealing of media on a relay (FORMREC_RELAY_SEAL_KEY, 32 bytes, base64). A sealed file is
 *   header (32 bytes): "FRSEAL01", a random 16-byte salt, the plain size as an unsigned 64-bit big-endian number
 *   chunks: the plain bytes in 64 KiB pieces, each AES-256-GCM sealed (16-byte tag after it) with
 *           key   = HKDF-SHA256(sealKey, salt, "formrec-relay-seal-v1")  (a key per file)
 *           nonce = first 8 bytes of the salt, then the chunk index as an unsigned 32-bit big-endian number
 *           aad   = the header
 * so a ranged read opens only the chunks it needs, and a chunk moved, cut or edited fails its tag. The share page's
 * media and downloads still stream with Range: server/files.ts sendFile asks the opener (setFileOpener) first.
 * Everything that is not media (records, logs, settings, staged uploads) is sealed by store/sealed.ts in a small-file
 * format with its own magic ("FRSEALJ1"), using fileKey below for its per-file key.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FileSource } from '../server/files.js'

export const CHUNK = 64 * 1024
const TAG = 16
const HEADER = 32
const MAGIC = Buffer.from('FRSEAL01')

export function parseSealKey(value: string): Buffer {
  const key = Buffer.from(value.trim(), 'base64')
  if (key.length !== 32) throw new Error('FORMREC_RELAY_SEAL_KEY must be 32 bytes, base64 (openssl rand -base64 32)')
  return key
}

/** The key of one sealed file (media here, small files in store/sealed.ts), derived from the seal key and the file's salt. */
export function fileKey(sealKey: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', sealKey, salt, 'formrec-relay-seal-v1', 32))
}

function nonce(salt: Buffer, index: number): Buffer {
  const n = Buffer.alloc(12)
  salt.copy(n, 0, 0, 8)
  n.writeUInt32BE(index, 8)
  return n
}

function header(salt: Buffer, plainSize: number): Buffer {
  const h = Buffer.alloc(HEADER)
  MAGIC.copy(h, 0)
  salt.copy(h, 8)
  h.writeBigUInt64BE(BigInt(plainSize), 24)
  return h
}

/** Pieces of exactly CHUNK bytes (the last may be shorter) from a stream of any piece sizes. */
async function* pieces(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let held: Buffer[] = []
  let size = 0
  for await (const part of source) {
    held.push(part)
    size += part.length
    while (size >= CHUNK) {
      const all = Buffer.concat(held)
      yield all.subarray(0, CHUNK)
      const rest = all.subarray(CHUNK)
      held = rest.length ? [rest] : []
      size = rest.length
    }
  }
  if (size > 0) yield Buffer.concat(held)
}

/**
 * Seal src into dest (dest is written whole; the caller renames it into place). A source that is not plain on disk (a
 * staged upload kept sealed by store/sealed.ts) gives its plain size and a reader of its plain bytes.
 */
export async function sealFile(src: string, dest: string, sealKey: Buffer, from?: { size: number; read(): AsyncIterable<Buffer> }): Promise<void> {
  const plainSize = from?.size ?? (await stat(src)).size
  const salt = randomBytes(16)
  const head = header(salt, plainSize)
  const key = fileKey(sealKey, salt)
  async function* out(): AsyncGenerator<Buffer> {
    yield head
    let index = 0
    for await (const piece of pieces(from ? from.read() : createReadStream(src, { highWaterMark: CHUNK }))) {
      const cipher = createCipheriv('aes-256-gcm', key, nonce(salt, index), { authTagLength: TAG })
      cipher.setAAD(head)
      yield Buffer.concat([cipher.update(piece), cipher.final(), cipher.getAuthTag()])
      index += 1
    }
  }
  await pipeline(Readable.from(out()), createWriteStream(dest, { mode: 0o600 }))
}

/** Whether a file starts with the seal magic. */
export async function isSealed(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) return false
  try {
    const buf = Buffer.alloc(MAGIC.length)
    const { bytesRead } = await handle.read(buf, 0, MAGIC.length, 0)
    return bytesRead === MAGIC.length && buf.equals(MAGIC)
  } finally {
    await handle.close()
  }
}

/** A sealed file as something sendFile can serve with ranges; undefined when the file is not sealed. */
export async function openSealed(file: string, sealKey: Buffer | undefined): Promise<FileSource | undefined> {
  if (!(await isSealed(file))) return undefined
  if (!sealKey) throw new Error('this file is sealed and the relay has no seal key')
  const handle = await open(file, 'r')
  const head = Buffer.alloc(HEADER)
  await handle.read(head, 0, HEADER, 0)
  const { size: fileSize } = await handle.stat()
  await handle.close()
  const salt = head.subarray(8, 24)
  const plainSize = Number(head.readBigUInt64BE(24))
  const chunks = Math.ceil(plainSize / CHUNK)
  if (fileSize !== HEADER + plainSize + chunks * TAG) throw new Error('a sealed file is cut short')
  const key = fileKey(sealKey, salt)
  const frame = (i: number): number => (i < chunks - 1 ? CHUNK : plainSize - (chunks - 1) * CHUNK) + TAG
  return {
    size: plainSize,
    read(range) {
      const start = range?.start ?? 0
      const end = range?.end ?? plainSize - 1
      if (plainSize === 0 || start > end) return Readable.from([])
      const first = Math.floor(start / CHUNK)
      const last = Math.floor(end / CHUNK)
      const from = HEADER + first * (CHUNK + TAG)
      const to = Math.min(fileSize, HEADER + (last + 1) * (CHUNK + TAG)) - 1
      async function* plain(): AsyncGenerator<Buffer> {
        let index = first
        let held: Buffer[] = []
        let size = 0
        for await (const part of createReadStream(file, { start: from, end: to })) {
          held.push(part as Buffer)
          size += (part as Buffer).length
          while (index <= last && size >= frame(index)) {
            const all = Buffer.concat(held)
            const n = frame(index)
            const sealed = all.subarray(0, n)
            const rest = all.subarray(n)
            held = rest.length ? [rest] : []
            size = rest.length
            const d = createDecipheriv('aes-256-gcm', key, nonce(salt, index), { authTagLength: TAG })
            d.setAAD(head)
            d.setAuthTag(sealed.subarray(n - TAG))
            const clear = Buffer.concat([d.update(sealed.subarray(0, n - TAG)), d.final()])
            const lo = index === first ? start - first * CHUNK : 0
            const hi = index === last ? end - last * CHUNK + 1 : clear.length
            yield clear.subarray(lo, hi)
            index += 1
          }
        }
        if (index <= last) throw new Error('a sealed file is cut short')
      }
      return Readable.from(plain())
    },
  }
}

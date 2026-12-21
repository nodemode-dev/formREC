/**
 * The one seam through which a relay reads and writes everything that is not media: JSON records, sidecars, logs,
 * captions, small images. A data folder is "sealed" when the relay registers its seal key for it (setJsonSealer, next to
 * server/files.ts setFileOpener); every file under it is then written sealed and read open by atomicWrite, appendText,
 * readText and readBytes. Without a key nothing here changes a byte, and a folder that was never sealed behaves as always.
 * The format reuses relay/seal.ts's key derivation and header layout with its own magic, so a media file and a small
 * file can never be confused:
 *   header (32 bytes): "FRSEALJ1", a random 16-byte salt, 8 zero bytes
 *   records, any number: ciphertext length (u32 big endian), a random 12-byte nonce, the ciphertext, a 16-byte tag, with
 *            key = HKDF-SHA256(sealKey, salt, "formrec-relay-seal-v1")  (a key per file)  and  aad = the header
 * A whole file is one record; an appended log (the journal, the share events, the activity log) gains one record per
 * append, so an append never reads the file. The plain bytes of a file are its records' plain bytes in order. A plain
 * file written before the key was set is read as it is and sealed in place by sealTree at start.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileKey, sealFile } from '../relay/seal.js'
import type { FileSource } from '../server/files.js'

const MAGIC = Buffer.from('FRSEALJ1')
const HEADER = 32
const TAG = 16
const NONCE = 12

const roots = new Map<string, Buffer>()

/** Register (or, with no key, forget) the seal key for every file under root. */
export function setJsonSealer(root: string, key: Buffer | undefined): void {
  const resolved = path.resolve(root)
  if (key) roots.set(resolved, key)
  else roots.delete(resolved)
}

let secretKey: ((file: string, create: boolean) => Buffer | undefined) | undefined

/** Register what gives the key of a file that holds secrets, outside a sealed folder (store/secret-files.ts). */
export function setSecretKey(fn: typeof secretKey): void {
  secretKey = fn
}

/** The seal key of the folder a file sits in, when that folder is sealed; else the key of a file that holds secrets. */
export function sealKeyFor(file: string, create = false): Buffer | undefined {
  const target = path.resolve(file)
  let best: string | undefined
  for (const root of roots.keys()) {
    if ((target === root || target.startsWith(root + path.sep)) && (best === undefined || root.length > best.length)) best = root
  }
  return best === undefined ? secretKey?.(target, create) : roots.get(best)
}

export function isSmallSealed(head: Uint8Array): boolean {
  return head.length >= MAGIC.length && Buffer.from(head.subarray(0, MAGIC.length)).equals(MAGIC)
}

function newHeader(): { head: Buffer; salt: Buffer } {
  const salt = randomBytes(16)
  const head = Buffer.alloc(HEADER)
  MAGIC.copy(head, 0)
  salt.copy(head, 8)
  return { head, salt }
}

function record(key: Buffer, head: Buffer, plain: Uint8Array): Buffer {
  const nonce = randomBytes(NONCE)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG })
  cipher.setAAD(head)
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length)
  return Buffer.concat([len, nonce, body, cipher.getAuthTag()])
}

/** A whole sealed file for these plain bytes. */
export function sealBytes(sealKey: Buffer, plain: Uint8Array): Buffer {
  const { head, salt } = newHeader()
  return Buffer.concat([head, record(fileKey(sealKey, salt), head, plain)])
}

/** The plain bytes of a sealed file's content; throws on a wrong key, an edited record or a cut file. */
export function openBytes(sealKey: Buffer | undefined, sealed: Buffer): Buffer {
  if (!sealKey) throw new Error('this file is sealed and the relay has no seal key')
  if (sealed.length < HEADER) throw new Error('a sealed file is cut short')
  const head = sealed.subarray(0, HEADER)
  const key = fileKey(sealKey, head.subarray(8, 24))
  const out: Buffer[] = []
  let pos = HEADER
  while (pos < sealed.length) {
    if (pos + 4 > sealed.length) throw new Error('a sealed file is cut short')
    const n = sealed.readUInt32BE(pos)
    const end = pos + 4 + NONCE + n + TAG
    if (end > sealed.length) throw new Error('a sealed file is cut short')
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(pos + 4, pos + 4 + NONCE), { authTagLength: TAG })
    decipher.setAAD(head)
    decipher.setAuthTag(sealed.subarray(end - TAG, end))
    out.push(decipher.update(sealed.subarray(pos + 4 + NONCE, end - TAG)), decipher.final())
    pos = end
  }
  return Buffer.concat(out)
}

/** Read a file's plain bytes: a sealed small file is opened, anything else comes back as it is. */
export async function readBytes(file: string): Promise<Buffer> {
  const raw = await readFile(file)
  return isSmallSealed(raw) ? openBytes(sealKeyFor(file), raw) : raw
}

export async function readText(file: string): Promise<string> {
  return (await readBytes(file)).toString('utf8')
}

/** Write a file atomically and privately; sealed when its folder is. */
export async function writeAtomic(file: string, data: string | Uint8Array, randomTail: string = randomBytes(4).toString('hex')): Promise<void> {
  const key = sealKeyFor(file, true)
  const tmp = `${file}.${randomTail}.tmp`
  const bytes = typeof data === 'string' ? Buffer.from(data) : data
  await writeFile(tmp, key ? sealBytes(key, bytes) : bytes, { mode: 0o600 })
  await rename(tmp, file)
}

const tails = new Map<string, Promise<unknown>>()

/** Append text to a log, one record at a time per file; a log that is not sealed yet (or a folder that is not) stays plain. */
export function appendText(file: string, text: string | Uint8Array): Promise<void> {
  const run = (tails.get(file) ?? Promise.resolve()).catch(() => undefined).then(() => appendNow(file, text))
  tails.set(file, run)
  return run.finally(() => {
    if (tails.get(file) === run) tails.delete(file)
  })
}

async function appendNow(file: string, text: string | Uint8Array): Promise<void> {
  const key = sealKeyFor(file)
  if (!key) {
    await appendFile(file, text, { mode: 0o600 })
    return
  }
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) {
    await writeAtomicNew(file, sealBytes(key, Buffer.from(text)))
    return
  }
  const head = Buffer.alloc(HEADER)
  const { bytesRead } = await handle.read(head, 0, HEADER, 0).finally(() => handle.close())
  if (bytesRead === HEADER && isSmallSealed(head)) {
    await appendFile(file, record(fileKey(key, head.subarray(8, 24)), head, Buffer.from(text)), { mode: 0o600 })
    return
  }
  await writeAtomic(file, Buffer.concat([await readFile(file), Buffer.from(text)]))
}

async function writeAtomicNew(file: string, bytes: Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, bytes, { mode: 0o600 })
  await rename(tmp, file)
}

/**
 * The plain bytes of a file in pieces, for files too big to hold whole (a staged upload): a plain file as it is, a sealed
 * one record by record. Staged uploads are appended one chunk per record (appendText), so a chunk is all that is in memory.
 */
export function plainStream(file: string): Readable {
  async function* pieces(): AsyncGenerator<Buffer> {
    const handle = await open(file, 'r')
    try {
      const head = Buffer.alloc(HEADER)
      const { bytesRead } = await handle.read(head, 0, HEADER, 0)
      if (bytesRead < HEADER || !isSmallSealed(head)) {
        await handle.close().catch(() => undefined)
        yield* createReadStream(file) as AsyncIterable<Buffer>
        return
      }
      const key = fileKey(sealKeyForOpen(file), head.subarray(8, 24))
      const { size } = await handle.stat()
      const len = Buffer.alloc(4)
      for (let pos = HEADER; pos + 4 <= size;) {
        await handle.read(len, 0, 4, pos)
        const n = len.readUInt32BE(0)
        const end = pos + 4 + NONCE + n + TAG
        if (end > size) throw new Error('a sealed file is cut short')
        const body = Buffer.alloc(NONCE + n + TAG)
        await handle.read(body, 0, body.length, pos + 4)
        const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, NONCE), { authTagLength: TAG })
        decipher.setAAD(head)
        decipher.setAuthTag(body.subarray(body.length - TAG))
        yield Buffer.concat([decipher.update(body.subarray(NONCE, body.length - TAG)), decipher.final()])
        pos = end
      }
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
  return Readable.from(pieces())
}

function sealKeyForOpen(file: string): Buffer {
  const key = sealKeyFor(file)
  if (!key) throw new Error('this file is sealed and the relay has no seal key')
  return key
}

/** The plain size of a file without opening its records (a sealed file's lengths are read, nothing is decrypted). repair cuts a torn last record off. */
export async function plainLength(file: string, repair = false): Promise<number> {
  const handle = await open(file, repair ? 'r+' : 'r')
  try {
    const { size } = await handle.stat()
    const head = Buffer.alloc(HEADER)
    const { bytesRead } = await handle.read(head, 0, HEADER, 0)
    if (bytesRead < HEADER || !isSmallSealed(head)) return size
    const len = Buffer.alloc(4)
    let pos = HEADER
    let total = 0
    while (pos + 4 <= size) {
      await handle.read(len, 0, 4, pos)
      const n = len.readUInt32BE(0)
      const end = pos + 4 + NONCE + n + TAG
      if (end > size) break
      total += n
      pos = end
    }
    if (pos < size && repair) await handle.truncate(pos)
    return total
  } finally {
    await handle.close()
  }
}

/** The first n plain bytes of a file. */
export async function readHead(file: string, n: number): Promise<Buffer> {
  const parts: Buffer[] = []
  let have = 0
  const stream = plainStream(file)
  try {
    for await (const piece of stream) {
      parts.push(piece as Buffer)
      have += (piece as Buffer).length
      if (have >= n) break
    }
  } finally {
    stream.destroy()
  }
  return Buffer.concat(parts).subarray(0, n)
}

/** A sealed small file as something sendFile can serve; undefined when the file is not one. */
export async function openSmall(file: string): Promise<FileSource | undefined> {
  const handle = await open(file, 'r').catch(() => undefined)
  if (!handle) return undefined
  const head = Buffer.alloc(MAGIC.length)
  const { bytesRead } = await handle.read(head, 0, MAGIC.length, 0).finally(() => handle.close())
  if (bytesRead !== MAGIC.length || !isSmallSealed(head)) return undefined
  const plain = openBytes(sealKeyFor(file), await readFile(file))
  return { size: plain.length, read: (range) => Readable.from([range ? plain.subarray(range.start, range.end + 1) : plain]) }
}

/** The plain size of a file: a sealed small file is opened for it, anything else is its size on disk. */
export async function plainSize(file: string): Promise<number> {
  const info = await stat(file)
  if (info.size < HEADER) return info.size
  const raw = await readFile(file)
  return isSmallSealed(raw) ? openBytes(sealKeyFor(file), raw).length : info.size
}

const MEDIA_MAGIC = Buffer.from('FRSEAL01')
const LARGE = 8 * 1024 * 1024

/**
 * Every file under root that is not sealed yet, sealed in place and atomically: small files here, a media file or
 * anything over 8 MiB by sealLarge (relay/seal.ts's chunked format). Returns how many files it sealed.
 */
export async function sealTree(root: string, isMedia: (name: string) => boolean, skipDir: (dir: string) => boolean = () => false): Promise<number> {
  if (!sealKeyFor(root)) return 0
  let sealed = 0
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (!skipDir(file)) sealed += await sealTree(file, isMedia, skipDir)
      continue
    }
    if (!entry.isFile() || /\.(tmp|part|chunk|seal)$/.test(entry.name)) continue
    const head = await firstBytes(file)
    if (head.equals(MAGIC) || head.equals(MEDIA_MAGIC)) continue
    if (isMedia(entry.name) || (await stat(file)).size > LARGE) await sealMediaInPlace(file)
    else await writeAtomic(file, await readFile(file))
    sealed += 1
  }
  return sealed
}

async function firstBytes(file: string): Promise<Buffer> {
  const head = Buffer.alloc(MAGIC.length)
  const handle = await open(file, 'r')
  const { bytesRead } = await handle.read(head, 0, MAGIC.length, 0).finally(() => handle.close())
  return head.subarray(0, bytesRead)
}

/** A media file (or a big one) sealed in place in relay/seal.ts's chunked format; nothing when its folder is not sealed or it already is. */
export async function sealMediaInPlace(file: string): Promise<void> {
  const key = sealKeyFor(file)
  if (!key) return
  const head = await firstBytes(file)
  if (head.equals(MAGIC) || head.equals(MEDIA_MAGIC)) return
  const tmp = `${file}.seal`
  await sealFile(file, tmp, key)
  await rename(tmp, file)
}

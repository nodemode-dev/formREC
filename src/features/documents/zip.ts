/**
 * A small zip writer and reader for FormRec packages (.frec), with no dependency beyond node:zlib.
 *
 * Writer: entries are stored (method 0) or deflated (method 8), streamed from files or buffers, with the CRC and sizes
 * patched into the local header afterwards (no data descriptors), then the central directory. No zip64: an entry or an
 * archive at or over 4 GiB is refused with a clear message (FormRec's upload limit is 4 GiB, so a package that needs
 * zip64 holds more than one upload anyway).
 *
 * Reader: reads the central directory only and treats every field as hostile. It refuses encrypted entries, methods
 * other than store and deflate, zip64, multi-disk archives, duplicate names, directories, symlinks (Unix mode in the
 * external attributes), names that are not flat (any slash, backslash, "..", a drive colon, NUL, a leading dot), local
 * headers that disagree with the directory or overlap it, and more entries or bytes than the caller allows. Extraction
 * counts the bytes actually inflated (a lying size field cannot inflate past its cap), checks the CRC, and writes with
 * O_EXCL so it never replaces a file.
 */
import { createReadStream } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

const LOCAL = 0x04034b50
const CENTRAL = 0x02014b50
const END = 0x06054b50
const MAX32 = 0xffffffff
const UTF8_FLAG = 0x0800

export class ZipError extends Error {}

export interface ZipSource {
  name: string
  /** A file on disk (streamed) or bytes in memory. */
  file?: string
  data?: Uint8Array
  /** true: deflate; false: store (media is already compressed). */
  deflate: boolean
}

interface Written { name: Buffer; method: number; crc: number; csize: number; usize: number; offset: number; time: number; date: number }

function dosTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

/** A Writable that appends to a file handle at a moving position, counting bytes. */
function sink(fh: FileHandle, start: number): { stream: Writable; bytes: () => number } {
  let pos = start
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      fh.write(chunk, 0, chunk.length, pos).then(({ bytesWritten }) => { pos += bytesWritten; done() }, done)
    },
  })
  return { stream, bytes: () => pos - start }
}

/** Write a zip of sources to out (created, never replaced). Returns the archive's size. */
export async function writeZip(out: string, sources: readonly ZipSource[], now = new Date()): Promise<number> {
  const fh = await open(out, 'wx', 0o600)
  try {
    const written: Written[] = []
    let pos = 0
    const { time, date } = dosTime(now)
    for (const source of sources) {
      const name = Buffer.from(source.name, 'utf8')
      const method = source.deflate ? 8 : 0
      const header = Buffer.alloc(30)
      const offset = pos
      await fh.write(header, 0, 30, pos)
      await fh.write(name, 0, name.length, pos + 30)
      pos += 30 + name.length
      let crc = 0
      let usize = 0
      const counter = new Transform({
        transform(chunk: Buffer, _enc, done) {
          crc = zlib.crc32(chunk, crc)
          usize += chunk.length
          done(usize > MAX32 - 1 ? new ZipError(`${source.name} is 4 GiB or more; packages hold smaller files`) : null, chunk)
        },
      })
      const input: Readable = source.file ? createReadStream(source.file) : streamOf(source.data ?? new Uint8Array())
      const target = sink(fh, pos)
      if (method === 8) await pipeline(input, counter, zlib.createDeflateRaw({ level: 6 }), target.stream)
      else await pipeline(input, counter, target.stream)
      const csize = target.bytes()
      pos += csize
      if (pos >= MAX32) throw new ZipError('the package would be 4 GiB or more')
      header.writeUInt32LE(LOCAL, 0)
      header.writeUInt16LE(20, 4)
      header.writeUInt16LE(UTF8_FLAG, 6)
      header.writeUInt16LE(method, 8)
      header.writeUInt16LE(time, 10)
      header.writeUInt16LE(date, 12)
      header.writeUInt32LE(crc >>> 0, 14)
      header.writeUInt32LE(csize, 18)
      header.writeUInt32LE(usize, 22)
      header.writeUInt16LE(name.length, 26)
      header.writeUInt16LE(0, 28)
      await fh.write(header, 0, 30, offset)
      written.push({ name, method, crc: crc >>> 0, csize, usize, offset, time, date })
    }
    const dirStart = pos
    for (const w of written) {
      const entry = Buffer.alloc(46)
      entry.writeUInt32LE(CENTRAL, 0)
      entry.writeUInt16LE((3 << 8) | 20, 4)
      entry.writeUInt16LE(20, 6)
      entry.writeUInt16LE(UTF8_FLAG, 8)
      entry.writeUInt16LE(w.method, 10)
      entry.writeUInt16LE(w.time, 12)
      entry.writeUInt16LE(w.date, 14)
      entry.writeUInt32LE(w.crc, 16)
      entry.writeUInt32LE(w.csize, 20)
      entry.writeUInt32LE(w.usize, 24)
      entry.writeUInt16LE(w.name.length, 28)
      // A regular file, 0600, made on Unix.
      entry.writeUInt32LE(((0o100600 << 16) >>> 0), 38)
      entry.writeUInt32LE(w.offset, 42)
      await fh.write(entry, 0, 46, pos)
      await fh.write(w.name, 0, w.name.length, pos + 46)
      pos += 46 + w.name.length
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(END, 0)
    end.writeUInt16LE(written.length, 8)
    end.writeUInt16LE(written.length, 10)
    end.writeUInt32LE(pos - dirStart, 12)
    end.writeUInt32LE(dirStart, 16)
    await fh.write(end, 0, 22, pos)
    pos += 22
    if (pos >= MAX32) throw new ZipError('the package would be 4 GiB or more')
    await fh.close()
    return pos
  } catch (error) {
    await fh.close().catch(() => undefined)
    await rm(out, { force: true })
    throw error
  }
}

function streamOf(data: Uint8Array): Readable {
  return Readable.from(data.length === 0 ? [] : [Buffer.from(data)])
}

export interface ZipEntry {
  name: string
  method: number
  crc: number
  csize: number
  usize: number
  /** Where the local header starts. */
  offset: number
}

export interface ReadLimits {
  maxEntries: number
  /** The largest size any one entry may claim or inflate to. */
  maxEntryBytes: number
  /** The sum of every entry's size. */
  maxTotalBytes: number
}

/** A flat, safe file name: no folders, no traversal, no drive, no control characters, no leading dot. */
export function flatName(name: string): boolean {
  return name.length > 0 && name.length <= 120 && !/[\\/:\0-\x1f\x7f]/.test(name) && !name.startsWith('.') && name !== '..'
}

export interface ZipReader {
  entries: ZipEntry[]
  /** Read a small entry into memory (at most cap bytes). */
  read(entry: ZipEntry, cap?: number): Promise<Buffer>
  /** Extract one entry to a new file (O_EXCL, 0600). */
  extract(entry: ZipEntry, dest: string): Promise<void>
  close(): Promise<void>
}

export async function readZip(file: string, limits: ReadLimits): Promise<ZipReader> {
  const fh = await open(file, 'r')
  try {
    const size = (await fh.stat()).size
    if (size < 22) throw new ZipError('not a zip file')
    if (size >= MAX32) throw new ZipError('the package is 4 GiB or more')
    const tailLength = Math.min(size, 22 + 0xffff)
    const tail = Buffer.alloc(tailLength)
    await fh.read(tail, 0, tailLength, size - tailLength)
    let at = -1
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === END && i + 22 + tail.readUInt16LE(i + 20) === tailLength) { at = i; break }
    }
    if (at < 0) throw new ZipError('not a zip file (no end of central directory)')
    const endPos = size - tailLength + at
    if (tail.readUInt16LE(at + 4) !== 0 || tail.readUInt16LE(at + 6) !== 0) throw new ZipError('multi-disk zips are not packages')
    const count = tail.readUInt16LE(at + 10)
    if (count !== tail.readUInt16LE(at + 8)) throw new ZipError('the zip directory is inconsistent')
    const dirSize = tail.readUInt32LE(at + 12)
    const dirStart = tail.readUInt32LE(at + 16)
    if (count === 0xffff || dirSize === MAX32 || dirStart === MAX32) throw new ZipError('zip64 archives are not packages')
    if (count > limits.maxEntries) throw new ZipError(`the package has more than ${limits.maxEntries} files`)
    if (dirStart + dirSize > endPos) throw new ZipError('the zip directory is outside the file')
    const dir = Buffer.alloc(dirSize)
    await fh.read(dir, 0, dirSize, dirStart)
    const entries: ZipEntry[] = []
    const names = new Set<string>()
    let total = 0
    let p = 0
    for (let i = 0; i < count; i++) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL) throw new ZipError('the zip directory is damaged')
      const flags = dir.readUInt16LE(p + 8)
      const method = dir.readUInt16LE(p + 10)
      const crc = dir.readUInt32LE(p + 16)
      const csize = dir.readUInt32LE(p + 20)
      const usize = dir.readUInt32LE(p + 24)
      const nameLength = dir.readUInt16LE(p + 28)
      const extraLength = dir.readUInt16LE(p + 30)
      const commentLength = dir.readUInt16LE(p + 32)
      const madeBy = dir.readUInt16LE(p + 4) >> 8
      const external = dir.readUInt32LE(p + 38)
      const offset = dir.readUInt32LE(p + 42)
      if (p + 46 + nameLength + extraLength + commentLength > dir.length) throw new ZipError('the zip directory is damaged')
      let name: string
      try {
        name = new TextDecoder('utf-8', { fatal: true }).decode(dir.subarray(p + 46, p + 46 + nameLength))
      } catch {
        throw new ZipError('a file name in the package is not UTF-8')
      }
      p += 46 + nameLength + extraLength + commentLength
      if (flags & 0x1) throw new ZipError(`${JSON.stringify(name)} is encrypted`)
      if (method !== 0 && method !== 8) throw new ZipError(`${JSON.stringify(name)} uses a compression FormRec does not read`)
      if (csize === MAX32 || usize === MAX32 || offset === MAX32) throw new ZipError('zip64 entries are not packages')
      if (!flatName(name)) throw new ZipError(`${JSON.stringify(name)} is not a flat file name (folders, absolute paths and ".." are refused)`)
      const mode = (external >>> 16) & 0o170000
      // Unix (3) and macOS (19) record the file type; a symlink or a folder is refused.
      if ((madeBy === 3 || madeBy === 19) && mode !== 0 && mode !== 0o100000) throw new ZipError(`${JSON.stringify(name)} is not a regular file (symlinks are refused)`)
      if (external & 0x10) throw new ZipError(`${JSON.stringify(name)} is a folder`)
      if (names.has(name)) throw new ZipError(`${JSON.stringify(name)} appears twice`)
      names.add(name)
      if (usize > limits.maxEntryBytes || csize > limits.maxEntryBytes) throw new ZipError(`${JSON.stringify(name)} is larger than ${limits.maxEntryBytes} bytes`)
      if (method === 0 && csize !== usize) throw new ZipError(`${JSON.stringify(name)} has inconsistent sizes`)
      total += usize
      if (total > limits.maxTotalBytes) throw new ZipError(`the package holds more than ${limits.maxTotalBytes} bytes`)
      if (offset + 30 + nameLength + csize > dirStart) throw new ZipError(`${JSON.stringify(name)} overlaps the zip directory`)
      entries.push({ name, method, crc, csize, usize, offset })
    }
    const dataStart = async (entry: ZipEntry): Promise<number> => {
      const head = Buffer.alloc(30)
      await fh.read(head, 0, 30, entry.offset)
      if (head.readUInt32LE(0) !== LOCAL) throw new ZipError(`${entry.name}: damaged local header`)
      const nameLength = head.readUInt16LE(26)
      const extraLength = head.readUInt16LE(28)
      const local = Buffer.alloc(nameLength)
      await fh.read(local, 0, nameLength, entry.offset + 30)
      if (local.toString('utf8') !== entry.name || head.readUInt16LE(8) !== entry.method) throw new ZipError(`${entry.name}: the local header disagrees with the directory`)
      const start = entry.offset + 30 + nameLength + extraLength
      if (start + entry.csize > dirStart) throw new ZipError(`${entry.name} overlaps the zip directory`)
      return start
    }
    const stream = async (entry: ZipEntry, cap: number, out: Writable): Promise<void> => {
      const start = await dataStart(entry)
      let crc = 0
      let got = 0
      const check = new Transform({
        transform(chunk: Buffer, _enc, done) {
          got += chunk.length
          crc = zlib.crc32(chunk, crc)
          done(got > entry.usize || got > cap ? new ZipError(`${entry.name} inflates past its size`) : null, chunk)
        },
        flush(done) {
          if (got !== entry.usize) done(new ZipError(`${entry.name} is shorter than its size`))
          else if ((crc >>> 0) !== entry.crc) done(new ZipError(`${entry.name} fails its checksum`))
          else done()
        },
      })
      const raw = entry.csize === 0 ? streamOf(new Uint8Array()) : fh.createReadStream({ start, end: start + entry.csize - 1, autoClose: false, emitClose: false })
      if (entry.method === 8) await pipeline(raw, zlib.createInflateRaw(), check, out)
      else await pipeline(raw, check, out)
    }
    return {
      entries,
      async read(entry, cap = limits.maxEntryBytes) {
        const chunks: Buffer[] = []
        await stream(entry, cap, new Writable({ write(chunk: Buffer, _e, done) { chunks.push(chunk); done() } }))
        return Buffer.concat(chunks)
      },
      async extract(entry, dest) {
        // Opened (O_EXCL) before anything is read, so a file that is there already fails here, not in a stream.
        const target = await open(dest, 'wx', 0o600)
        try {
          await stream(entry, limits.maxEntryBytes, target.createWriteStream())
        } catch (error) {
          await target.close().catch(() => undefined)
          await rm(dest, { force: true })
          throw error
        }
      },
      close: () => fh.close(),
    }
  } catch (error) {
    await fh.close().catch(() => undefined)
    throw error
  }
}

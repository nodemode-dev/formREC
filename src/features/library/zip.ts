/**
 * A streaming ZIP writer with no dependency: entries are stored (videos do not compress), each CRC-32 is computed
 * while the file streams (node:zlib crc32) and written in a data descriptor after it, and ZIP64 records are used when
 * an entry, an offset or the entry count passes the classic format's limits, so exports of many large recordings work.
 */
import { open, type FileHandle } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import type { Writable } from 'node:stream'

export interface ZipEntry {
  /** The path inside the archive, with forward slashes. */
  name: string
  /** A file on disk, or the bytes themselves. */
  file?: string
  data?: Buffer
  /**
   * The file may be deleted while the archive is written (a recording still being worked on): when it is gone by the
   * time its turn comes the entry is left out. Once opened it is read whole, even if it is replaced or deleted then.
   */
  mayVanish?: boolean
}

const MAX32 = 0xffffffff
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1

interface Written { name: Buffer; crc: number; size: number; offset: number }

function u16(n: number): Buffer { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
function u32(n: number): Buffer { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b }
function u64(n: number): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }

/** Write every entry to out, then the central directory; resolves with the archive's size in bytes. */
export async function writeZip(out: Writable, entries: ZipEntry[]): Promise<number> {
  let offset = 0
  let failed: Error | undefined
  const onError = (e: Error): void => { failed = e }
  out.on('error', onError)
  const write = (chunk: Buffer): Promise<void> => new Promise((resolve, reject) => {
    if (failed || out.destroyed) return reject(failed ?? new Error('the download was closed'))
    offset += chunk.length
    if (out.write(chunk)) return resolve()
    const go = (): void => { out.off('close', stop); resolve() }
    const stop = (): void => { out.off('drain', go); reject(failed ?? new Error('the download was closed')) }
    out.once('drain', go)
    out.once('close', stop)
  })
  const done: Written[] = []
  for (const entry of entries) {
    // A file is opened before its header is written, so one that vanished leaves no half entry behind.
    let handle: FileHandle | undefined
    if (!entry.data && entry.file) {
      try {
        handle = await open(entry.file, 'r')
      } catch (error) {
        if (entry.mayVanish && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    try {
      const name = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
      const start = offset
      // Local header: sizes and CRC follow in the data descriptor (flag bit 3); bit 11 marks UTF-8 names.
      const zip64Extra = Buffer.concat([u16(0x0001), u16(16), u64(0), u64(0)])
      await write(Buffer.concat([u32(0x04034b50), u16(45), u16(0x0808), u16(0), u16(0), u16(DOS_DATE), u32(0), u32(MAX32), u32(MAX32), u16(name.length), u16(zip64Extra.length), name, zip64Extra]))
      let crc = 0
      let size = 0
      if (entry.data) {
        crc = crc32(entry.data)
        size = entry.data.length
        await write(entry.data)
      } else if (handle) {
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          const b = chunk as Buffer
          crc = crc32(b, crc)
          size += b.length
          await write(b)
        }
      }
      // ZIP64 data descriptor (8-byte sizes), since the local header carries the ZIP64 extra field.
      await write(Buffer.concat([u32(0x08074b50), u32(crc), u64(size), u64(size)]))
      done.push({ name, crc, size, offset: start })
    } finally {
      await handle?.close()
    }
  }
  const cdStart = offset
  for (const e of done) {
    const big = e.size >= MAX32 || e.offset >= MAX32
    const extra = big ? Buffer.concat([u16(0x0001), u16(24), u64(e.size), u64(e.size), u64(e.offset)]) : Buffer.alloc(0)
    await write(Buffer.concat([
      u32(0x02014b50), u16(45), u16(45), u16(0x0808), u16(0), u16(0), u16(DOS_DATE), u32(e.crc),
      u32(big ? MAX32 : e.size), u32(big ? MAX32 : e.size), u16(e.name.length), u16(extra.length), u16(0), u16(0), u16(0),
      u32(0o100600 * 0x10000), u32(big ? MAX32 : e.offset), e.name, extra,
    ]))
  }
  const cdSize = offset - cdStart
  const big = done.length >= 0xffff || cdStart >= MAX32 || cdSize >= MAX32
  if (big) {
    const z64 = offset
    await write(Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(done.length), u64(done.length), u64(cdSize), u64(cdStart)]))
    await write(Buffer.concat([u32(0x07064b50), u32(0), u64(z64), u32(1)]))
  }
  await write(Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(big ? 0xffff : done.length), u16(big ? 0xffff : done.length),
    u32(big ? MAX32 : cdSize), u32(big ? MAX32 : cdStart), u16(0),
  ]))
  out.off('error', onError)
  return offset
}

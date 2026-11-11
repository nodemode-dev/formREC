import { describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { craft } from './documents-craft.js'
import { flatName, readZip, writeZip, ZipError } from '../src/features/documents/zip.js'
import { tempDir } from './helpers.js'

const LIMITS = { maxEntries: 16, maxEntryBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024 }

async function open(buf: Buffer, limits = LIMITS) {
  const dir = await tempDir('formrec-zip-')
  const file = path.join(dir, 'x.zip')
  await writeFile(file, buf)
  return readZip(file, limits)
}

describe('documents zip', () => {
  it('writes stored and deflated entries that it and unzip read back', async () => {
    const dir = await tempDir('formrec-zip-')
    const media = path.join(dir, 'media.bin')
    const bytes = Buffer.alloc(300_000)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7919) & 0xff
    await writeFile(media, bytes)
    const out = path.join(dir, 'a.zip')
    await writeZip(out, [
      { name: 'manifest.json', data: Buffer.from('{"a":1}'), deflate: true },
      { name: 'empty.txt', data: Buffer.alloc(0), deflate: true },
      { name: 'video.webm', file: media, deflate: false },
    ])
    const zip = await readZip(out, LIMITS)
    expect(zip.entries.map((e) => [e.name, e.method])).toEqual([['manifest.json', 8], ['empty.txt', 8], ['video.webm', 0]])
    expect((await zip.read(zip.entries[0]!)).toString()).toBe('{"a":1}')
    expect((await zip.read(zip.entries[1]!)).length).toBe(0)
    await zip.extract(zip.entries[2]!, path.join(dir, 'copy.bin'))
    expect((await readFile(path.join(dir, 'copy.bin'))).equals(bytes)).toBe(true)
    // Extraction never replaces a file.
    await expect(zip.extract(zip.entries[2]!, path.join(dir, 'copy.bin'))).rejects.toThrow()
    await zip.close()
    // An independent reader agrees, when one is installed.
    try {
      const listing = execFileSync('unzip', ['-t', out], { encoding: 'utf8' })
      expect(listing).toContain('No errors detected')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  })

  it('never overwrites the archive it is asked to write', async () => {
    const dir = await tempDir('formrec-zip-')
    const out = path.join(dir, 'a.zip')
    await writeFile(out, 'keep')
    await expect(writeZip(out, [{ name: 'a', data: Buffer.from('x'), deflate: false }])).rejects.toThrow()
    expect(await readFile(out, 'utf8')).toBe('keep')
  })

  it('accepts only flat names', () => {
    for (const bad of ['../x', '/etc/passwd', 'a/b', 'a\\b', 'C:x', '..', '.hidden', '', 'x\0y', 'a\nb']) expect(flatName(bad), bad).toBe(false)
    for (const good of ['recording.json', 'track-host-screen.webm', 'documents-poster.png']) expect(flatName(good)).toBe(true)
  })

  it('refuses zip-slip, absolute paths and backslash paths', async () => {
    for (const name of ['../../evil.json', '/tmp/evil.json', 'sub/evil.json', '..\\evil.json', 'C:\\evil.json']) {
      await expect(open(craft([{ name, data: Buffer.from('x') }])), name).rejects.toThrow(ZipError)
    }
  })

  it('refuses symlinks and folders', async () => {
    await expect(open(craft([{ name: 'link.json', data: Buffer.from('/etc/passwd'), external: (0o120777 << 16) >>> 0 }]))).rejects.toThrow(/symlink/)
    await expect(open(craft([{ name: 'dir', data: Buffer.alloc(0), external: (0o040755 << 16) >>> 0 }]))).rejects.toThrow(ZipError)
    await expect(open(craft([{ name: 'dosdir', data: Buffer.alloc(0), external: 0x10, madeBy: 0 }]))).rejects.toThrow(/folder/)
  })

  it('refuses huge entries, too many entries, duplicates and encryption', async () => {
    await expect(open(craft([{ name: 'big.json', data: Buffer.from('x'), usize: 2 * 1024 * 1024, method: 8 }]))).rejects.toThrow(/larger/)
    await expect(open(craft(Array.from({ length: 17 }, (_, i) => ({ name: `f${i}`, data: Buffer.from('x') }))))).rejects.toThrow(/more than 16/)
    await expect(open(craft([{ name: 'a', data: Buffer.from('x') }, { name: 'a', data: Buffer.from('y') }]))).rejects.toThrow(/twice/)
    await expect(open(craft([{ name: 'a', data: Buffer.from('x'), flags: 1 }]))).rejects.toThrow(/encrypted/)
    const total = { ...LIMITS, maxTotalBytes: 10 }
    await expect(open(craft([{ name: 'a', data: Buffer.alloc(6) }, { name: 'b', data: Buffer.alloc(6) }]), total)).rejects.toThrow(/more than 10 bytes/)
  })

  it('stops a deflate bomb that lies about its size, and a bad checksum', async () => {
    const bomb = await open(craft([{ name: 'bomb.json', data: Buffer.alloc(900_000), method: 8, usize: 100 }]))
    await expect(bomb.read(bomb.entries[0]!)).rejects.toThrow(/inflates past/)
    await bomb.close()
    const bad = await open(craft([{ name: 'a.json', data: Buffer.from('hello'), crc: 1234 }]))
    await expect(bad.read(bad.entries[0]!)).rejects.toThrow(/checksum/)
    await bad.close()
  })

  it('refuses files that are not zips', async () => {
    await expect(open(Buffer.from('not a zip at all, just text that is long enough'))).rejects.toThrow(/not a zip/)
  })
})

#!/usr/bin/env node
/**
 * Packs the browser extension (extension/) into a zip for the Chrome Web Store, Edge Add-ons, or "Load unpacked" after
 * unzipping:  node scripts/extension-pack.mjs [out.zip]   (default dist/formrec-extension-<version>.zip)
 *
 * Only the files the extension ships are packed (a fixed list of folders and extensions), in a stable order with a
 * fixed date, so the same sources give the same zip. No dependencies: the zip is written here with node:zlib.
 */
import { readFile, readdir, mkdir, writeFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, crc32 } from 'node:zlib'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension')
const SHIPPED = /\.(json|js|html|css|png)$/

async function files(dir, prefix = '') {
  const out = []
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await files(path.join(dir, entry.name), rel)))
    else if (entry.isFile() && SHIPPED.test(entry.name)) out.push(rel)
  }
  return out
}

/** A zip archive of [name, bytes] entries (deflate, DOS date 2026-01-01). */
export function zip(entries) {
  const time = 0
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const packed = deflateRawSync(data, { level: 9 })
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    locals.push(local, nameBytes, packed)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(packed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length + packed.length
  }
  const dir = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}

export async function pack(out) {
  const manifest = JSON.parse(await readFile(path.join(ROOT, 'manifest.json'), 'utf8'))
  if (manifest.manifest_version !== 3) throw new Error('extension/manifest.json must be Manifest V3')
  const names = await files(ROOT)
  const entries = []
  for (const name of names) entries.push([name, await readFile(path.join(ROOT, name))])
  const target = out ?? path.resolve(ROOT, '..', 'dist', `formrec-extension-${manifest.version}.zip`)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, zip(entries))
  return { file: target, files: names.length, bytes: (await stat(target)).size }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await pack(process.argv[2] ? path.resolve(process.argv[2]) : undefined)
  process.stdout.write(`packed ${result.files} files into ${result.file} (${result.bytes} bytes)\n`)
}

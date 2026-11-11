import zlib from 'node:zlib'

export interface Crafted { name: string; data: Buffer; external?: number; method?: 0 | 8; usize?: number; crc?: number; madeBy?: number; flags?: number }

/** A zip built byte by byte, so tests can lie in any field. */
export function craft(entries: Crafted[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const body = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data
    const crc = e.crc ?? zlib.crc32(e.data)
    const usize = e.usize ?? e.data.length
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(e.flags ?? 0, 6); local.writeUInt16LE(e.method ?? 0, 8)
    local.writeUInt32LE(crc >>> 0, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(usize, 22); local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(((e.madeBy ?? 3) << 8) | 20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt16LE(e.flags ?? 0, 8); central.writeUInt16LE(e.method ?? 0, 10)
    central.writeUInt32LE(crc >>> 0, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(usize, 24); central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE((e.external ?? (0o100644 << 16)) >>> 0, 38); central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + body.length
  }
  const dir = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}

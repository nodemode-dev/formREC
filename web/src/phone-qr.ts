/**
 * A small QR code encoder (ISO/IEC 18004): byte mode, error correction level M, versions 1 to 10 (up to 213 bytes),
 * the mask with the lowest penalty. Enough for a link on this network with a pairing code in its fragment. No DOM:
 * the views turn the matrix into an SVG path (phoneQrPath), and the tests run it in Node.
 */

/** Per version (index 1..10) at level M: error correction codewords per block, then [blocks, data codewords] groups. */
const BLOCKS_M: readonly (readonly [number, readonly (readonly [number, number])[]])[] = [
  [0, []],
  [10, [[1, 16]]],
  [16, [[1, 28]]],
  [26, [[1, 44]]],
  [18, [[2, 32]]],
  [24, [[2, 43]]],
  [16, [[4, 27]]],
  [18, [[4, 31]]],
  [22, [[2, 38], [2, 39]]],
  [22, [[3, 36], [2, 37]]],
  [26, [[4, 43], [1, 44]]],
]
const ALIGN: readonly (readonly number[])[] = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]
export const MAX_VERSION = 10
/** Level M's two format bits. */
const EC_BITS_M = 0b00

export interface QrCode {
  version: number
  size: number
  mask: number
  /** modules[y][x], true is dark. */
  modules: boolean[][]
}

function dataCapacity(version: number): number {
  return BLOCKS_M[version]![1].reduce((n, [blocks, data]) => n + blocks * data, 0)
}

/* GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1. */
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]!
}
const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!)

/** The Reed-Solomon error correction codewords for one block. */
export function reedSolomon(data: readonly number[], ecCount: number): number[] {
  // Generator polynomial (x - a^0)(x - a^1)...(x - a^(n-1)), highest power first, leading 1 left out.
  let gen = [1]
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array<number>(gen.length + 1).fill(0)
    for (let j = 0; j < gen.length; j += 1) {
      next[j] = next[j]! ^ gen[j]!
      next[j + 1] = next[j + 1]! ^ mul(gen[j]!, EXP[i]!)
    }
    gen = next
  }
  const rest = new Array<number>(ecCount).fill(0)
  for (const byte of data) {
    const factor = byte ^ rest[0]!
    rest.shift()
    rest.push(0)
    for (let j = 0; j < ecCount; j += 1) rest[j] = rest[j]! ^ mul(gen[j + 1]!, factor)
  }
  return rest
}

/** The BCH-coded 15 format bits for level M and a mask. */
export function formatBits(mask: number): number {
  const data = (EC_BITS_M << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

/** The 18 version bits (versions 7 and up). */
export function versionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25)
  return (version << 12) | rem
}

/** The data codewords for these bytes in byte mode, padded to the version's capacity. */
export function dataCodewords(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = []
  const put = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1)
  }
  put(0b0100, 4)
  put(bytes.length, version < 10 ? 8 : 16)
  for (const b of bytes) put(b, 8)
  const capacity = dataCapacity(version) * 8
  put(0, Math.min(4, capacity - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const words: number[] = []
  for (let i = 0; i < bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((n, b) => (n << 1) | b, 0))
  for (let pad = 0; words.length < capacity / 8; pad += 1) words.push(pad % 2 === 0 ? 0xec : 0x11)
  return words
}

/** Split into blocks, add error correction, interleave. */
export function finalCodewords(data: readonly number[], version: number): number[] {
  const [ecCount, groups] = BLOCKS_M[version]!
  const blocks: number[][] = []
  let at = 0
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i += 1) {
      blocks.push(data.slice(at, at + size))
      at += size
    }
  }
  const ecs = blocks.map((b) => reedSolomon(b, ecCount))
  const out: number[] = []
  const longest = Math.max(...blocks.map((b) => b.length))
  for (let i = 0; i < longest; i += 1) for (const b of blocks) if (i < b.length) out.push(b[i]!)
  for (let i = 0; i < ecCount; i += 1) for (const e of ecs) out.push(e[i]!)
  return out
}

function smallestVersion(length: number): number {
  for (let v = 1; v <= MAX_VERSION; v += 1) {
    const header = 4 + (v < 10 ? 8 : 16)
    if (header + length * 8 <= dataCapacity(v) * 8) return v
  }
  throw new Error(`too long for a QR code here: ${length} bytes (at most ${dataCapacity(MAX_VERSION) - 3})`)
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

class Grid {
  readonly modules: boolean[][]
  readonly fixed: boolean[][]
  readonly size: number
  constructor(size: number) {
    this.size = size
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
    this.fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  }
  set(x: number, y: number, dark: boolean): void {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return
    this.modules[y]![x] = dark
    this.fixed[y]![x] = true
  }
}

function drawFunctions(g: Grid, version: number): void {
  const n = g.size
  for (let i = 0; i < n; i += 1) {
    g.set(6, i, i % 2 === 0)
    g.set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const d = Math.max(Math.abs(dx), Math.abs(dy))
        g.set(cx + dx, cy + dy, d !== 2 && d !== 4)
      }
    }
  }
  const align = ALIGN[version]!
  for (const ay of align) {
    for (const ax of align) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === n - 7) || (ax === n - 7 && ay === 6)) continue
      for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) g.set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }
  }
  drawFormat(g, 0) // reserves the format areas; drawn again with the chosen mask
  g.set(8, n - 8, true) // the dark module
  if (version >= 7) {
    const bits = versionBits(version)
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1
      const a = n - 11 + (i % 3)
      const b = Math.floor(i / 3)
      g.set(a, b, dark)
      g.set(b, a, dark)
    }
  }
}

function drawFormat(g: Grid, mask: number): void {
  const n = g.size
  const bits = formatBits(mask)
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1
  for (let i = 0; i <= 5; i += 1) g.set(8, i, bit(i))
  g.set(8, 7, bit(6))
  g.set(8, 8, bit(7))
  g.set(7, 8, bit(8))
  for (let i = 9; i < 15; i += 1) g.set(14 - i, 8, bit(i))
  for (let i = 0; i < 8; i += 1) g.set(n - 1 - i, 8, bit(i))
  for (let i = 8; i < 15; i += 1) g.set(8, n - 15 + i, bit(i))
  g.set(8, n - 8, true)
}

function drawData(g: Grid, words: readonly number[]): void {
  const n = g.size
  let i = 0
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < n; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? n - 1 - vert : vert
        if (g.fixed[y]![x]) continue
        if (i < words.length * 8) g.modules[y]![x] = ((words[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1
        i += 1
      }
    }
  }
}

function applyMask(g: Grid, mask: number): void {
  const test = MASKS[mask]!
  for (let y = 0; y < g.size; y += 1) for (let x = 0; x < g.size; x += 1) if (!g.fixed[y]![x] && test(x, y)) g.modules[y]![x] = !g.modules[y]![x]
}

/** The standard's four penalty rules; lower is easier to read. */
export function penalty(m: readonly (readonly boolean[])[]): number {
  const n = m.length
  let score = 0
  const runs = (line: readonly boolean[]): void => {
    let run = 1
    for (let i = 1; i <= n; i += 1) {
      if (i < n && line[i] === line[i - 1]) run += 1
      else {
        if (run >= 5) score += run - 2
        run = 1
      }
    }
    const s = line.map((d) => (d ? '1' : '0')).join('')
    for (const pattern of ['10111010000', '00001011101']) {
      for (let at = s.indexOf(pattern); at !== -1; at = s.indexOf(pattern, at + 1)) score += 40
    }
  }
  for (let y = 0; y < n; y += 1) runs(m[y]!)
  for (let x = 0; x < n; x += 1) runs(m.map((row) => row[x]!))
  for (let y = 0; y < n - 1; y += 1) {
    for (let x = 0; x < n - 1; x += 1) {
      const c = m[y]![x]
      if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3
    }
  }
  const dark = m.reduce((t, row) => t + row.filter(Boolean).length, 0)
  score += Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10
  return score
}

/** Encode text (as UTF-8) into a QR code. `mask` forces one (0..7); otherwise the best is chosen. */
export function encodeQr(text: string, mask?: number): QrCode {
  const bytes = new TextEncoder().encode(text)
  const version = smallestVersion(bytes.length)
  const words = finalCodewords(dataCodewords(bytes, version), version)
  const size = version * 4 + 17
  let best: { mask: number; modules: boolean[][]; score: number } | undefined
  for (const m of mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask]) {
    const g = new Grid(size)
    drawFunctions(g, version)
    drawData(g, words)
    applyMask(g, m)
    drawFormat(g, m)
    const score = penalty(g.modules)
    if (!best || score < best.score) best = { mask: m, modules: g.modules, score }
  }
  return { version, size, mask: best!.mask, modules: best!.modules }
}

/** One SVG path for the dark modules, in module units, offset by a quiet zone of `quiet` modules. */
export function phoneQrPath(code: QrCode, quiet = 4): string {
  const parts: string[] = []
  code.modules.forEach((row, y) => {
    let x = 0
    while (x < code.size) {
      if (!row[x]) {
        x += 1
        continue
      }
      let end = x
      while (end < code.size && row[end]) end += 1
      parts.push(`M${x + quiet} ${y + quiet}h${end - x}v1h${x - end}z`)
      x = end
    }
  })
  return parts.join('')
}

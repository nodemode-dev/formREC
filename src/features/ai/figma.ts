/**
 * Figma (Loom R4-70). The Figma plugin (apps/figma, served by src/apps/figma.ts) takes single frames from framePng
 * below; without it, FormRec has no Figma account link, and does this:
 *
 * - Frames for Figma: a zip of PNGs, one per step (chapters, or the steps found in the transcript), at the picture's
 *   own size up to 1920 px wide, named "01 Step title.png" in order, plus README.txt with the link, the steps and their
 *   times. Unzip it and drag the PNGs onto a Figma or FigJam canvas (each becomes an image layer), or paste one at a time.
 * - Link previews: Figma and FigJam make a preview card from a pasted link's Open Graph tags, fetched by Figma's own
 *   servers. FormRec's share pages carry those tags (title, description, poster), so a pasted share link unfurls only
 *   when the share page is at a public https address (the share feature's hosted page or Integrations' public base);
 *   a link to this computer or the local network cannot be fetched by Figma and stays a plain link. README.txt says so.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { crc32, deflateRawSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'
import { has, ToolMissing } from './media.js'
import { clock } from './material.js'

export interface FigmaStep { atMs: number; title: string }

/** A zip of [name, bytes] (PNGs are stored, text deflated), UTF-8 names, a fixed date: the same input, the same zip. */
export function zip(entries: readonly [string, Buffer][]): Buffer {
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const store = name.endsWith('.png')
    const packed = store ? data : deflateRawSync(data, { level: 9 })
    const method = store ? 0 : 8
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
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
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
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

/** "01 Open the billing page.png": ordered, readable, and safe on every file system. */
export function frameName(n: number, title: string): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Step'
  return `${String(n).padStart(2, '0')} ${clean}.png`
}

export function readme(title: string, link: string, steps: readonly FigmaStep[]): string {
  return [
    `${title}: frames for Figma`, '',
    'Each PNG is the picture at one step of the recording, in order. Drag them onto a Figma or FigJam canvas',
    '(each becomes an image layer at its own size), or open one and paste it.', '',
    `Recording: ${link}`, '',
    'Steps:', ...steps.map((s, i) => `${String(i + 1).padStart(2, '0')}  ${clock(s.atMs)}  ${s.title}`), '',
    'Link previews: Figma and FigJam build a preview card from a pasted link\'s Open Graph tags, which FormRec\'s share',
    'pages carry. Figma fetches the link from its own servers, so the card appears only for a share page at a public',
    'https address; a link to this computer or the local network stays a plain link.', '',
  ].join('\n')
}

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile('ffmpeg', args, { timeout: 60_000 }, (e) => (e ? reject(e) : resolve())))
}

/**
 * One step's picture as a PNG, at the picture's own size up to 1920 px wide (Figma's images are 4096 px at most). The
 * time is nudged 400 ms in so the step has drawn. `video` is a file path or an http(s) URL ffmpeg can seek in (the
 * Figma plugin's server half reads a share's video from the share server that way). Rejects when there is no picture.
 */
export async function framePng(video: string, atMs: number): Promise<Buffer> {
  if (!(await has('ffmpeg'))) throw new ToolMissing('Frames for Figma need ffmpeg, which is not installed on this computer.')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-frame-'))
  try {
    const file = path.join(dir, 'frame.png')
    await ffmpeg(['-v', 'error', '-y', '-ss', (Math.max(0, atMs + 400) / 1000).toFixed(2), '-i', video, '-frames:v', '1', '-vf', "scale='min(1920,iw)':-2", file])
    return await readFile(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The PNG frames and README.txt as one zip. Needs ffmpeg; a step whose frame fails is left out (README still lists it). */
export async function figmaZip(video: string, title: string, link: string, steps: readonly FigmaStep[]): Promise<{ zip: Buffer; frames: number }> {
  if (!(await has('ffmpeg'))) throw new ToolMissing('Frames for Figma need ffmpeg, which is not installed on this computer.')
  const entries: [string, Buffer][] = []
  for (const [i, s] of steps.slice(0, 100).entries()) {
    try {
      entries.push([frameName(i + 1, s.title), await framePng(video, s.atMs)])
    } catch {
      // no picture at that time (past the end, or a broken track): skipped
    }
  }
  entries.push(['README.txt', Buffer.from(readme(title, link, steps), 'utf8')])
  return { zip: zip(entries), frames: entries.length - 1 }
}

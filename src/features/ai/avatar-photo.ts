/**
 * The photo for the photo avatar: what the person provides is one still picture (PNG, JPEG or WebP, checked by its
 * first bytes, never by its name). When FFmpeg is present it is cropped to a centred square and scaled to 512 px as a
 * JPEG, so the puppet's mesh has a known frame and share pages load a small file; without FFmpeg it is kept as it is
 * (the page crops to the middle itself). It never leaves this computer except inside the recording folders it is copied
 * to and the share pages that show it.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ffmpegPath } from '../../studio/remux.js'

const run = promisify(execFile)

export const PHOTO_LIMIT = 8 * 1024 * 1024
export const PHOTO_SIZE = 512

export type PhotoExt = 'jpg' | 'png' | 'webp'

export function photoExt(bytes: Buffer): PhotoExt | undefined {
  if (bytes.length > 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length > 12 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return undefined
}

export async function normalisePhoto(bytes: Buffer, ext: PhotoExt): Promise<{ bytes: Buffer; ext: PhotoExt }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-photo-'))
  try {
    const input = path.join(dir, `in.${ext}`)
    const output = path.join(dir, 'out.jpg')
    await writeFile(input, bytes, { mode: 0o600 })
    await run(ffmpegPath(), [
      '-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', input, '-frames:v', '1',
      '-vf', `crop='min(iw,ih)':'min(iw,ih)',scale=${PHOTO_SIZE}:${PHOTO_SIZE}:flags=lanczos`, '-q:v', '3', output,
    ], { timeout: 60_000 })
    return { bytes: await readFile(output), ext: 'jpg' }
  } catch {
    return { bytes, ext }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

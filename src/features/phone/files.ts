/**
 * Phone recording files to narrate over (issue #7, "Import a phone recording"): a screen recording made on the phone
 * (iOS Control Center, Android's recorder), brought over by AirDrop, Files or a shared folder, is uploaded to
 * <data>/phone/files/<id>/source and played on the studio's stage while the take records; the take keeps the part
 * that played as its picture and the file's own sound as the phone audio track (feed.ts). The id is the server's,
 * the file is served only to the run's token, and files left behind are removed after a day.
 *   POST   /api/phone/files?name=<file name>   body = the video -> { id, name, bytes, durationMs? }
 *   GET    /api/phone/files/:id               the video (ranged), for the stage
 *   DELETE /api/phone/files/:id
 */
import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { receiveFile, UploadTooLarge } from '../../server/files.js'
import { UPLOAD_LIMIT } from '../../server/http.js'

export const FILE_ID = /^f[a-f0-9]{24}$/
const DAY = 24 * 60 * 60 * 1000

export function phoneFilePath(dataDir: string, id: string): string {
  if (!FILE_ID.test(id)) throw new Error('not a phone file id')
  return path.join(dataDir, 'phone', 'files', id, 'source')
}

/** MP4 and MOV start with an ftyp box, WebM with the EBML magic; nothing else is a phone recording. */
export function videoKind(head: Buffer): 'mp4' | 'webm' | undefined {
  if (head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp') return 'mp4'
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm'
  return undefined
}

export class PhoneFileError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function receivePhoneFile(dataDir: string, body: import('node:http').IncomingMessage, limit = UPLOAD_LIMIT): Promise<{ id: string; file: string; bytes: number; kind: 'mp4' | 'webm' }> {
  const id = `f${randomBytes(12).toString('hex')}`
  const file = phoneFilePath(dataDir, id)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  try {
    const bytes = await receiveFile(body, file, limit)
    const handle = await open(file, 'r')
    const head = Buffer.alloc(12)
    try {
      await handle.read(head, 0, 12, 0)
    } finally {
      await handle.close()
    }
    const kind = videoKind(head)
    if (!kind) throw new PhoneFileError(415, 'not a video FormREC can narrate over (MP4, MOV or WebM)')
    return { id, file, bytes, kind }
  } catch (error) {
    await rm(path.dirname(file), { recursive: true, force: true })
    if (error instanceof UploadTooLarge) throw new PhoneFileError(413, error.message)
    throw error
  }
}

export async function removePhoneFile(dataDir: string, id: string): Promise<void> {
  await rm(path.dirname(phoneFilePath(dataDir, id)), { recursive: true, force: true })
}

/** Files and capture folders older than a day: a take that never stopped, a file never recorded over. */
export async function sweepPhoneFiles(dataDir: string, now = Date.now()): Promise<number> {
  let removed = 0
  for (const sub of ['files', 'captures']) {
    const root = path.join(dataDir, 'phone', sub)
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (!/^[fc][a-f0-9]{24}$/.test(name)) continue
      const info = await stat(path.join(root, name)).catch(() => undefined)
      if (info && now - info.mtimeMs > DAY) {
        await rm(path.join(root, name), { recursive: true, force: true })
        removed += 1
      }
    }
  }
  return removed
}

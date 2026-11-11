/**
 * The "Video in the page" choice for form.md (R4-76): the share's MP4 as a file in form.md, so the page plays it.
 * form.md makes a video block only from its own files (`![title](f:<id>)` after POST /api/files), so the recording's
 * MP4 is uploaded as a multipart form (fields purpose, workspace_id, page_id and name, then `file`; form.md reads the
 * fields in that order). form.md's limit (its setting files.max_upload_mb, 50 by default) and the type it sniffs
 * (video/mp4) come from its code; a refusal is returned as a reason and the caller falls back to the card.
 *
 * The MP4 is the one the share page already makes, never a second encoder path: the rendition the share page plays by
 * default (the highest at or below 720 high, made by edit), else share-download.mp4 when it is newer than the
 * recording, else one made now through edit's exporter (share's makeMp4). Its sha-256 is kept in formmd.json beside
 * the file's id, so publishing an unchanged recording again uploads nothing.
 */
import { createHash } from 'node:crypto'
import { createReadStream, openAsBlob } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { MP4, pickRendition, renditionsOf } from '../share/content.js'
import { makeMp4 } from '../share/media.js'
import { OutgoingError, send } from './outgoing.js'

/** The upload takes as long as the file needs on a local network, not the 15 seconds an API call gets. */
const UPLOAD_TIMEOUT_MS = 20 * 60_000

export interface VideoSource { file: string; sha256: string; bytes: number }

async function newerThanRecording(library: Library, id: string, file: string): Promise<boolean> {
  const dir = library.folder(id)
  const mp4 = await stat(file).then((s) => (s.isFile() && s.size > 0 ? s.mtimeMs : undefined), () => undefined)
  if (mp4 === undefined) return false
  const rec = await stat(path.join(dir, 'recording.json')).then((s) => s.mtimeMs, () => 0)
  return mp4 >= rec
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** The MP4 to put in the page, or an OutgoingError saying why there is none (the caller then keeps the card). */
export async function videoSource(library: Library, rec: Recording): Promise<VideoSource> {
  if (rec.mode === 'audio') throw new OutgoingError('this recording has no picture')
  const dir = library.folder(rec.id)
  const rendition = pickRendition(await renditionsOf(library, rec.id), undefined)
  let file = rendition ? path.join(dir, rendition.name) : path.join(dir, MP4)
  if (!rendition && !(await newerThanRecording(library, rec.id, file))) {
    try {
      file = path.join(dir, await makeMp4(library, rec))
    } catch (error) {
      throw new OutgoingError(`the MP4 could not be made: ${(error as Error).message}`)
    }
  }
  const bytes = (await stat(file)).size
  return { file, sha256: await sha256(file), bytes }
}

/** Whether form.md still has the file (a one byte range read), so a deleted file is uploaded again. */
export async function fileStillThere(base: string, headers: Record<string, string>, fileId: string): Promise<boolean> {
  const r = await send({ url: `${base}/files/${fileId}`, headers: { ...headers, Range: 'bytes=0-0' }, lan: true }).catch(() => undefined)
  return r !== undefined && (r.status === 200 || r.status === 206)
}

export interface Uploaded { fileId: string }

/** What form.md's file ids look like (letters, digits, - and _); the id goes into a URL path and into Markdown, so nothing else is used. */
export const FILE_ID = /^[A-Za-z0-9_-]{1,80}$/

/**
 * POST /api/files with the MP4 attached to the page. A 4xx (too large, not allowed, no permission) is returned as a
 * reason in form.md's own words; anything else (form.md down, a 5xx) is thrown like any other failed call.
 */
export async function uploadVideo(base: string, headers: Record<string, string>, ids: { workspaceId: string; pageId: string }, name: string, src: VideoSource): Promise<Uploaded | { reason: string }> {
  const form = new FormData()
  form.append('purpose', 'attachment')
  form.append('workspace_id', ids.workspaceId)
  form.append('page_id', ids.pageId)
  form.append('name', name)
  form.append('file', await openAsBlob(src.file, { type: 'video/mp4' }), name)
  const reply = await send({ url: `${base}/api/files`, method: 'POST', headers, form, lan: true, timeoutMs: UPLOAD_TIMEOUT_MS })
  if (reply.ok) {
    const id = (reply.json as { file?: { id?: unknown } } | undefined)?.file?.id
    if (typeof id !== 'string' || !id) throw new OutgoingError('form.md did not return the uploaded file')
    if (!FILE_ID.test(id)) return { reason: 'form.md returned a file id this client will not put in a page' }
    return { fileId: id }
  }
  if (reply.status >= 400 && reply.status < 500) {
    const j = reply.json as { error?: { message?: unknown } } | undefined
    const said = typeof j?.error?.message === 'string' ? j.error.message : `answered ${reply.status}`
    return { reason: `form.md refused the video (${said})` }
  }
  throw new OutgoingError(`form.md answered ${reply.status} for the video`, reply.status, reply.status >= 500)
}

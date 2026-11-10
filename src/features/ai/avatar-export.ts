/**
 * The AI avatar for edit's exporter (Loom R2-45: the avatar drawn into MP4 exports like the effects bubble). For a
 * recording whose avatar is on, this makes ai-avatar-export.mp4 beside it: the avatar rendered for the recording's whole
 * length (avatar-raster.ts), labelled, which edit places exactly where it places the camera bubble. The file is kept
 * and reused while the inputs (the lip sync, the look, the photo, the length) stay the same; the voice-over joins the
 * export's sound through the recording's tracks or, for a recording without tracks, as the file ai-voice.wav.
 */
import { createHash } from 'node:crypto'
import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Recording } from '../../model/recording.js'
import { atomicWrite, type Library } from '../../store/library.js'
import { seedOf } from '../../../web/src/avatar-motion.js'
import { avatarOn, aiFile } from './avatar-view.js'
import { decodePhoto, renderAvatarVideo, TILE, type RasterInput } from './avatar-raster.js'

export const EXPORT_FILE = 'ai-avatar-export.mp4'
const KEY_FILE = 'ai-avatar-export.json'
/** Bumped when the drawing changes, so an older render is not reused. */
const VERSION = 1

export interface AvatarExport {
  /** The avatar video, a square tile as long as the recording. */
  file: string
  /** The voice-over to mix in when it is not already a track of the recording. */
  voice?: string
}

export async function prepareAvatarExport(library: Library, rec: Recording): Promise<AvatarExport | undefined> {
  const ai = await aiFile(library, rec.id)
  if (!avatarOn(ai)) return undefined
  const dir = library.folder(rec.id)
  const a = ai.avatar
  const photoFile = a.look === 'photo' && a.photo ? a.photo.file : undefined
  const photoBytes = photoFile ? await readFile(path.join(dir, photoFile)).catch(() => undefined) : undefined
  const look = a.look === 'photo' && !photoBytes ? 'classic' : (a.look ?? 'classic')
  const visemes = a.visemes
  const voice = ai.voice.track ? undefined : path.join(dir, ai.voice.file)
  // The older loudness levels alone have no lip sync to draw from: the export has no avatar then.
  if (!visemes) return undefined
  const key = createHash('sha256')
    .update(JSON.stringify({ VERSION, look, visemes, seed: a.seed ?? seedOf(rec.id), durationMs: rec.durationMs, size: TILE, landmarks: a.photo?.landmarks }))
    .update(photoBytes ?? '')
    .digest('hex')
  const out = path.join(dir, EXPORT_FILE)
  const cached = await readFile(path.join(dir, KEY_FILE), 'utf8').then((t) => (JSON.parse(t) as { key?: string }).key, () => undefined)
  if (cached !== key || !(await readFile(out).then(() => true, () => false))) {
    const input: RasterInput = {
      look, visemes, seed: a.seed ?? seedOf(rec.id), durationMs: Math.max(1000, rec.durationMs),
      ...(look === 'photo' && photoFile ? { photo: { ...(await decodePhoto(path.join(dir, photoFile))), landmarks: a.photo!.landmarks } } : {}),
    }
    const tmp = path.join(dir, `${EXPORT_FILE}.tmp.mp4`)
    try {
      await renderAvatarVideo(input, tmp)
      await rename(tmp, out)
    } catch (error) {
      await rm(tmp, { force: true })
      throw error
    }
    await atomicWrite(path.join(dir, KEY_FILE), `${JSON.stringify({ key })}\n`)
  }
  return { file: out, ...(voice ? { voice } : {}) }
}

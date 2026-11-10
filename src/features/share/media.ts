/**
 * Pictures and files made with FFmpeg when it is present (detected at run time; FORMREC_FFMPEG names another one):
 * the poster for link previews (share-poster.jpg), the looping GIF for email (share-preview.gif, R3-26), and an MP4
 * the owner can download (share-download.mp4, R3-28, rendered by edit's exporter). Each goes in the recording's folder under a name the feature's
 * `files` pattern allows. When FFmpeg is absent the caller gets a clear message and nothing is made.
 */
import { execFile } from 'node:child_process'
import { copyFile, link, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { ffmpegPath } from '../../studio/remux.js'
import { serviceFor } from '../edit/index.js'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { GIF, mediaFiles, MP4, POSTER } from './content.js'
import { ShareError } from './store.js'

const run = promisify(execFile)

export async function hasFfmpeg(ffmpeg = ffmpegPath()): Promise<boolean> {
  try {
    await run(ffmpeg, ['-version'], { timeout: 5000 })
    return true
  } catch {
    return false
  }
}

async function make(library: Library, rec: Recording, out: string, args: (input: string, output: string) => string[], timeout: number): Promise<string> {
  const ffmpeg = ffmpegPath()
  if (!(await hasFfmpeg(ffmpeg))) throw new ShareError(501, 'FFmpeg was not found. Install it (or set FORMREC_FFMPEG) to make posters, GIFs and MP4 files.')
  const media = await mediaFiles(library, rec)
  if (!media.video || rec.mode === 'audio') throw new ShareError(409, 'this recording has no picture')
  const dir = library.folder(rec.id)
  const tmp = path.join(dir, `${out}.tmp${path.extname(out)}`)
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args(path.join(dir, media.video), tmp)], { timeout })
    await rename(tmp, path.join(dir, out))
  } catch (error) {
    await rm(tmp, { force: true })
    if (error instanceof ShareError) throw error
    throw new ShareError(502, 'FFmpeg could not read this recording')
  }
  return out
}

/**
 * The link-preview poster as a JPEG: from the recording's poster (edit's auto thumbnail, edit-thumb.png) when it has
 * one, so a preview shows the same picture as the library; else a still from a second in.
 */
export async function makePoster(library: Library, rec: Recording): Promise<string> {
  const thumb = path.join(library.folder(rec.id), 'edit-thumb.png')
  if (await stat(thumb).then((s) => s.isFile() && s.size > 0, () => false)) {
    return make(library, rec, POSTER, (_i, o) => ['-protocol_whitelist', 'file', '-i', thumb, '-frames:v', '1', '-q:v', '4', o], 60_000)
  }
  const at = rec.durationMs > 3000 ? '1' : '0'
  return make(library, rec, POSTER, (i, o) => ['-ss', at, '-i', i, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '4', o], 60_000)
}

/** Four seconds at 10 frames a second, 480 wide, with its own palette, looping. */
export function makeGif(library: Library, rec: Recording): Promise<string> {
  const at = rec.durationMs > 6000 ? '1' : '0'
  return make(library, rec, GIF, (i, o) => [
    '-ss', at, '-t', '4', '-i', i,
    '-vf', 'fps=10,scale=480:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer',
    '-loop', '0', o,
  ], 120_000)
}

/**
 * The owner's MP4 (R3-28): rendered by edit's exporter, the one MP4 exporter (it knows the edit list and Live Rewind
 * trims, the annotate track and effects' bubble), then placed under share's own name (share-download.mp4, a hard
 * link to edit's file when the file system allows, else a copy) so the share page's fixed file list serves it.
 */
export async function makeMp4(library: Library, rec: Recording): Promise<string> {
  if (!(await hasFfmpeg())) throw new ShareError(501, 'FFmpeg was not found. Install it (or set FORMREC_FFMPEG) to make posters, GIFs and MP4 files.')
  if (rec.mode === 'audio') throw new ShareError(409, 'this recording has no picture')
  const svc = serviceFor(library)
  let job
  try {
    job = await (await svc.startExport(rec.id, { format: 'mp4', height: 720 })).done
  } catch (error) {
    throw new ShareError(409, (error as Error).message)
  }
  if (job.state !== 'done' || !job.file) throw new ShareError(502, job.error ?? 'the export failed')
  const dir = library.folder(rec.id)
  const tmp = path.join(dir, `${MP4}.tmp.mp4`)
  try {
    await rm(tmp, { force: true })
    await link(path.join(dir, job.file), tmp).catch(() => copyFile(path.join(dir, job.file!), tmp))
    await rename(tmp, path.join(dir, MP4))
  } catch {
    await rm(tmp, { force: true })
    throw new ShareError(502, 'the MP4 could not be placed for the share page')
  }
  return MP4
}

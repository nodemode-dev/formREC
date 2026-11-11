/**
 * What the documents feature does with media, when FFmpeg is on this computer (FORMREC_FFMPEG or the PATH, as
 * studio/remux.ts): read a video's length, and hand exports and posters to the edit feature, which owns both (one
 * exporter, edit's, and one poster, edit's auto thumbnail). FFmpeg may open local files only (-protocol_whitelist
 * file). Without FFmpeg, import still works (no length, no poster) and export says what to install.
 */
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Recording } from '../../model/recording.js'
import { atomicWrite, type Library } from '../../store/library.js'
import { ffmpegPath } from '../../studio/remux.js'
import { serviceFor } from '../edit/index.js'
import type { Layout } from '../edit/media.js'

const run = promisify(execFile)

/** The poster is edit's auto thumbnail; documents-poster.png is no longer made (older recordings may still hold one). */
export const POSTER = 'edit-thumb.png'
export const IMPORTED_MP4 = 'documents-video.mp4'
/** The files this feature adds to a recording's folder, as the media route checks them (old posters and exports too). */
export const FILES = /^(documents-poster\.png|documents-video\.mp4|documents-export-[a-z0-9]{8}\.(mp4|webm|m4a|wav|srt))$/

let probed: Promise<boolean> | undefined

/** Whether FFmpeg answers (asked once per run). */
export function hasFfmpeg(): Promise<boolean> {
  probed ??= run(ffmpegPath(), ['-version'], { timeout: 10_000 }).then(() => true, () => false)
  return probed
}

/** The length of a media file in ms, from FFmpeg's reading of its header; undefined when it cannot tell. */
export async function probeDuration(file: string): Promise<number | undefined> {
  if (!(await hasFfmpeg())) return undefined
  const text = await run(ffmpegPath(), ['-hide_banner', '-protocol_whitelist', 'file', '-i', file], { timeout: 60_000 }).then(
    (r) => r.stderr,
    (error: { stderr?: string }) => error.stderr ?? '',
  )
  const m = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(text)
  if (!m) return undefined
  return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000)
}

/**
 * The poster: edit's auto thumbnail (edit-thumb.png, 1280x720, the sharp and typical frame of the edit), the one
 * poster FormRec makes. Edit makes it when a recording is saved; documents makes no picture of its own. True when
 * the recording has one after the call (made now if FFmpeg is here and there was none).
 */
export async function makePoster(library: Library, rec: Recording): Promise<boolean> {
  const out = path.join(library.folder(rec.id), POSTER)
  if (await stat(out).then((s) => s.size > 0, () => false)) return true
  if (!(await hasFfmpeg()) || rec.durationMs < 200 || rec.mode === 'audio') return false
  await serviceFor(library).thumbnail(rec.id, { kind: 'auto' }).catch(() => undefined)
  return stat(out).then((s) => s.size > 0, () => false)
}

export type ExportFormat = 'mp4' | 'webm' | 'm4a' | 'wav'
export type ExportLayout = Layout
export type ExportCaptions = 'none' | 'sidecar' | 'burn'

/**
 * One export, rendered by edit's exporter (src/features/edit/service.ts startExport), the one MP4 exporter: it knows
 * the edit list (cuts, clips, Live Rewind trims), the annotate track, effects' camera bubble, the frame and music.
 * Documents passes what its dialog asks for: the format, the studio layout and the captions (burn is edit's burnt
 * captions; sidecar writes edit's captions for the edited timeline as `srtName` beside the file). Resolves with the
 * file edit wrote (edit-v<version>-720p[-<layout>][-clean].<ext>) and the captions file, if any.
 */
export async function renderExport(
  library: Library, id: string, options: { format: ExportFormat; layout: ExportLayout; captions: ExportCaptions; noiseFilter?: boolean },
  srtName: string, onProgress: (p: number) => void, signal?: AbortSignal,
): Promise<{ file: string; captionsFile?: string }> {
  const svc = serviceFor(library)
  const { done } = await svc.startExport(id, { format: options.format, height: 720, captions: options.captions === 'burn', layout: options.layout, ...(options.noiseFilter ? { noiseFilter: true } : {}) }, (j) => onProgress(Math.min(0.99, j.percent / 100)), signal)
  const job = await done
  if (job.state !== 'done' || !job.file) throw new Error(job.error ?? 'the export failed')
  if (options.captions !== 'sidecar') return { file: job.file }
  await atomicWrite(path.join(library.folder(id), srtName), await svc.captionsSrt(id))
  return { file: job.file, captionsFile: srtName }
}


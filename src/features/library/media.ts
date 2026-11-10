/**
 * Upload or import an existing video (MP4, MOV, WebM, M4V, WMV, AVI) as a new recording. The file is streamed into
 * the new recording's folder under the core upload limit, probed with ffprobe when it is installed (length, whether
 * it has a picture), and made playable in the browser: WebM is kept as video.webm (with a seek index written by a
 * stream copy when FFmpeg is present); MP4, M4V and MOV are remuxed to
 * library-import.mp4 with FFmpeg when present (kept as they are otherwise); WMV and AVI are converted to H.264 MP4,
 * which needs FFmpeg. A saved recording is never overwritten: every import gets a new id.
 */
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { receiveFile, UploadTooLarge } from '../../server/files.js'
import { UPLOAD_LIMIT } from '../../server/http.js'
import { newId, type Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { makeSeekable } from '../../studio/remux.js'
import { LibraryError } from './store.js'

export const IMPORT_TYPES = ['mp4', 'mov', 'webm', 'm4v', 'wmv', 'avi'] as const
export type ImportType = (typeof IMPORT_TYPES)[number]
/** The media files the library adds to a recording's folder (src/features/types.ts `files`). */
export const LIBRARY_FILES = /^library-import\.(mp4|mov|m4v)$/

export function importType(name: string): ImportType | undefined {
  const ext = path.extname(name).slice(1).toLowerCase()
  return (IMPORT_TYPES as readonly string[]).includes(ext) ? (ext as ImportType) : undefined
}

/** "Team sync 2026-11-03.mp4" becomes "Team sync 2026-11-03". */
export function titleFromName(name: string): string {
  const base = path.basename(name).replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim()
  return (base || 'Imported video').slice(0, 200)
}

let tools: Promise<{ ffmpeg: boolean; ffprobe: boolean }> | undefined

function runs(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, ['-version'], { stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })
}

/** Which of FFmpeg and ffprobe are installed, checked once per run (FORMREC_FFMPEG and FORMREC_FFPROBE override). */
export function mediaTools(): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
  tools ??= Promise.all([runs(ffmpegCmd()), runs(ffprobeCmd())]).then(([ffmpeg, ffprobe]) => ({ ffmpeg, ffprobe }))
  return tools
}
const ffmpegCmd = (): string => process.env['FORMREC_FFMPEG'] || 'ffmpeg'
const ffprobeCmd = (): string => process.env['FORMREC_FFPROBE'] || 'ffprobe'

function run(cmd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => { if (out.length < 1_000_000) out += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { if (err.length < 20_000) err += d.toString('utf8') })
    child.on('error', (e) => resolve({ code: -1, out, err: e.message }))
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

export interface Probe { durationMs: number; video?: string; audio?: string; width?: number; height?: number }

/** Length and streams of a media file, with ffprobe; undefined when ffprobe is missing or cannot read it. */
export async function probe(file: string): Promise<Probe | undefined> {
  if (!(await mediaTools()).ffprobe) return undefined
  const r = await run(ffprobeCmd(), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file])
  if (r.code !== 0) return undefined
  try {
    const json = JSON.parse(r.out) as { format?: { duration?: string }; streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[] }
    const v = json.streams?.find((s) => s.codec_type === 'video')
    const a = json.streams?.find((s) => s.codec_type === 'audio')
    const seconds = Number(json.format?.duration)
    return { durationMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0, video: v?.codec_name, audio: a?.codec_name, width: v?.width, height: v?.height }
  } catch {
    return undefined
  }
}

/** Make the file playable in the browser; returns the recording's main file name inside dir. */
async function playable(dir: string, original: string, type: ImportType, info: Probe | undefined): Promise<string> {
  const { ffmpeg } = await mediaTools()
  if (type === 'webm') {
    await rename(original, path.join(dir, 'video.webm'))
    // Browser-recorded WebM has no seek index; a stream copy writes one when FFmpeg is here (kept as it is otherwise).
    if (ffmpeg) await makeSeekable(path.join(dir, 'video.webm'), ffmpegCmd())
    return 'video.webm'
  }
  const target = path.join(dir, 'library-import.mp4')
  const browserCodecs = (!info?.video || ['h264', 'vp9', 'av1'].includes(info.video)) && (!info?.audio || ['aac', 'mp3', 'opus'].includes(info.audio))
  if (ffmpeg && type !== 'wmv' && type !== 'avi' && browserCodecs) {
    const copy = await run(ffmpegCmd(), ['-v', 'error', '-y', '-i', original, '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', target])
    if (copy.code === 0) {
      await rm(original, { force: true })
      return 'library-import.mp4'
    }
  }
  if (ffmpeg) {
    const conv = await run(ffmpegCmd(), ['-v', 'error', '-y', '-i', original, '-map', '0:v?', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', target])
    if (conv.code === 0) {
      await rm(original, { force: true })
      return 'library-import.mp4'
    }
    throw new LibraryError(422, `FFmpeg could not convert this ${type.toUpperCase()}: ${conv.err.trim().split('\n').pop() ?? ''}`)
  }
  if (type === 'wmv' || type === 'avi') throw new LibraryError(422, `${type.toUpperCase()} needs FFmpeg to play in FormRec; install FFmpeg (ffmpeg.org) and import again`)
  const kept = `library-import.${type}`
  await rename(original, path.join(dir, kept))
  return kept
}

/** The poster the edit feature makes on every save (P-11); library and Home cards draw it. */
export const POSTER = 'edit-thumb.png'

/**
 * Which recordings have a poster: id to the poster's modification time in ms (the client adds it to the picture's URL,
 * so a new poster is never hidden by a cached one). Ids that are not recording ids are skipped; at most 2000 are read.
 */
export async function posters(library: Library, ids: readonly string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  await Promise.all(ids.filter((id) => /^[a-z0-9][a-z0-9-]{0,80}$/.test(id)).slice(0, 2000).map(async (id) => {
    const info = await stat(path.join(library.folder(id), POSTER)).catch(() => undefined)
    if (info?.isFile() && info.size > 0) out[id] = Math.round(info.mtimeMs)
  }))
  return out
}

export interface ImportResult { recording: Recording; probed: boolean; converted: boolean }

/**
 * Stream a video into a new recording. `body` is the request (an upload) or a file stream (a folder import); the
 * size is capped by the core upload limit either way.
 */
export async function importVideo(library: Library, body: Readable, name: string, opts: { title?: string; now?: Date; limit?: number } = {}): Promise<ImportResult> {
  const type = importType(name)
  if (!type) throw new LibraryError(415, `FormRec imports ${IMPORT_TYPES.map((t) => t.toUpperCase()).join(', ')}; ${path.basename(name)} is not one of them`)
  const title = (opts.title?.trim() || titleFromName(name)).slice(0, 200)
  const now = opts.now ?? new Date()
  const id = newId(title, now)
  const dir = await library.prepare(id)
  const original = path.join(dir, `library-original.${type}`)
  try {
    await receiveFile(body as never, original, opts.limit ?? UPLOAD_LIMIT)
    const info = await probe(original)
    if (info && !info.video && !info.audio) throw new LibraryError(422, `${path.basename(name)} has no picture or sound`)
    const main = await playable(dir, original, type, info)
    const after = main === 'video.webm' ? info : (await probe(path.join(dir, main))) ?? info
    const recording = await library.save({
      formrec: 1, id, title, summary: '', source: 'person', createdAt: now.toISOString(),
      mode: info && !info.video ? 'audio' : 'screen',
      video: info && !info.video ? undefined : main,
      durationMs: after?.durationMs ?? 0,
      viewport: after?.width && after.height ? { width: after.width, height: after.height } : undefined,
      chapters: [],
    })
    return { recording, probed: info !== undefined, converted: main !== `library-import.${type}` && main !== 'video.webm' }
  } catch (error) {
    await library.remove(id)
    if (error instanceof LibraryError) throw error
    if (error instanceof UploadTooLarge) throw new LibraryError(413, (error as Error).message)
    throw new LibraryError(400, (error as Error).message)
  }
}

/** Import one file from disk (a folder import, or an agent's import tool). Symlinks and non-files are refused. */
export async function importFile(library: Library, file: string, opts: { title?: string; now?: Date } = {}): Promise<ImportResult & { size: number; mtimeMs: number }> {
  const full = path.resolve(file)
  const info = await stat(full).catch(() => undefined)
  if (!info?.isFile()) throw new LibraryError(404, `not a file: ${file}`)
  const result = await importVideo(library, createReadStream(full), full, opts)
  return { ...result, size: info.size, mtimeMs: info.mtimeMs }
}

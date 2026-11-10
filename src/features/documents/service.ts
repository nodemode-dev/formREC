/**
 * The documents feature's work, shared by its routes and its MCP tools: open a package or a video from a file, the
 * recent list, reveal a recording's folder, rename, and export jobs.
 */
import { spawn } from 'node:child_process'
import { copyFile, lstat, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Recording } from '../../model/recording.js'
import { atomicWrite, type Library } from '../../store/library.js'
import { makeSeekable } from '../../studio/remux.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { adopt, freshId, importPackage, PackageError, stagingDir } from './package.js'
import { OPENABLE } from './deeplink.js'
import {
  chaptersSrt, exportPlan, hasFfmpeg, IMPORTED_MP4, probeDuration, runFfmpeg,
  type ExportCaptions, type ExportFormat, type ExportLayout,
} from './media.js'

export const FEATURE_ID = 'documents'
/** The same limit as an upload (src/server/http.ts UPLOAD_LIMIT). */
export const OPEN_LIMIT = 4 * 1024 * 1024 * 1024

export type Kind = 'package' | 'webm' | 'mp4'

/** What a file is, by its first bytes (never by its name). */
export async function sniff(file: string): Promise<Kind | undefined> {
  const fh = await open(file, 'r')
  try {
    const head = Buffer.alloc(12)
    const { bytesRead } = await fh.read(head, 0, 12, 0)
    if (bytesRead >= 4 && head.readUInt32LE(0) === 0x04034b50) return 'package'
    if (bytesRead >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'webm'
    if (bytesRead >= 12 && head.toString('latin1', 4, 8) === 'ftyp') return 'mp4'
    return undefined
  } finally {
    await fh.close()
  }
}

/** A title from a file name: the name without its extension, plain characters, at most 200. */
export function titleFrom(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/')).replace(/\.[A-Za-z0-9]{1,8}$/, '')
  const clean = base.replace(/[\0-\x1f\x7f]/g, '').replace(/[_]+/g, ' ').trim().slice(0, 200)
  return clean === '' ? 'Imported video' : clean
}

/** Make a recording from a video file (moved when `move`, else copied). Never touches an existing recording. */
export async function importVideo(library: Library, file: string, kind: 'webm' | 'mp4', name: string, move: boolean, now = new Date()): Promise<Recording> {
  const staging = await stagingDir(library.dataDir, 'video')
  try {
    const video = kind === 'webm' ? 'video.webm' : IMPORTED_MP4
    const dest = path.join(staging, video)
    if (move) await rename(file, dest)
    else await copyFile(file, dest)
    if (kind === 'webm') await makeSeekable(dest)
    const title = titleFrom(name)
    const id = await freshId(library, title, now)
    const durationMs = (await probeDuration(dest)) ?? 0
    const rec = await adopt(library, staging, {
      formrec: 1, id, title, summary: '', source: 'person', createdAt: now.toISOString(), mode: 'screen', video, tracks: [], pauses: [], durationMs, chapters: [],
    })
    return rec
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

/** Open a file that is already in FormRec's hands (an upload, moved) or the person's (a path, copied). */
export async function openFile(library: Library, file: string, name: string, move: boolean): Promise<{ recording: Recording; kind: Kind; importedFrom?: string }> {
  const kind = await sniff(file)
  if (kind === 'package') {
    const done = await importPackage(library, file)
    if (move) await rm(file, { force: true })
    return { ...done, kind }
  }
  if (kind === 'webm' || kind === 'mp4') return { recording: await importVideo(library, file, kind, name, move), kind }
  if (move) await rm(file, { force: true })
  throw new PackageError('FormRec opens .frec packages and WebM or MP4 videos; this file is neither')
}

/** Check a path a person or the desktop shell named: absolute, an openable kind, a regular file, not too large. */
export async function checkOpenPath(file: string, dataDir: string, roots?: readonly string[]): Promise<string> {
  if (!path.isAbsolute(file) || /[\0\r\n]/.test(file)) throw new PackageError('give an absolute path')
  if (!OPENABLE.test(file)) throw new PackageError('FormRec opens .frec packages and .webm, .mp4, .m4v or .mov videos')
  const real = await realpath(file).catch(() => { throw new PackageError(`${file} does not exist`) })
  if (!OPENABLE.test(real)) throw new PackageError(`${file} points at a file FormRec does not open`)
  const info = await lstat(real)
  if (!info.isFile()) throw new PackageError(`${file} is not a file`)
  if (info.size > OPEN_LIMIT) throw new PackageError(`${file} is larger than ${OPEN_LIMIT} bytes`)
  const data = await realpath(dataDir).catch(() => path.resolve(dataDir))
  if (inside(real, data)) throw new PackageError('that file is inside the FormRec data folder already')
  if (roots && !(await Promise.all(roots.map((r) => realpath(r).catch(() => r)))).some((r) => inside(real, r))) {
    throw new PackageError(`FormRec reads and writes packages under ${roots.join(' or ')} only`)
  }
  return real
}

function inside(file: string, root: string): boolean {
  const rel = path.relative(root, file)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** Where an agent may read and write packages: the person's home folder and the temporary folder. */
export function agentRoots(): string[] {
  return [os.homedir(), os.tmpdir()]
}

/** Check where an agent asked for a package to be written: a new .frec in an existing folder under the roots. */
export async function checkExportPath(file: string, roots: readonly string[]): Promise<string> {
  if (!path.isAbsolute(file) || !file.toLowerCase().endsWith('.frec') || /[\0\r\n]/.test(file)) throw new PackageError('give an absolute path ending in .frec')
  const dir = await realpath(path.dirname(file)).catch(() => { throw new PackageError(`the folder ${path.dirname(file)} does not exist`) })
  if (!(await Promise.all(roots.map((r) => realpath(r).catch(() => r)))).some((r) => inside(path.join(dir, 'x'), r))) {
    throw new PackageError(`FormRec reads and writes packages under ${roots.join(' or ')} only`)
  }
  const out = path.join(dir, path.basename(file))
  if (await lstat(out).then(() => true, () => false)) throw new PackageError(`${out} exists; FormRec never replaces a file`)
  return out
}

// The recent list: <data>/documents/recent.json.

const RecentItemSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
  openedAt: z.string().max(40),
  /** When the recording came from a file on disk: that file. */
  path: z.string().max(4096).optional(),
})
const RecentSchema = z.object({ items: z.array(RecentItemSchema).max(50) })
export const RECENT_MAX = 20

export interface RecentEntry { id: string; title?: string; openedAt: string; path?: string; name?: string; exists: boolean; fileExists?: boolean }

export async function readRecent(dataDir: string): Promise<z.infer<typeof RecentItemSchema>[]> {
  const value = await readFeatureJson(dataDir, FEATURE_ID, 'recent', RecentSchema).catch(() => undefined)
  return value?.items ?? []
}

/** Put a recording first in the recent list (with the file it came from, when there is one). */
export async function touchRecent(dataDir: string, id: string, now: Date, file?: string): Promise<void> {
  const items = await readRecent(dataDir)
  const prior = items.find((i) => i.id === id)
  const next = [{ id, openedAt: now.toISOString(), ...(file ?? prior?.path ? { path: file ?? prior?.path } : {}) }, ...items.filter((i) => i.id !== id)].slice(0, RECENT_MAX)
  await writeFeatureJson(dataDir, FEATURE_ID, 'recent', RecentSchema, { items: next })
}

export async function clearRecent(dataDir: string, id?: string): Promise<void> {
  const items = id ? (await readRecent(dataDir)).filter((i) => i.id !== id) : []
  await writeFeatureJson(dataDir, FEATURE_ID, 'recent', RecentSchema, { items })
}

/** The recent list with titles, and whether each recording (and the file it came from) is still there. */
export async function recentList(library: Library, limit = RECENT_MAX): Promise<RecentEntry[]> {
  const items = (await readRecent(library.dataDir)).slice(0, limit)
  return Promise.all(items.map(async (item) => {
    const rec = await library.get(item.id).catch(() => undefined)
    const entry: RecentEntry = { id: item.id, title: rec?.title, openedAt: item.openedAt, exists: rec !== undefined }
    if (item.path) {
      entry.path = item.path
      entry.name = path.basename(item.path)
      entry.fileExists = await stat(item.path).then((s) => s.isFile(), () => false)
    }
    return entry
  }))
}

// Reveal in Finder, Explorer or the file manager.

export interface Reveal { command: string; args: string[] }

export function revealCommand(folder: string, platform: NodeJS.Platform = process.platform): Reveal {
  if (platform === 'darwin') return { command: 'open', args: ['-R', path.join(folder, 'recording.json')] }
  if (platform === 'win32') return { command: 'explorer.exe', args: [`/select,${path.win32.join(folder, 'recording.json')}`] }
  return { command: 'xdg-open', args: [folder] }
}

/** Run the platform's opener on a recording's folder. FORMREC_REVEAL=off answers with the command and runs nothing. */
export function reveal(folder: string, env: NodeJS.ProcessEnv = process.env): Reveal & { ran: boolean } {
  const cmd = revealCommand(folder)
  if (env.FORMREC_REVEAL === 'off') return { ...cmd, ran: false }
  const child = spawn(cmd.command, cmd.args, { detached: true, stdio: 'ignore' })
  child.on('error', () => undefined)
  child.unref()
  return { ...cmd, ran: true }
}

// Rename: the title changes, the folder id stays (ids are the handle links and agents use).

export const RenameSchema = z.object({ title: z.string().trim().min(1).max(200) })

export async function renameRecording(library: Library, id: string, title: string): Promise<Recording> {
  const rec = await library.get(id)
  if (!rec) throw new PackageError(`no recording ${id}`)
  return library.save({ ...rec, title })
}

// Export jobs, in memory for the run.

export const ExportSchema = z.object({
  format: z.enum(['mp4', 'webm', 'm4a', 'wav']).default('mp4'),
  layout: z.enum(['bubble', 'screen', 'camera', 'side']).default('bubble'),
  captions: z.enum(['none', 'sidecar', 'burn']).default('none'),
})

export interface Job {
  job: string
  recording: string
  format: ExportFormat
  state: 'running' | 'done' | 'failed'
  progress: number
  file?: string
  captionsFile?: string
  error?: string
}

const jobs = new Map<string, Job>()
const running = new Map<string, AbortController>()

export function job(id: string): Job | undefined {
  return jobs.get(id)
}

export function stopJobs(): void {
  for (const c of running.values()) c.abort()
  running.clear()
}

/** Start an export; resolves with the job at once, `done` settles when FFmpeg finishes. */
export async function startExport(library: Library, id: string, options: { format: ExportFormat; layout: ExportLayout; captions: ExportCaptions }): Promise<{ job: Job; done: Promise<Job> }> {
  const rec = await library.get(id)
  if (!rec) throw new PackageError(`no recording ${id}`)
  if (!(await hasFfmpeg())) throw new PackageError('Export needs FFmpeg. Install it (for example `brew install ffmpeg`, `apt install ffmpeg` or ffmpeg.org) or set FORMREC_FFMPEG to its path.')
  const name = randomBytes(4).toString('hex')
  const file = `documents-export-${name}.${options.format}`
  const plan = exportPlan(rec, options.format, options.layout, options.captions, file)
  const dir = library.folder(id)
  const entry: Job = { job: name, recording: id, format: options.format, state: 'running', progress: 0 }
  jobs.set(name, entry)
  if (jobs.size > 50) jobs.delete(jobs.keys().next().value as string)
  const controller = new AbortController()
  running.set(name, controller)
  const done = (async (): Promise<Job> => {
    try {
      if (options.captions === 'sidecar') {
        const srt = `documents-export-${name}.srt`
        await atomicWrite(path.join(dir, srt), chaptersSrt(rec))
        entry.captionsFile = srt
      }
      await runFfmpeg(dir, plan.args, rec.durationMs, (p) => { entry.progress = p }, controller.signal)
      entry.state = 'done'
      entry.progress = 1
      entry.file = file
    } catch (error) {
      entry.state = 'failed'
      entry.error = (error as Error).message
      await rm(path.join(dir, file), { force: true })
    } finally {
      running.delete(name)
    }
    return entry
  })()
  return { job: entry, done }
}

/** The exports a recording has (newest name order is not meaningful; the client lists them). */
export async function exportsOf(library: Library, id: string): Promise<string[]> {
  return (await readdir(library.folder(id)).catch(() => [] as string[])).filter((n) => /^documents-export-[a-z0-9]{8}\.(mp4|webm|m4a|wav|srt)$/.test(n))
}

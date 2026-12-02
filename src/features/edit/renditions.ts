/**
 * The share renditions (R3-33, R4-54), made by edit because edit owns exports: the smaller versions of a recording a
 * share page can switch between, in the recording's folder as share-360.mp4, share-720.mp4, share-1080.mp4 and
 * share-2160.mp4 (only heights at or below the source's) with share-renditions.json:
 *   { source: sha256 of the main export, inputs: a fingerprint of everything the export is made from,
 *     renditions: [{ name, height, width, kbps, bytes }] }
 * The main export is the recording as the share serves it, with the edit list, the Live Rewind trims, the annotate
 * track, the camera bubble, the frame, music and noise reduction drawn in: a recording that is only a picture file
 * (an upload, a headless take with no edits) is encoded from that file, anything else from edit's own render, kept
 * as a hidden file until the ladder is complete. Each step is encoded one after the other and the files and the JSON
 * are placed atomically as they finish, so a stopped run resumes where it left off, and a run whose inputs are
 * unchanged does nothing.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { EditError, isOriginal } from './ops.js'
import { FfmpegMissing, ffmpegInfo, ladderFor, masterHeight, probe, rungArgs, rungFile, runFfmpeg, RenderError, LADDER } from './media.js'
import { currentState, type EditService } from './service.js'
import { exportVoiceover } from '../voiceover/store.js'

export const RENDITIONS_FILE = 'share-renditions.json'
const PROGRESS_FILE = '.share-renditions-progress.json'
const MASTER_FILE = '.share-master.mp4'
const NAME = /^share-(360|720|1080|2160)\.mp4$/
/** Bumped when the encoding settings change, so older renditions are made again. */
const RECIPE = 'v2'

const RenditionSchema = z.object({
  name: z.string().regex(NAME),
  height: z.number().int().min(2).max(8640),
  width: z.number().int().min(2).max(15360),
  kbps: z.number().min(0),
  bytes: z.number().int().min(1),
})
export type Rendition = z.infer<typeof RenditionSchema>

const FileSchema = z.object({
  source: z.string().regex(/^[0-9a-f]{64}$/),
  inputs: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  renditions: z.array(RenditionSchema).min(1).max(LADDER.length),
})
export type RenditionsFile = z.infer<typeof FileSchema>

const ProgressSchema = z.object({
  source: z.string(),
  inputs: z.string(),
  sourceHeight: z.number().int(),
  renditions: z.array(RenditionSchema),
})

/** What a run reports while it works: the master export, then each height. */
export interface RenditionProgress {
  stage: 'master' | 'rung'
  /** The height being encoded (rung stage). */
  height?: number
  percent: number
  /** Heights finished so far, and all heights this run will make. */
  done: number[]
  planned: number[]
}

export interface RenditionsResult extends RenditionsFile {
  /** True when nothing was encoded because the inputs had not changed. */
  skipped: boolean
}

export interface RenditionsOptions {
  /** The person asked for the best quality: a slower encoder preset. */
  best?: boolean
  signal?: AbortSignal
  onProgress?: (p: RenditionProgress) => void
}

const exists = (file: string): Promise<boolean> => stat(file).then((s) => s.isFile() && s.size > 0, () => false)

/** share-renditions.json when it is valid and every file it lists is there at its size; else undefined. */
export async function readRenditions(folder: string): Promise<RenditionsFile | undefined> {
  try {
    const parsed = FileSchema.safeParse(JSON.parse(await readFile(path.join(folder, RENDITIONS_FILE), 'utf8')))
    if (!parsed.success) return undefined
    for (const r of parsed.data.renditions) {
      const s = await stat(path.join(folder, r.name)).catch(() => undefined)
      if (!s?.isFile() || s.size !== r.bytes) return undefined
    }
    return parsed.data
  } catch {
    return undefined
  }
}

/**
 * Removes the renditions and the JSON (the recording changed, or sharing stopped); with `all` also the unfinished
 * work (the hidden main export and the progress file).
 */
export async function dropRenditions(folder: string, all = true): Promise<void> {
  const names = [RENDITIONS_FILE, ...LADDER.map(rungFile), ...(all ? [PROGRESS_FILE, MASTER_FILE] : [])]
  await Promise.all(names.map((n) => rm(path.join(folder, n), { force: true })))
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function writeJson(folder: string, name: string, value: unknown): Promise<void> {
  const tmp = path.join(folder, `.${name}.${process.pid}.part`)
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
  await rename(tmp, path.join(folder, name))
}

/** A hash of everything the main export is made from, so an unchanged recording is not encoded again. */
async function fingerprint(svc: EditService, id: string, best: boolean): Promise<{ inputs: string; state: ReturnType<typeof currentState> }> {
  const { rec, edit } = await svc.file(id)
  const state = await svc.effective(rec, currentState(edit))
  const folder = svc.library.folder(id)
  const hash = createHash('sha256')
  hash.update(`${RECIPE}|${best ? 'best' : 'fast'}|${rec.durationMs}|${rec.video ?? ''}|${JSON.stringify(state)}`)
  const files = new Set<string>([...(rec.video ? [rec.video] : []), ...rec.tracks.map((t) => t.file)])
  if (state.music) files.add(state.music.file)
  for (const t of state.tts) files.add(t.file)
  for (const s of state.segments) if (s.source === 'file') files.add(s.file)
  const voice = await exportVoiceover(svc.library, rec).catch(() => undefined)
  hash.update(`|voiceover:${JSON.stringify(voice ? { ...voice, lines: voice.lines.map((l) => ({ ...l, file: path.basename(l.file) })) } : null)}`)
  for (const l of voice?.lines ?? []) files.add(path.basename(l.file))
  for (const name of [...files].sort()) {
    const s = await stat(path.join(folder, name)).catch(() => undefined)
    hash.update(`|${name}:${s?.size ?? 0}:${Math.round(s?.mtimeMs ?? 0)}`)
  }
  for (const name of ['annotate.json', 'effects.json', 'studio.json']) hash.update(`|${name}:${await readFile(path.join(folder, name), 'utf8').catch(() => '')}`)
  return { inputs: hash.digest('hex'), state }
}

/** Makes the ladder for a recording (see the file header). Throws EditError when there is nothing to make it from. */
export async function makeRenditions(svc: EditService, id: string, opts: RenditionsOptions = {}): Promise<RenditionsResult> {
  const rec = await svc.recording(id)
  const folder = svc.library.folder(id)
  if (rec.mode === 'audio' || (!rec.video && rec.tracks.length === 0)) throw new EditError('this recording has no picture')
  if (!(await ffmpegInfo()).found) throw new FfmpegMissing((await ffmpegInfo()).path)
  const best = opts.best === true
  const { inputs, state } = await fingerprint(svc, id, best)
  const spec = (await svc.sources(rec, [{ source: 'self', startMs: 0, endMs: 1 }])).get(rec.id)
  const picture = spec?.video
  if (!picture) throw new EditError('this recording has no picture')
  const sourceHeight = picture.height ?? 720
  const sourceWidth = picture.width ?? Math.round((sourceHeight * 16) / 9)
  const planned = ladderFor(sourceHeight)

  const current = await readRenditions(folder)
  const finished = (f: RenditionsFile | undefined): boolean => Boolean(f) && f!.inputs === inputs && f!.renditions.length === planned.length
  if (current && finished(current) && !(await exists(path.join(folder, PROGRESS_FILE)))) return { ...current, skipped: true }

  const progress = await readFile(path.join(folder, PROGRESS_FILE), 'utf8').then((t) => ProgressSchema.safeParse(JSON.parse(t)), () => undefined)
  const resumable = progress?.success === true && progress.data.inputs === inputs
  const report = (p: Omit<RenditionProgress, 'planned'>): void => opts.onProgress?.({ ...p, planned })

  const plain = rec.tracks.length === 0
    && isOriginal(state.segments, rec.durationMs)
    && state.background.kind === 'none' && !state.music && state.noise === 'off' && state.tts.length === 0
    && !(await exists(path.join(folder, 'annotate.json')))
    && !(await exportVoiceover(svc.library, rec).catch(() => undefined))
  let master: string
  if (plain) master = picture.file
  else {
    master = path.join(folder, MASTER_FILE)
    if (!(resumable && (await exists(master)))) {
      await rm(master, { force: true })
      const height = masterHeight(sourceHeight)
      const width = Math.round((sourceWidth * height) / sourceHeight)
      report({ stage: 'master', percent: 0, done: [] })
      const { done } = await svc.startExport(id, { format: 'mp4', height, width, captions: false, avatar: false }, (job) => report({ stage: 'master', percent: job.percent, done: [] }), opts.signal, MASTER_FILE)
      const job = await done
      if (job.state !== 'done') throw new RenderError(job.error ?? 'the main export failed')
    }
  }
  const source = await sha256(master)
  // The same main export as before (an edit that changed nothing the picture shows): keep the files, note the inputs.
  if (current && current.source === source && current.renditions.length === planned.length) {
    const kept: RenditionsFile = { ...current, inputs }
    await writeJson(folder, RENDITIONS_FILE, kept)
    await rm(path.join(folder, PROGRESS_FILE), { force: true })
    if (!plain) await rm(master, { force: true })
    return { ...kept, skipped: true }
  }

  const earlier = resumable && progress?.success && progress.data.source === source ? progress.data.renditions : []
  let made = (await Promise.all(earlier.map(async (r) => ((await stat(path.join(folder, r.name)).catch(() => undefined))?.size === r.bytes ? r : undefined)))).filter((r): r is Rendition => Boolean(r))
  // Different pictures from the ones on disk: those renditions are stale and must not be served while this run works.
  if (made.length === 0) await dropRenditions(folder, false)
  const save = async (list: Rendition[]): Promise<void> => {
    await writeJson(folder, PROGRESS_FILE, { source, inputs, sourceHeight, renditions: list })
    if (list.length > 0) await writeJson(folder, RENDITIONS_FILE, { source, inputs, renditions: list })
  }
  await save(made)
  for (const rung of planned) {
    const name = rungFile(rung)
    if (made.some((r) => r.name === name)) continue
    report({ stage: 'rung', height: rung, percent: 0, done: made.map((r) => r.height) })
    const part = path.join(folder, `.${name}.${process.pid}.part`)
    try {
      const r = await runFfmpeg(rungArgs(master, part, rung, sourceHeight, { best }), {
        cwd: folder,
        signal: opts.signal,
        timeoutMs: Math.max(10 * 60_000, rec.durationMs * 30),
        onTime: (ms) => report({ stage: 'rung', height: rung, percent: Math.min(99, Math.round((ms / Math.max(1, rec.durationMs)) * 100)), done: made.map((m) => m.height) }),
      })
      if (r.code !== 0) throw new RenderError(`FFmpeg could not encode ${name}: ${r.stderr.split('\n').filter(Boolean).slice(-3).join(' ')}`)
      await chmod(part, 0o600)
      await rename(part, path.join(folder, name))
    } finally {
      await rm(part, { force: true })
    }
    const out = await probe(path.join(folder, name))
    const bytes = (await stat(path.join(folder, name))).size
    const seconds = Math.max(0.001, (out.durationMs ?? rec.durationMs) / 1000)
    made = [...made, { name, height: out.height ?? rung, width: out.width ?? Math.round((sourceWidth * rung) / sourceHeight), kbps: Math.round((bytes * 8) / seconds / 1000), bytes }]
    await save(made)
  }
  await rm(path.join(folder, PROGRESS_FILE), { force: true })
  if (!plain) await rm(master, { force: true })
  report({ stage: 'rung', percent: 100, done: made.map((r) => r.height) })
  return { source, inputs, renditions: made, skipped: false }
}

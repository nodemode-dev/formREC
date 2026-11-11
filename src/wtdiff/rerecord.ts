/**
 * Re-record (wtdiff): make a new version of an agent's recording, keeping the old one (versions.ts).
 * - The whole walkthrough: recorded again by the headless recorder as a new version of the same recording.
 * - Some steps (the ones the last check found changed or broken, or the ones asked for): the walkthrough is played
 *   fast, the chosen steps are recorded as short segments as the page reaches them, and the segments are spliced
 *   between ranges cut from the old video. Chapters are re-timed, and the code anchors of every step are resolved
 *   again against the codebase as it is now. The id, the share link and the library place stay.
 */
import { chmod, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Browser } from 'playwright'
import { parseWalkthrough, type Step, type Walkthrough } from '../model/walkthrough.js'
import type { Chapter, Recording } from '../model/recording.js'
import { allowedRoots, codebaseContext } from '../anchors/codebase.js'
import { resolveAnchors } from '../anchors/resolve.js'
import { ffmpegAvailable, Screencast } from '../runner/capture.js'
import { overlay, playStep, recordWalkthrough, RUN_DEADLINE_MS, withAbort, withDeadline } from '../runner/headless.js'
import type { Library } from '../store/library.js'
import { mergeSteps } from './baseline.js'
import { overall } from './compare.js'
import { fastStep, openRun } from './replay.js'
import { Snapshotter, type Snapshot } from './snapshot.js'
import { readWtdiff, storeSnapshot, walkKey, writeWtdiff, type Check } from './store.js'
import { splice, type Piece } from './splice.js'
import { prepareReuse } from './versions.js'

export class NothingToRerecord extends Error {}

export interface RerecordOptions {
  library: Library
  /** 'changed' (the default): the steps the last check found changed or broken. 'all': the whole walkthrough. Or step ids. */
  steps?: 'changed' | 'all' | string[]
  /** The walkthrough to record from; default: the walkthrough saved with the recording. */
  walkthrough?: Walkthrough
  allowedRoots?: readonly string[]
  browser?: Browser
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  deadlineMs?: number
  now?: () => Date
  onStep?: (index: number, total: number, step: Step) => void
}

export interface RerecordResult {
  recording: Recording
  version: number
  /** The steps recorded again, or 'all'. */
  steps: 'all' | string[]
  /** Where the version before this one was kept, inside the recording's folder. */
  kept: string
}

const busy = new Set<string>()

/** The walkthrough saved with a recording (secret names, never values). */
export async function savedWalkthrough(library: Library, id: string): Promise<Walkthrough> {
  const text = await readFile(library.file(id, 'walkthrough.json'), 'utf8').catch(() => {
    throw new Error(`recording ${id} has no saved walkthrough to record again`)
  })
  const parsed = parseWalkthrough(JSON.parse(text))
  if (!parsed.ok) throw new Error(`the walkthrough saved with ${id} is not valid:\n${parsed.errors.join('\n')}`)
  return parsed.walkthrough
}

export async function rerecord(id: string, opts: RerecordOptions): Promise<RerecordResult> {
  const { library } = opts
  const rec = await library.get(id)
  if (!rec) throw new Error(`no recording ${id}`)
  if (rec.source !== 'agent' || rec.video !== 'video.webm') throw new Error('only recordings an agent made from a walkthrough can be recorded again')
  if (busy.has(id)) throw new Error(`recording ${id} is already being recorded again`)
  busy.add(id)
  try {
    const wt = await readWtdiff(library, id)
    const walk = opts.walkthrough ?? (await savedWalkthrough(library, id))
    const every = walk.steps.map((s) => s.id)
    const wanted = await chosen(opts.steps ?? 'changed', wt?.check, every)
    const now = (opts.now ?? (() => new Date()))()
    const roots = opts.allowedRoots ?? allowedRoots([])
    const whole = wanted === 'all' || every.every((s) => wanted.includes(s)) || !wt || wt.walkKey !== walkKey(walk)
    const reuse = await prepareReuse(library, id, whole ? 'all' : wanted, now)
    if (whole) {
      const recording = await recordWalkthrough(walk, { library, reuse, allowedRoots: roots, browser: opts.browser, env: opts.env, signal: opts.signal, deadlineMs: opts.deadlineMs, now: () => now, onStep: opts.onStep })
      return { recording, version: recording.version ?? reuse.version, steps: 'all', kept: `versions/v${reuse.version - 1}` }
    }
    if (!ffmpegAvailable(opts.env)) throw new Error('recording single steps again needs FFmpeg with VP9 (set FORMREC_FFMPEG or put ffmpeg on the PATH); the whole walkthrough can be recorded again at standard quality')
    const recording = await splicedVersion(rec, walk, wanted, reuse, { ...opts, allowedRoots: roots })
    return { recording, version: reuse.version, steps: wanted, kept: `versions/v${reuse.version - 1}` }
  } finally {
    busy.delete(id)
  }
}

async function chosen(want: 'changed' | 'all' | string[], check: Check | undefined, every: readonly string[]): Promise<'all' | string[]> {
  if (want === 'all') return 'all'
  if (Array.isArray(want)) {
    const unknown = want.filter((s) => !every.includes(s))
    if (unknown.length > 0) throw new Error(`the walkthrough has no step ${unknown.join(', ')}`)
    if (want.length === 0) throw new NothingToRerecord('no steps were named')
    return every.filter((s) => want.includes(s))
  }
  const ids = (check?.steps ?? []).filter((s) => s.status !== 'same').map((s) => s.stepId).filter((s) => every.includes(s))
  if (ids.length === 0) {
    throw new NothingToRerecord(check ? 'the last check found every step the same, so there is nothing to record again' : 'there is no check to go by; check the walkthrough first, or name the steps')
  }
  return ids
}

async function splicedVersion(
  rec: Recording,
  walk: Walkthrough,
  wanted: string[],
  reuse: Awaited<ReturnType<typeof prepareReuse>>,
  opts: RerecordOptions & { allowedRoots: readonly string[] },
): Promise<Recording> {
  const { library } = opts
  const todo = new Set(wanted)
  const ctx = await codebaseContext(walk.codebase, opts.allowedRoots)
  const temp = await mkdtemp(path.join(os.tmpdir(), 'formrec-rerecord-'))
  const newVideo = path.join(library.folder(rec.id), 'video.new.webm')
  const open = await openRun(walk, { dataDir: library.dataDir, browser: opts.browser, env: opts.env, overlay: true })
  const snapper = new Snapshotter(open.browser)
  const snaps: Snapshot[] = []
  open.run.observe = async (page, step) => void snaps.push(await snapper.snap(page, step, { overlay: true }))
  const stub = open.run.cast
  const width = Math.round(open.viewport.width * open.deviceScaleFactor)
  const height = Math.round(open.viewport.height * open.deviceScaleFactor)
  try {
    await reuse.before()
    const segments = new Map<string, { file: string; chapter: Chapter; durationMs: number }>()
    const play = (async () => {
      for (const [index, step] of walk.steps.entries()) {
        opts.signal?.throwIfAborted()
        opts.onStep?.(index, walk.steps.length, step)
        if (!todo.has(step.id)) {
          await fastStep(open.run, step)
          continue
        }
        const file = path.join(temp, `${step.id}.webm`)
        const cast = new Screencast({ file, width, height, fps: walk.capture?.fps })
        open.run.cast = cast
        try {
          await cast.follow(open.run.page)
          const chapter = await playStep(open.run, step, cast.startedAt)
          await overlay(open.run.page, 'caption', '')
          await open.run.page.waitForTimeout(200)
          const durationMs = Date.now() - cast.startedAt
          await cast.stop()
          segments.set(step.id, { file, chapter: open.masker.json(chapter), durationMs })
        } catch (error) {
          await cast.abort().catch(() => undefined)
          throw error
        } finally {
          open.run.cast = stub
        }
      }
    })()
    await withDeadline(withAbort(play, opts.signal), opts.deadlineMs ?? RUN_DEADLINE_MS, 'recording the steps again ran past its deadline')

    // Plan the new timeline: kept steps are ranges of the old video, re-recorded steps are the new segments.
    const old = new Map(rec.chapters.map((c, i) => [c.stepId, { chapter: c, end: rec.chapters[i + 1]?.startMs ?? rec.durationMs }]))
    const pieces: Piece[] = []
    const chapters: Chapter[] = []
    let offset = 0
    for (const step of walk.steps) {
      const code = await resolveAnchors(step.code, ctx)
      const seg = segments.get(step.id)
      if (seg) {
        pieces.push({ kind: 'new', file: seg.file })
        chapters.push({ ...seg.chapter, code, startMs: offset, endMs: offset + seg.durationMs })
        offset += seg.durationMs
        continue
      }
      const was = old.get(step.id)
      if (!was) throw new Error(`the recording has no chapter for step ${step.id}; record the whole walkthrough again`)
      const from = Math.max(0, was.chapter.startMs)
      const length = Math.max(0, was.end - from)
      pieces.push({ kind: 'old', fromMs: from, toMs: from + length })
      chapters.push({ ...was.chapter, code, startMs: offset, endMs: offset + Math.min(length, Math.max(0, was.chapter.endMs - from)) })
      offset += length
    }
    await splice({ old: library.file(rec.id, 'video.webm'), pieces, out: newVideo, width: width + (width % 2), height: height + (height % 2), fps: walk.capture?.fps })
    await chmod(newVideo, 0o600)
    await rename(newVideo, library.file(rec.id, 'video.webm'))

    const stored = []
    for (const s of snaps) stored.push(await storeSnapshot(library, rec.id, s))
    const saved = await library.save({
      ...rec,
      updatedAt: reuse.updatedAt,
      version: reuse.version,
      durationMs: offset,
      codebase: walk.codebase ? { root: ctx.root, commit: ctx.commit, repoUrl: ctx.repoUrl } : rec.codebase,
      chapters,
    })
    const at = reuse.updatedAt
    const latest = await readWtdiff(library, rec.id)
    if (latest) {
      const steps = mergeSteps(latest.baseline.steps, stored, walk.steps.map((s) => s.id))
      const check = latest.check && {
        ...latest.check,
        steps: latest.check.steps.map((s) => (todo.has(s.stepId) ? { stepId: s.stepId, status: 'same' as const, reasons: [], details: [] } : s)),
      }
      await writeWtdiff(library, rec.id, { ...latest, baseline: { at, steps }, ...(check ? { check: { ...check, status: overall(check.steps) } } : {}) })
    }
    return saved
  } catch (error) {
    await reuse.fail().catch(() => undefined)
    await rm(newVideo, { force: true })
    throw new Error(`recording "${rec.title}" again failed: ${open.masker.text((error as Error).message)}`)
  } finally {
    await snapper.close()
    await open.close()
    await rm(temp, { recursive: true, force: true })
  }
}

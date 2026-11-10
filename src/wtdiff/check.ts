/**
 * The freshness check (wtdiff): replay a walkthrough headless, without video, take each step's fingerprint, picture
 * and hash, and compare with what the last recording of that walkthrough stored. Each step is same, changed (text,
 * layout, appearance, page) or broken (target missing, action failed). The verdict is kept in the recording's wtdiff
 * sidecar, with the step pictures that differ, so the library can badge the recording and the player can show them.
 */
import { atomicWrite, type Library } from '../store/library.js'
import path from 'node:path'
import type { Step, Walkthrough } from '../model/walkthrough.js'
import { allowedRoots, confineRoot } from '../anchors/codebase.js'
import { headCommit } from '../anchors/git.js'
import { compareStep, overall, type StepDiff } from './compare.js'
import { replayWalkthrough } from './replay.js'
import type { Snapshot } from './snapshot.js'
import { checkShot, findBaseline, readWtdiff, removeCheckShots, writeWtdiff, type Check, type CheckStep, type Wtdiff } from './store.js'
import type { Browser } from 'playwright'

export class NoBaseline extends Error {}

export interface CheckOptions {
  library: Library
  /** Check this recording's baseline; default: the newest recording made from this walkthrough. */
  recordingId?: string
  allowedRoots?: readonly string[]
  browser?: Browser
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  deadlineMs?: number
  now?: () => Date
  onStep?: (index: number, total: number, step: Step) => void
}

export interface CheckReport {
  recordingId: string
  status: Check['status']
  at: string
  head?: string
  counts: { same: number; changed: number; broken: number }
  steps: (CheckStep & { title: string })[]
}

export async function checkWalkthrough(walk: Walkthrough, opts: CheckOptions): Promise<CheckReport> {
  const found = opts.recordingId
    ? await readWtdiff(opts.library, opts.recordingId).then((wt) => (wt ? { id: opts.recordingId!, wt } : undefined))
    : await findBaseline(opts.library, walk)
  if (!found) {
    throw new NoBaseline(
      opts.recordingId
        ? `recording ${opts.recordingId} has no baseline to compare with; record the walkthrough again (formrec record)`
        : `no recording of "${walk.title}" has a baseline to compare with; record the walkthrough first (formrec record)`,
    )
  }
  const { id, wt } = found
  const baseline = new Map(wt.baseline.steps.map((s) => [s.stepId, s]))
  const snaps = await replayWalkthrough(walk, {
    dataDir: opts.library.dataDir,
    browser: opts.browser,
    env: opts.env,
    signal: opts.signal,
    deadlineMs: opts.deadlineMs,
    onStep: opts.onStep,
    ignoreFor: (stepId) => baseline.get(stepId)?.ignore ?? [],
  })
  const by = new Map(snaps.map((s) => [s.stepId, s]))
  const diffs = walk.steps.map((step) => compareStep(step.id, baseline.get(step.id), by.get(step.id) ?? { url: '', found: false, error: 'the step was not played' }))
  const at = (opts.now ?? (() => new Date()))().toISOString()
  const head = await currentHead(opts.library, id, opts.allowedRoots)
  return saveCheck(opts.library, id, wt, walk, diffs, by, at, head)
}

export async function saveCheck(
  library: Library,
  id: string,
  wt: Wtdiff,
  walk: Walkthrough,
  diffs: readonly StepDiff[],
  snaps: ReadonlyMap<string, Snapshot>,
  at: string,
  head: string | undefined,
): Promise<CheckReport> {
  await removeCheckShots(library, id, wt.check)
  const steps: CheckStep[] = []
  for (const d of diffs) {
    const snap = snaps.get(d.stepId)
    let shot: string | undefined
    if (d.status !== 'same' && snap?.png) {
      shot = checkShot(d.stepId)
      await atomicWrite(path.join(library.folder(id), shot), snap.png)
    }
    steps.push({ ...d, ...(shot ? { shot } : {}) })
  }
  const check: Check = { at, status: overall(diffs), ...(head ? { head } : {}), steps }
  // The sidecar may have changed while the check ran (a schedule set, a version kept): write onto what is there now.
  const latest = (await readWtdiff(library, id)) ?? wt
  await writeWtdiff(library, id, { ...latest, check, schedule: { ...latest.schedule, lastRunAt: at, ...(head ? { lastHead: head } : {}) } })
  const titles = new Map(walk.steps.map((s) => [s.id, s.title]))
  return {
    recordingId: id,
    status: check.status,
    at,
    ...(head ? { head } : {}),
    counts: {
      same: steps.filter((s) => s.status === 'same').length,
      changed: steps.filter((s) => s.status === 'changed').length,
      broken: steps.filter((s) => s.status === 'broken').length,
    },
    steps: steps.map((s) => ({ ...s, title: titles.get(s.stepId) ?? s.stepId })),
  }
}

/** The git HEAD of the recording's codebase, when it has one inside the codebases formrec may read. */
export async function currentHead(library: Library, id: string, roots: readonly string[] = allowedRoots([])): Promise<string | undefined> {
  const rec = await library.get(id).catch(() => undefined)
  const root = rec?.codebase?.root
  if (!root) return undefined
  try {
    return await headCommit(await confineRoot(root, roots))
  } catch {
    return undefined
  }
}

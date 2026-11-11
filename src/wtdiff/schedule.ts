/**
 * The scheduled check (wtdiff): the person chooses per recording to check on demand only (off), daily, or when the
 * git HEAD of the recording's codebase changes (for walkthroughs with code anchors). A timer looks every few minutes;
 * due checks run one at a time (the machine may have two cores), each as `formrec check` would, and mark the recording
 * in the library when it is out of date.
 */
import { allowedRoots } from '../anchors/codebase.js'
import type { Library } from '../store/library.js'
import { checkWalkthrough, currentHead } from './check.js'
import { savedWalkthrough } from './rerecord.js'
import { readWtdiff, writeWtdiff, type Schedule } from './store.js'

export const DAY_MS = 24 * 60 * 60 * 1000
export const LOOK_EVERY_MS = 5 * 60 * 1000

export interface Due {
  id: string
  why: 'daily' | 'head'
}

/** The recordings whose schedule says a check is due now. */
export async function dueChecks(library: Library, now: Date, roots: readonly string[] = allowedRoots([])): Promise<Due[]> {
  const due: Due[] = []
  for (const rec of await library.list()) {
    if (rec.source !== 'agent') continue
    const wt = await readWtdiff(library, rec.id).catch(() => undefined)
    if (!wt || wt.schedule.mode === 'off') continue
    if (wt.schedule.mode === 'daily') {
      if (!wt.schedule.lastRunAt || now.getTime() - Date.parse(wt.schedule.lastRunAt) >= DAY_MS) due.push({ id: rec.id, why: 'daily' })
      continue
    }
    const head = await currentHead(library, rec.id, roots)
    if (head && head !== (wt.schedule.lastHead ?? rec.codebase?.commit)) due.push({ id: rec.id, why: 'head' })
  }
  return due
}

let running = false

/** Run what is due, one at a time. Returns the ids checked. A check that cannot run is noted in the schedule. */
export async function runDue(library: Library, opts: { now?: () => Date; roots?: readonly string[]; env?: NodeJS.ProcessEnv } = {}): Promise<string[]> {
  if (running) return []
  running = true
  const done: string[] = []
  try {
    const now = (opts.now ?? (() => new Date()))()
    for (const { id } of await dueChecks(library, now, opts.roots)) {
      try {
        await checkWalkthrough(await savedWalkthrough(library, id), { library, recordingId: id, allowedRoots: opts.roots, env: opts.env, now: () => now })
        done.push(id)
      } catch (error) {
        await note(library, id, { lastRunAt: now.toISOString(), lastError: (error as Error).message.slice(0, 400) })
      }
    }
  } finally {
    running = false
  }
  return done
}

async function note(library: Library, id: string, change: Partial<Schedule>): Promise<void> {
  const wt = await readWtdiff(library, id).catch(() => undefined)
  if (wt) await writeWtdiff(library, id, { ...wt, schedule: { ...wt.schedule, ...change } })
}

/**
 * Set a recording's schedule. The error of an earlier scheduled check is forgotten. The HEAD of the last check is
 * kept, so a recording whose code moved on since is checked at the next look (otherwise HEAD is compared with the
 * commit the recording was made at).
 */
export async function setSchedule(library: Library, id: string, mode: Schedule['mode']): Promise<Schedule> {
  const wt = await readWtdiff(library, id)
  if (!wt) throw new Error('this recording has no baseline to check against; record the walkthrough again')
  const schedule: Schedule = { mode, ...(wt.schedule.lastRunAt ? { lastRunAt: wt.schedule.lastRunAt } : {}), ...(wt.schedule.lastHead ? { lastHead: wt.schedule.lastHead } : {}) }
  await writeWtdiff(library, id, { ...wt, schedule })
  return schedule
}

/** Look now and then. Returns what stops it. */
export function startSchedule(library: Library, opts: { roots?: readonly string[]; every?: number } = {}): () => void {
  const timer = setInterval(() => void runDue(library, { roots: opts.roots }).catch(() => undefined), opts.every ?? LOOK_EVERY_MS)
  timer.unref()
  return () => clearInterval(timer)
}

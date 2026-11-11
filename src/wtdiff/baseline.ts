/**
 * Save what a recording run saw of each step as the recording's baseline (wtdiff), so a later check can compare with
 * it. A recording made without this (before 0.5.0, or with baseline off) simply has no baseline: it is never marked
 * out of date, and `formrec check` says to record it again.
 */
import type { Library } from '../store/library.js'
import type { Walkthrough } from '../model/walkthrough.js'
import type { Snapshot } from './snapshot.js'
import { readWtdiff, storeSnapshot, walkKey, writeWtdiff, type StoredStep } from './store.js'

/**
 * Write the sidecar for a recording just made. Earlier versions and the schedule an existing sidecar holds are kept
 * (a re-record of the whole walkthrough); the last check is dropped, because the baseline is new. Never throws: the
 * freshness check is an extra, and a recording must not fail for it.
 */
export async function writeBaseline(library: Library, id: string, walk: Walkthrough, snaps: readonly Snapshot[], at: string): Promise<void> {
  try {
    const steps: StoredStep[] = []
    for (const snap of snaps) steps.push(await storeSnapshot(library, id, snap))
    const before = await readWtdiff(library, id).catch(() => undefined)
    await writeWtdiff(library, id, {
      v: 1,
      walkKey: walkKey(walk),
      baseline: { at, steps },
      versions: before?.versions ?? [],
      schedule: before?.schedule ?? { mode: 'off' },
    })
  } catch {
    // no baseline; the recording itself is fine
  }
}

/** The stored steps of an earlier baseline with these replaced by newer ones (a re-record of some steps). */
export function mergeSteps(old: readonly StoredStep[], fresh: readonly StoredStep[], order: readonly string[]): StoredStep[] {
  const byId = new Map(old.map((s) => [s.stepId, s]))
  for (const s of fresh) byId.set(s.stepId, s)
  return order.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
}

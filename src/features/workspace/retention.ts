/**
 * Retention rules (Loom's data retention, made local): after N days from a recording's creation, archive it (into the
 * library's Archive tab) or move it to the library's one Trash (<data>/trash/<id>/, restorable from the library's
 * Trash tab, never deleted by FormRec). A rule on the recording's library folder overrides the library-wide rule. The
 * folders, archive marks and Trash are the library's (<data>/library/organisation.json), read and changed through the
 * small API at the end of src/features/library/store.ts; retention keeps no sidecar or index of its own. The sweep
 * runs when the app starts and then daily, and on demand; at most MAX_PER_SWEEP recordings change per sweep, as Loom
 * caps deletions per day.
 */
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { archive, archivedAt, folderOf, restore, trash, trashList } from '../library/store.js'
import { policy, type Policy, type RetentionRule } from './policy.js'

export const MAX_PER_SWEEP = 2000
export const DAY_MS = 86_400_000

export interface RecordingState { archivedAt: string | null }

/** Whether the library has the recording archived. */
export async function recordingState(library: Library, id: string): Promise<RecordingState> {
  return { archivedAt: (await archivedAt(library, library.dataDir, id)) ?? null }
}

/** Archive or unarchive in the library (its Archive tab); logged there, as `by` says. */
export async function setArchived(library: Library, id: string, archived: boolean, now = new Date(), by?: { actor: string; action?: string; detail?: string }): Promise<RecordingState> {
  if (!(await library.exists(id))) throw new Error(`no recording ${id}`)
  await archive(library, library.dataDir, [id], archived, () => now, by)
  return recordingState(library, id)
}

/** The rule for one recording: its folder's, else the library's (null: keep). */
export function ruleFor(p: Policy, folder: string | undefined): RetentionRule | null {
  if (folder && p.retention.folders[folder]) return p.retention.folders[folder]!
  return p.retention.library
}

export interface SweepPlan { id: string; title: string; action: 'archive' | 'trash'; ageDays: number; rule: 'library' | 'folder' }

/** What a sweep would do now, without doing it. */
export async function planSweep(library: Library, dataDir: string, now: Date): Promise<SweepPlan[]> {
  const p = await policy(dataDir)
  if (!p.retention.library && Object.keys(p.retention.folders).length === 0) return []
  const plan: SweepPlan[] = []
  for (const rec of await library.list()) {
    const folder = await folderOf(library, dataDir, rec.id)
    const rule = ruleFor(p, folder)
    if (!rule || rule.action === 'keep') continue
    const created = Date.parse(rec.createdAt)
    if (Number.isNaN(created)) continue
    const ageDays = Math.floor((now.getTime() - created) / DAY_MS)
    if (ageDays < rule.days) continue
    if (rule.action === 'archive' && (await recordingState(library, rec.id)).archivedAt) continue
    plan.push({ id: rec.id, title: rec.title, action: rule.action, ageDays, rule: folder && p.retention.folders[folder] ? 'folder' : 'library' })
    if (plan.length >= MAX_PER_SWEEP) break
  }
  return plan
}

/** Move a recording to the library's one Trash, logged once (as the system's, with the reason). */
export async function trashRecording(library: Library, dataDir: string, rec: Pick<Recording, 'id' | 'title'>, reason: string, now = new Date()): Promise<void> {
  await trash(library, dataDir, [rec.id], () => now, { actor: 'system', action: 'retention-trashed', detail: reason })
}

/** The library's Trash (one index: the library's organisation.json), newest first. */
export async function listTrash(library: Library, dataDir: string): Promise<{ id: string; title: string; trashedAt: string }[]> {
  return (await trashList(library, dataDir)).map((t) => ({ id: t.recording.id, title: t.recording.title, trashedAt: t.trashedAt }))
}

/** Put a trashed recording back through the library, to where it was, unless the library has one with that id again. */
export async function restoreRecording(library: Library, dataDir: string, id: string): Promise<Recording> {
  if (!(await listTrash(library, dataDir)).some((i) => i.id === id)) throw new Error(`no trashed recording ${id}`)
  if (await library.exists(id)) throw new Error(`the library already has ${id}`)
  await restore(library, dataDir, [id])
  const rec = await library.get(id)
  if (!rec) throw new Error(`${id} came back unreadable`)
  return rec
}

/** Apply the rules now. Each change is logged once, as the system's, by the library store. */
export async function sweep(library: Library, dataDir: string, now: Date): Promise<SweepPlan[]> {
  const plan = await planSweep(library, dataDir, now)
  const done: SweepPlan[] = []
  for (const item of plan) {
    try {
      const why = `${item.rule} rule: ${item.action} after ${item.ageDays} days`
      if (item.action === 'archive') await setArchived(library, item.id, true, now, { actor: 'system', action: 'retention-archived', detail: why })
      else await trashRecording(library, dataDir, item, why, now)
      done.push(item)
    } catch {
      // one recording that cannot move does not stop the sweep
    }
  }
  return done
}

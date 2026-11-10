/**
 * Retention rules (Loom's data retention, made local): after N days from a recording's creation, archive it (it stays,
 * marked archived in its workspace.json sidecar) or move it to the library's Trash (<data>/trash/<id>/, restorable,
 * never deleted by FormRec). A rule on the recording's folder (the library feature's folder, read from its
 * library.json sidecar when there is one) overrides the library-wide rule. The sweep runs when the app starts and then
 * daily, and on demand; at most MAX_PER_SWEEP recordings change per sweep, as Loom caps deletions per day.
 */
import { mkdir, readdir, rename, stat, cp, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { featureDir, readSidecar, writeSidecar, readFeatureJson, writeFeatureJson } from '../store.js'
import { FEATURE_ID, policy, type Policy, type RetentionRule } from './policy.js'
import { logActivity } from './activity.js'

export const MAX_PER_SWEEP = 2000
export const DAY_MS = 86_400_000

/** The per-recording sidecar this feature writes: <rec>/workspace.json. */
export const RecordingStateSchema = z.object({ archivedAt: z.string().nullable().default(null) })
export type RecordingState = z.infer<typeof RecordingStateSchema>

/** The library feature's sidecar, read loosely: only the folder id matters here. */
const LibrarySidecar = z.object({ folder: z.string().optional(), folderId: z.string().optional() }).loose()

const TrashSchema = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string(), trashedAt: z.string(), reason: z.string() })).default([]),
})

export async function recordingState(library: Library, id: string): Promise<RecordingState> {
  return (await readSidecar(library, id, FEATURE_ID, RecordingStateSchema).catch(() => undefined)) ?? { archivedAt: null }
}

export async function setArchived(library: Library, id: string, archived: boolean, now = new Date()): Promise<RecordingState> {
  if (!(await library.exists(id))) throw new Error(`no recording ${id}`)
  return writeSidecar(library, id, FEATURE_ID, RecordingStateSchema, { archivedAt: archived ? now.toISOString() : null })
}

async function folderOf(library: Library, id: string): Promise<string | undefined> {
  const side = await readSidecar(library, id, 'library', LibrarySidecar).catch(() => undefined)
  return side?.folderId ?? side?.folder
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
    const folder = await folderOf(library, rec.id)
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

/** The library's Trash (<data>/trash, src/features/library/store.ts), so retention's moves show in the one Trash. */
async function trashDir(dataDir: string): Promise<string> {
  const dir = path.join(dataDir, 'trash')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

async function moveDir(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await cp(from, to, { recursive: true, errorOnExist: true, force: false })
    await rm(from, { recursive: true, force: true })
  }
}

/** Move a recording to the trash. The library announces it as removed, so other features let go of it. */
export async function trashRecording(library: Library, dataDir: string, rec: Pick<Recording, 'id' | 'title'>, reason: string, now = new Date()): Promise<void> {
  const dest = path.join(await trashDir(dataDir), rec.id)
  if (await stat(dest).catch(() => undefined)) await rm(dest, { recursive: true, force: true })
  await moveDir(library.folder(rec.id), dest)
  const index = (await readFeatureJson(dataDir, FEATURE_ID, 'trash', TrashSchema).catch(() => undefined)) ?? { items: [] }
  await writeFeatureJson(dataDir, FEATURE_ID, 'trash', TrashSchema, {
    items: [...index.items.filter((i) => i.id !== rec.id), { id: rec.id, title: rec.title, trashedAt: now.toISOString(), reason }],
  })
  try { library.events.emit('removed', rec.id) } catch { /* listeners must not fail a move */ }
}

export async function listTrash(dataDir: string): Promise<z.infer<typeof TrashSchema>['items']> {
  const index = (await readFeatureJson(dataDir, FEATURE_ID, 'trash', TrashSchema).catch(() => undefined)) ?? { items: [] }
  const present = new Set(await readdir(await trashDir(dataDir)).catch(() => [] as string[]))
  return index.items.filter((i) => present.has(i.id))
}

/** Put a trashed recording back, unless the library has one with that id again. */
export async function restoreRecording(library: Library, dataDir: string, id: string): Promise<Recording> {
  const items = await listTrash(dataDir)
  if (!items.some((i) => i.id === id)) throw new Error(`no trashed recording ${id}`)
  const target = library.folder(id)
  if (await stat(target).catch(() => undefined)) throw new Error(`the library already has ${id}`)
  await mkdir(library.root, { recursive: true, mode: 0o700 })
  await moveDir(path.join(await trashDir(dataDir), id), target)
  // Restored recordings start a fresh retention clock only if archived; the archive mark is cleared.
  await writeSidecar(library, id, FEATURE_ID, RecordingStateSchema, { archivedAt: null })
  const index = (await readFeatureJson(dataDir, FEATURE_ID, 'trash', TrashSchema).catch(() => undefined)) ?? { items: [] }
  await writeFeatureJson(dataDir, FEATURE_ID, 'trash', TrashSchema, { items: index.items.filter((i) => i.id !== id) })
  const rec = await library.get(id)
  if (!rec) throw new Error(`${id} came back unreadable`)
  try { library.events.emit('saved', rec) } catch { /* ignored */ }
  return rec
}

/** Apply the rules now. Each change is logged as the system's. */
export async function sweep(library: Library, dataDir: string, now: Date): Promise<SweepPlan[]> {
  const plan = await planSweep(library, dataDir, now)
  const done: SweepPlan[] = []
  for (const item of plan) {
    try {
      const why = `${item.rule} rule: ${item.action} after ${item.ageDays} days`
      if (item.action === 'archive') await setArchived(library, item.id, true, now)
      else await trashRecording(library, dataDir, item, why, now)
      await logActivity(dataDir, { actor: 'system', action: item.action === 'archive' ? 'retention-archived' : 'retention-trashed', target: item.id, detail: why }, now)
      done.push(item)
    } catch {
      // one recording that cannot move does not stop the sweep
    }
  }
  return done
}

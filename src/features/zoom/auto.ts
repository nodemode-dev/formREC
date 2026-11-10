/**
 * Auto-import: on a timer while the app runs, list the cloud recordings made since the last check and import the ones
 * not imported before. "Since the last check" is the last successful check minus a grace of half an hour (Zoom lists a
 * recording only once it is processed, which can be after the meeting ended); the imported list (imported.json) is what
 * keeps a recording from coming in twice. Turning auto-import on sets the last check to now, so only recordings made
 * after that come in. A check that cannot list, or cannot import a meeting, leaves the last check where it was (the
 * next one tries again) and puts the reason in Settings, Zoom as the last error.
 */
import { listRecordings, type ZoomMeeting } from './client.js'
import { importMeeting, type ImportOutcome } from './import.js'
import { noteCheck, readImported, readSettings } from './settings.js'
import type { ImportHost } from '../library/index.js'

export const GRACE_MS = 30 * 60 * 1000
const MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const MAX_PAGES = 20

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** When a meeting's last recording file ended (or the meeting did, when the files do not say). */
export function endedAt(m: ZoomMeeting): number {
  const ends = m.recording_files.map((f) => Date.parse(f.recording_end ?? '')).filter((n) => !Number.isNaN(n))
  if (ends.length) return Math.max(...ends)
  const start = Date.parse(m.start_time)
  return Number.isNaN(start) ? 0 : start + m.duration * 60_000
}

export interface CheckResult { checked: string; found: number; imported: ImportOutcome[]; errors: string[] }

/** One check. Exported for the timer, the Check now button and tests. */
export async function checkNow(host: ImportHost & { dataDir: string }, now = host.now?.() ?? new Date()): Promise<CheckResult> {
  const settings = await readSettings(host.dataDir)
  const t = now.getTime()
  const since = settings.lastCheck ? Math.max(Date.parse(settings.lastCheck) - GRACE_MS, t - MAX_WINDOW_MS) : t - GRACE_MS
  const result: CheckResult = { checked: now.toISOString(), found: 0, imported: [], errors: [] }
  const have = (await readImported(host.dataDir)).items
  const fresh: ZoomMeeting[] = []
  try {
    let next: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = await listRecordings(host.dataDir, { from: day(since), to: day(t), next })
      for (const m of list.meetings) {
        result.found += 1
        if (!have[m.uuid] && endedAt(m) >= since) fresh.push(m)
      }
      next = list.next_page_token || undefined
      if (!next) break
    }
  } catch (error) {
    await noteCheck(host.dataDir, now.toISOString(), (error as Error).message)
    result.errors.push((error as Error).message)
    return result
  }
  for (const m of fresh.sort((a, b) => endedAt(a) - endedAt(b))) {
    try {
      result.imported.push(await importMeeting(host, m))
    } catch (error) {
      result.errors.push((error as Error).message)
    }
  }
  await noteCheck(host.dataDir, now.toISOString(), result.errors[0])
  return result
}

const running = new Set<string>()

/** The timer's tick: check when auto-import is on and the poll interval has passed. */
export async function tick(host: ImportHost & { dataDir: string }, now = host.now?.() ?? new Date()): Promise<CheckResult | undefined> {
  const settings = await readSettings(host.dataDir)
  if (!settings.autoImport || running.has(host.dataDir)) return undefined
  if (settings.lastCheck && now.getTime() - Date.parse(settings.lastCheck) < settings.pollMinutes * 60_000) return undefined
  running.add(host.dataDir)
  try {
    return await checkNow(host, now)
  } finally {
    running.delete(host.dataDir)
  }
}

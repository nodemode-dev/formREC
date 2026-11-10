/**
 * The activity log: an append-only JSONL file, <data>/workspace/activity.jsonl (0600), one line per thing done in this
 * library: saved, removed, shared, exported, policy changed, profile switched, retention moves. Lines are never
 * rewritten. Other features add their own actions with `logActivity` (the share feature logs "shared", the documents
 * feature "exported").
 */
import { appendFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { featureDir } from '../store.js'
import { FEATURE_ID } from './policy.js'

export const ActivitySchema = z.object({
  at: z.string(),
  /**
   * Who: 'owner' (the person at this computer), 'agent' (over MCP), 'system' (the retention sweep), a signed-in
   * person's email (on a share server), or 'relay:<key name>' for an enrolled relay key.
   */
  actor: z.string().min(1).max(254),
  /** What, as a short kebab-case verb: saved, removed, shared, exported, policy-changed, ... */
  action: z.string().regex(/^[a-z][a-z-]{1,40}$/),
  /** The recording, profile, person or setting it was done to. */
  target: z.string().max(200).optional(),
  detail: z.string().max(500).optional(),
})
export type Activity = z.infer<typeof ActivitySchema>

const FILE = 'activity.jsonl'

export async function activityFile(dataDir: string): Promise<string> {
  return path.join(await featureDir(dataDir, FEATURE_ID), FILE)
}

/** Append one entry. Never throws: a log that cannot be written must not fail what was done. Returns the entry or undefined. */
export async function logActivity(dataDir: string, entry: Omit<Activity, 'at'> & { at?: string }, now = new Date()): Promise<Activity | undefined> {
  try {
    const valid = ActivitySchema.parse({ at: now.toISOString(), ...entry })
    // One write per line, with O_APPEND: lines from two processes (the app and an MCP server) never interleave.
    await appendFile(await activityFile(dataDir), `${JSON.stringify(valid)}\n`, { mode: 0o600, flag: 'a' })
    return valid
  } catch {
    return undefined
  }
}

export interface ActivityQuery {
  action?: string
  actor?: string
  since?: string
  until?: string
  limit?: number
}

/** Entries matching q, newest first. Unreadable lines are skipped. */
export async function readActivity(dataDir: string, q: ActivityQuery = {}): Promise<{ entries: Activity[]; total: number }> {
  const text = await readFile(await activityFile(dataDir), 'utf8').catch(() => '')
  const all: Activity[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const parsed = ActivitySchema.safeParse(JSON.parse(line))
      if (parsed.success) all.push(parsed.data)
    } catch {
      // a torn or foreign line is skipped
    }
  }
  // A date without a time is the whole day: since 2026-11-01 starts at its midnight, until 2026-11-05 ends with that day.
  const until = q.until && /^\d{4}-\d\d-\d\d$/.test(q.until) ? `${q.until}T23:59:59.999Z` : q.until
  const actor = q.actor?.trim().toLowerCase()
  const matched = all.filter((e) =>
    (!q.action || e.action === q.action) &&
    (!actor || e.actor.toLowerCase() === actor) &&
    (!q.since || e.at >= q.since) &&
    (!until || e.at <= until)).reverse()
  return { entries: matched.slice(0, Math.max(1, Math.min(q.limit ?? 500, 10_000))), total: matched.length }
}

/** One CSV field: quoted, with formula-looking text defused so a spreadsheet never runs it. */
export function csvField(value: string | undefined): string {
  let v = value ?? ''
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`
  return `"${v.replace(/"/g, '""')}"`
}

export function activityCsv(entries: readonly Activity[]): string {
  const rows = entries.map((e) => [e.at, e.actor, e.action, e.target, e.detail].map(csvField).join(','))
  return `${['at', 'actor', 'action', 'target', 'detail'].join(',')}\r\n${rows.map((r) => `${r}\r\n`).join('')}`
}

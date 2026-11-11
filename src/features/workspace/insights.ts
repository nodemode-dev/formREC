/**
 * Admin insights and the usage meter, computed from the folders on disk: recordings, length, storage per profile,
 * the largest recordings, recordings per month and by who made them, and the policy's limits against usage. Also the
 * privacy check behind Settings, Privacy and security: the data folder's and files' modes.
 */
import { lstat, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import { policy } from './policy.js'
import { readProfiles } from './profiles.js'
import { readActivity } from './activity.js'

/** Bytes under dir (files only, symlinks not followed), capped at maxEntries entries walked. */
export async function folderBytes(dir: string, maxEntries = 200_000): Promise<number> {
  let total = 0
  let seen = 0
  const walk = async (d: string): Promise<void> => {
    const names = await readdir(d, { withFileTypes: true }).catch(() => [])
    for (const n of names) {
      if (++seen > maxEntries) return
      const p = path.join(d, n.name)
      if (n.isDirectory()) await walk(p)
      else if (n.isFile()) total += (await lstat(p).catch(() => undefined))?.size ?? 0
    }
  }
  await walk(dir)
  return total
}

export interface Usage {
  bytes: number
  recordings: number
  limits: { maxBytes: number | null; maxRecordings: number | null; maxDurationMinutes: number | null }
  /** 'ok', 'near' (90 percent or more of a limit), 'over'. */
  state: 'ok' | 'near' | 'over'
  overLength: string[]
}

export async function usage(library: Library, dataDir: string): Promise<Usage> {
  const [p, list, bytes] = await Promise.all([policy(dataDir), library.list(), folderBytes(library.root)])
  const ratios = [p.limits.maxBytes ? bytes / p.limits.maxBytes : 0, p.limits.maxRecordings ? list.length / p.limits.maxRecordings : 0]
  const top = Math.max(...ratios)
  const maxMs = p.limits.maxDurationMinutes ? p.limits.maxDurationMinutes * 60_000 : Infinity
  return {
    bytes,
    recordings: list.length,
    limits: p.limits,
    state: top > 1 ? 'over' : top >= 0.9 ? 'near' : 'ok',
    overLength: list.filter((r) => r.durationMs > maxMs).map((r) => r.id),
  }
}

export interface Insights {
  recordings: number
  totalMs: number
  bySource: { person: number; agent: number }
  perMonth: { month: string; count: number }[]
  largest: { id: string; title: string; bytes: number }[]
  profiles: { id: string; name: string; dir: string; bytes: number; recordings: number }[]
  activity90d: Record<string, number>
}

export async function insights(library: Library, dataDir: string, now = new Date()): Promise<Insights> {
  const list = await library.list()
  const months = new Map<string, number>()
  for (const r of list) months.set(r.createdAt.slice(0, 7), (months.get(r.createdAt.slice(0, 7)) ?? 0) + 1)
  const sized = await Promise.all(list.map(async (r) => ({ id: r.id, title: r.title, bytes: await folderBytes(library.folder(r.id)) })))
  const { list: profiles } = await readProfiles(dataDir)
  const perProfile = await Promise.all(profiles.profiles.map(async (pr) => {
    const root = path.join(pr.dir, 'recordings')
    const names = await readdir(root).catch(() => [] as string[])
    let count = 0
    for (const n of names) if (await stat(path.join(root, n, 'recording.json')).catch(() => undefined)) count++
    return { id: pr.id, name: pr.name, dir: pr.dir, bytes: await folderBytes(pr.dir), recordings: count }
  }))
  const since = new Date(now.getTime() - 90 * 86_400_000).toISOString()
  const recent: Record<string, number> = {}
  for (const e of (await readActivity(dataDir, { since, limit: 10_000 })).entries) recent[e.action] = (recent[e.action] ?? 0) + 1
  return {
    recordings: list.length,
    totalMs: list.reduce((a, r) => a + r.durationMs, 0),
    bySource: { person: list.filter((r) => r.source === 'person').length, agent: list.filter((r) => r.source === 'agent').length },
    perMonth: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, count]) => ({ month, count })),
    largest: sized.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    profiles: perProfile,
    activity90d: recent,
  }
}

/** The data folder's mode and any file or folder in it that others can read (should be none). */
export async function privacyCheck(dataDir: string): Promise<{ dataDir: string; folderMode: string; loose: string[]; checked: number }> {
  const info = await stat(dataDir).catch(() => undefined)
  const loose: string[] = []
  let checked = 0
  const walk = async (d: string, depth: number): Promise<void> => {
    if (depth > 4 || checked > 20_000) return
    for (const n of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, n.name)
      const s = await lstat(p).catch(() => undefined)
      if (!s || s.isSymbolicLink()) continue
      checked++
      if ((s.mode & 0o077) !== 0 && loose.length < 20) loose.push(path.relative(dataDir, p))
      if (s.isDirectory()) await walk(p, depth + 1)
    }
  }
  await walk(dataDir, 0)
  return { dataDir, folderMode: info ? (info.mode & 0o777).toString(8).padStart(4, '0') : 'missing', loose, checked }
}

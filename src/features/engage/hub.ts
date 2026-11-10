/**
 * Library-wide engagement: the insights hub (R3-56, R4-44), the first-view scan of the share events (R3-57), the daily
 * digest (R3-59) and the video history (R4-20). Pure enough to test: everything comes from the store.
 */
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { Recording } from '../../model/recording.js'
import { hubInsights, computeInsights, type HubInsights } from './insights.js'
import { EngageStore, OWNER_ID, type DigestValue } from './store.js'

export async function hub(store: EngageStore, days = 90, includeOwn = false): Promise<HubInsights> {
  const recordings = await store.library.list()
  const plays = await store.plays()
  const items = []
  for (const rec of recordings) {
    const all = await store.shareEvents(rec.id)
    items.push({ id: rec.id, title: rec.title, createdAt: rec.createdAt, insights: computeInsights({ recordingId: rec.id, durationMs: rec.durationMs, share: all, plays, engage: await store.read(rec.id), includeOwn }) })
  }
  return hubInsights(items, store.now(), days)
}

/** Every share-events file there is: the share agent's library file and each recording's own. */
async function shareFiles(store: EngageStore): Promise<string[]> {
  const files = [path.join(store.dataDir, 'share', 'share-events.jsonl')]
  const ids = await readdir(store.library.root).catch(() => [] as string[])
  for (const id of ids) {
    try { files.push(path.join(store.library.folder(id), 'share-events.jsonl')) } catch { /* not a recording folder */ }
  }
  return files
}

/** Read what the share listener appended since the last scan; the first view of a recording notifies its owner. */
export async function scanShareEvents(store: EngageStore): Promise<number> {
  const state = await store.notifications()
  const notified = new Set(state.items.filter((n) => n.kind === 'first-view').map((n) => n.recordingId))
  let made = 0
  for (const file of await shareFiles(store)) {
    const key = path.relative(store.dataDir, file)
    const { events, size } = await store.shareTail(file, state.scannedBytes[key] ?? 0)
    if (size !== (state.scannedBytes[key] ?? 0)) await store.setScanned(key, size)
    for (const e of events) {
      if (e.type !== 'start' && e.type !== 'progress' && e.type !== 'complete') continue
      if (notified.has(e.recordingId)) continue
      const rec = await store.recording(e.recordingId)
      if (!rec) continue
      notified.add(e.recordingId)
      const who = e.name ?? e.email ?? 'Someone'
      if (await store.notify({ kind: 'first-view', to: OWNER_ID, recordingId: rec.id, title: `"${rec.title}" was viewed for the first time`, body: `${who} opened it.` })) made += 1
    }
  }
  return made
}

/** The digest of a period: views, comments, reactions and CTA clicks per recording. */
export async function digest(store: EngageStore, since: Date, until: Date = store.now()): Promise<DigestValue> {
  const s = since.toISOString()
  const u = until.toISOString()
  const inRange = (at: string) => at >= s && at <= u
  const recordings = await store.library.list()
  const byId = new Map<string, { id: string; title: string; views: number; comments: number }>()
  const row = (rec: Recording) => byId.get(rec.id) ?? (byId.set(rec.id, { id: rec.id, title: rec.title, views: 0, comments: 0 }), byId.get(rec.id)!)
  let views = 0
  let comments = 0
  let reactions = 0
  let ctaClicks = 0
  let replies = 0
  for (const rec of recordings) {
    const events = await store.shareEvents(rec.id)
    const startedViews = new Set(events.filter((e) => e.type === 'start' && inRange(e.at)).map((e) => e.viewId))
    const clicks = events.filter((e) => e.type === 'cta-click' && inRange(e.at)).length
    const value = await store.read(rec.id)
    const c = value.comments.filter((x) => inRange(x.createdAt))
    const r = value.reactions.filter((x) => inRange(x.createdAt)).length
    views += startedViews.size
    comments += c.filter((x) => !x.reply).length
    replies += c.filter((x) => x.reply).length
    reactions += r
    ctaClicks += clicks
    if (startedViews.size || c.length || r || clicks) {
      const line = row(rec)
      line.views += startedViews.size
      line.comments += c.length
    }
  }
  return { since: s, until: u, views, comments, reactions, ctaClicks, replies, recordings: [...byId.values()].sort((a, b) => b.views + b.comments - (a.views + a.comments)).slice(0, 20) }
}

/** Once a day, at the hour set in the notification settings: the digest becomes a notification and an event. */
export async function maybeDigest(store: EngageStore): Promise<DigestValue | undefined> {
  const settings = await store.settings()
  if (!settings.digest.enabled) return undefined
  const now = store.now()
  if (now.getHours() < settings.digest.hour) return undefined
  const today = now.toISOString().slice(0, 10)
  const { items } = await store.notifications()
  if (items.some((n) => n.kind === 'digest' && n.at.slice(0, 10) === today)) return undefined
  const value = await digest(store, new Date(now.getTime() - 24 * 3600_000), now)
  await store.notify({ kind: 'digest', to: OWNER_ID, title: 'Your daily digest', body: digestText(value) })
  if (settings.digest.send) store.events.emit('digest', value)
  return value
}

export function digestText(d: DigestValue): string {
  const parts = [`${d.views} ${d.views === 1 ? 'view' : 'views'}`, `${d.comments} ${d.comments === 1 ? 'comment' : 'comments'}`, `${d.reactions} ${d.reactions === 1 ? 'reaction' : 'reactions'}`, `${d.ctaClicks} CTA ${d.ctaClicks === 1 ? 'click' : 'clicks'}`]
  if (d.replies) parts.push(`${d.replies} recorded ${d.replies === 1 ? 'reply' : 'replies'}`)
  const top = d.recordings[0]
  return `In the last day: ${parts.join(', ')}.${top ? ` Most active: "${top.title}".` : ''}`.slice(0, 600)
}

/** Recently watched, newest first, with titles; recordings since removed are left out. */
export async function recentlyWatched(store: EngageStore) {
  const { items } = await store.history()
  const out = []
  for (const item of items) {
    const rec = await store.recording(item.recordingId)
    if (rec) out.push({ ...item, title: rec.title, durationMs: rec.durationMs })
  }
  return out
}

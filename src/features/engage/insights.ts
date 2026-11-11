/**
 * Insights, computed (never stored) from the share agent's share-events.jsonl and the plays in the owner's app.
 * Pure functions: the routes, the MCP tools and the tests call them with values.
 *
 * Definitions (after Loom's, docs/parity/engage.md): a view is one viewing session (viewId) that watched at least 5 s,
 * or 75%, or reached the end. Completion rate: the share of views that reached 95% or a 'complete' event. Average watch:
 * the mean furthest point of a view. CTA click rate: the share of views with a CTA click. The owner's own plays are left
 * out unless asked for. The heatmap counts, for each of `buckets` equal slices of the recording, how many views watched it.
 */
import type { Engage, Activity } from './model.js'
import type { ShareEvent } from './store.js'

export interface Play { recordingId: string; viewerId: string; viewId: string; type: 'start' | 'progress' | 'complete'; positionMs: number; at: string }

export interface ViewerRow {
  viewerId: string
  name: string
  email?: string
  views: number
  furthestPct: number
  watchMs: number
  ctaClicks: number
  firstAt: string
  lastAt: string
  source: 'share' | 'local'
}

export interface RecordingInsights {
  recordingId: string
  durationMs: number
  views: number
  uniqueViewers: number
  completionRate: number
  avgWatchMs: number
  avgWatchPct: number
  ctaClicks: number
  ctaClickRate: number
  comments: number
  reactions: number
  replies: number
  tasks: number
  tasksDone: number
  firstViewAt?: string
  lastViewAt?: string
  viewers: ViewerRow[]
  heatmap: number[]
  /** Views per day (ISO date to count). */
  byDay: Record<string, number>
}

const MIN_VIEW_MS = 5000
const PROGRESS_GAP_MS = 15_000

interface ViewAcc { viewId: string; viewerId: string; name?: string; email?: string; source: 'share' | 'local'; events: { type: string; at: string; positionMs: number }[]; cta: number }

export function computeInsights(input: {
  recordingId: string
  durationMs: number
  share: ShareEvent[]
  plays?: Play[]
  engage?: Engage
  includeOwn?: boolean
  buckets?: number
}): RecordingInsights {
  const duration = Math.max(1, input.durationMs)
  const buckets = input.buckets ?? 40
  const views = new Map<string, ViewAcc>()
  const add = (key: string, init: () => ViewAcc) => views.get(key) ?? (views.set(key, init()), views.get(key)!)
  for (const e of input.share.filter((x) => x.recordingId === input.recordingId)) {
    const acc = add(`s:${e.viewId}`, () => ({ viewId: e.viewId, viewerId: e.viewerId, source: 'share', events: [], cta: 0 }))
    if (e.email) acc.email = e.email
    if (e.name) acc.name = e.name
    if (e.type === 'cta-click') acc.cta += 1
    else acc.events.push({ type: e.type, at: e.at, positionMs: e.positionMs })
  }
  for (const p of (input.plays ?? []).filter((x) => x.recordingId === input.recordingId)) {
    if (p.viewerId === 'owner' && !input.includeOwn) continue
    const acc = add(`l:${p.viewId}`, () => ({ viewId: p.viewId, viewerId: p.viewerId, name: p.viewerId === 'owner' ? 'You' : undefined, source: 'local', events: [], cta: 0 }))
    acc.events.push({ type: p.type, at: p.at, positionMs: p.positionMs })
  }
  const heatmap = new Array<number>(buckets).fill(0)
  const viewers = new Map<string, ViewerRow>()
  const byDay: Record<string, number> = {}
  let counted = 0
  let completed = 0
  let watchSum = 0
  let withCta = 0
  let ctaClicks = 0
  let firstViewAt: string | undefined
  let lastViewAt: string | undefined
  for (const v of views.values()) {
    const events = [...v.events].sort((a, b) => a.at.localeCompare(b.at))
    const furthest = Math.min(duration, Math.max(0, ...events.map((e) => e.positionMs)))
    const done = events.some((e) => e.type === 'complete') || furthest >= duration * 0.95
    const isView = done || furthest >= MIN_VIEW_MS || furthest >= duration * 0.75 || v.cta > 0
    ctaClicks += v.cta
    if (!isView) continue
    counted += 1
    if (done) completed += 1
    if (v.cta > 0) withCta += 1
    const watched = done ? duration : furthest
    watchSum += watched
    const at = events[0]?.at ?? ''
    if (at) {
      byDay[at.slice(0, 10)] = (byDay[at.slice(0, 10)] ?? 0) + 1
      if (!firstViewAt || at < firstViewAt) firstViewAt = at
      if (!lastViewAt || at > lastViewAt) lastViewAt = at
    }
    // Heatmap: consecutive positions close together cover the span between them; a jump covers only where it landed.
    const seen = new Set<number>()
    const slot = (ms: number) => Math.min(buckets - 1, Math.max(0, Math.floor((ms / duration) * buckets)))
    let prev: number | undefined
    for (const e of events) {
      const pos = e.type === 'complete' ? duration : Math.min(duration, e.positionMs)
      if (prev !== undefined && pos >= prev && pos - prev <= PROGRESS_GAP_MS) for (let b = slot(prev); b <= slot(pos); b++) seen.add(b)
      else seen.add(slot(pos))
      prev = pos
    }
    for (const b of seen) heatmap[b] = (heatmap[b] ?? 0) + 1
    const row = viewers.get(v.viewerId) ?? {
      viewerId: v.viewerId, name: v.name ?? (v.email ? v.email : 'Anonymous'), email: v.email, views: 0, furthestPct: 0, watchMs: 0, ctaClicks: 0,
      firstAt: at, lastAt: at, source: v.source,
    }
    row.views += 1
    row.watchMs += watched
    row.furthestPct = Math.max(row.furthestPct, Math.round((watched / duration) * 100))
    row.ctaClicks += v.cta
    if (v.name && row.name === 'Anonymous') row.name = v.name
    if (at && at < row.firstAt) row.firstAt = at
    if (at && at > row.lastAt) row.lastAt = at
    viewers.set(v.viewerId, row)
  }
  const engage = input.engage
  return {
    recordingId: input.recordingId,
    durationMs: input.durationMs,
    views: counted,
    uniqueViewers: viewers.size,
    completionRate: ratio(completed, counted),
    avgWatchMs: counted ? Math.round(watchSum / counted) : 0,
    avgWatchPct: counted ? Math.round((watchSum / counted / duration) * 100) : 0,
    ctaClicks,
    ctaClickRate: ratio(withCta, counted),
    comments: engage?.comments.filter((c) => !c.reply).length ?? 0,
    reactions: engage?.reactions.length ?? 0,
    replies: engage?.comments.filter((c) => c.reply).length ?? 0,
    tasks: engage?.tasks.length ?? 0,
    tasksDone: engage?.tasks.filter((t) => t.done).length ?? 0,
    firstViewAt, lastViewAt,
    viewers: [...viewers.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt)),
    heatmap,
    byDay,
  }
}

function ratio(a: number, b: number): number {
  return b ? Math.round((a / b) * 1000) / 1000 : 0
}

export interface HubInsights {
  since: string
  totals: { recordings: number; views: number; uniqueViewers: number; comments: number; reactions: number; ctaClicks: number; avgCompletion: number }
  /** One entry per day from `since` to today, oldest first. */
  viewsByDay: { day: string; views: number; created: number }[]
  spotlight: { id: string; title: string; views: number; completionRate: number } | null
  recordings: (Pick<RecordingInsights, 'recordingId' | 'views' | 'uniqueViewers' | 'completionRate' | 'avgWatchMs' | 'ctaClicks' | 'ctaClickRate' | 'comments' | 'reactions' | 'replies' | 'tasks'> & { title: string; createdAt: string })[]
  topViewers: { viewerId: string; name: string; views: number }[]
}

/** The insights hub (R3-56) and the library's own admin view (R4-44): views over time, a spotlight, top viewers. */
export function hubInsights(items: { id: string; title: string; createdAt: string; insights: RecordingInsights }[], now: Date, days = 90): HubInsights {
  const start = new Date(now.getTime() - (days - 1) * 86_400_000)
  const since = start.toISOString().slice(0, 10)
  const viewsByDay: HubInsights['viewsByDay'] = []
  for (let i = 0; i < days; i++) viewsByDay.push({ day: new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10), views: 0, created: 0 })
  const index = new Map(viewsByDay.map((d, i) => [d.day, i]))
  const viewers = new Map<string, { viewerId: string; name: string; views: number }>()
  let views = 0
  let comments = 0
  let reactions = 0
  let ctaClicks = 0
  let completionSum = 0
  let withViews = 0
  for (const item of items) {
    const ins = item.insights
    views += ins.views
    comments += ins.comments
    reactions += ins.reactions
    ctaClicks += ins.ctaClicks
    if (ins.views) { completionSum += ins.completionRate; withViews += 1 }
    for (const [day, n] of Object.entries(ins.byDay)) {
      const i = index.get(day)
      if (i !== undefined) viewsByDay[i]!.views += n
    }
    const made = index.get(item.createdAt.slice(0, 10))
    if (made !== undefined) viewsByDay[made]!.created += 1
    for (const v of ins.viewers) {
      const row = viewers.get(v.viewerId) ?? { viewerId: v.viewerId, name: v.name, views: 0 }
      row.views += v.views
      viewers.set(v.viewerId, row)
    }
  }
  const recordings = items.map((i) => ({
    recordingId: i.id, title: i.title, createdAt: i.createdAt,
    views: i.insights.views, uniqueViewers: i.insights.uniqueViewers, completionRate: i.insights.completionRate, avgWatchMs: i.insights.avgWatchMs,
    ctaClicks: i.insights.ctaClicks, ctaClickRate: i.insights.ctaClickRate, comments: i.insights.comments, reactions: i.insights.reactions,
    replies: i.insights.replies, tasks: i.insights.tasks,
  })).sort((a, b) => b.views - a.views || b.createdAt.localeCompare(a.createdAt))
  const top = recordings[0]
  return {
    since,
    totals: { recordings: items.length, views, uniqueViewers: viewers.size, comments, reactions, ctaClicks, avgCompletion: withViews ? Math.round((completionSum / withViews) * 1000) / 1000 : 0 },
    viewsByDay,
    spotlight: top && top.views > 0 ? { id: top.recordingId, title: top.title, views: top.views, completionRate: top.completionRate } : null,
    recordings,
    topViewers: [...viewers.values()].sort((a, b) => b.views - a.views).slice(0, 10),
  }
}

/** One CSV cell: quoted when needed, and a leading = + - @ is defused so a spreadsheet never runs it as a formula. */
export function csvCell(value: unknown): string {
  let text = value === undefined || value === null ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function csv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

/** A recording's viewers (R3-54, R3-55). */
export function recordingCsv(ins: RecordingInsights): string {
  return csv(
    ['viewer', 'email', 'views', 'furthest_percent', 'watch_seconds', 'cta_clicks', 'first_view', 'last_view', 'source'],
    ins.viewers.map((v) => [v.name, v.email ?? '', v.views, v.furthestPct, Math.round(v.watchMs / 1000), v.ctaClicks, v.firstAt, v.lastAt, v.source]),
  )
}

/** Every recording's engagement (R3-55, R4-45). */
export function hubCsv(hub: HubInsights): string {
  return csv(
    ['recording_id', 'title', 'created', 'views', 'unique_viewers', 'completion_rate', 'average_watch_seconds', 'reactions', 'comments', 'replies', 'cta_clicks', 'cta_click_rate', 'tasks'],
    hub.recordings.map((r) => [r.recordingId, r.title, r.createdAt, r.views, r.uniqueViewers, r.completionRate, Math.round(r.avgWatchMs / 1000), r.reactions, r.comments, r.replies, r.ctaClicks, r.ctaClickRate, r.tasks]),
  )
}

/** The activity log for a date range (R4-43): from and to are ISO dates, inclusive. */
export function activityCsv(items: Activity[], from?: string, to?: string): string {
  const keep = items.filter((a) => (!from || a.at.slice(0, 10) >= from) && (!to || a.at.slice(0, 10) <= to))
  return csv(['at', 'action', 'actor_id', 'actor', 'recording_id', 'detail'], keep.map((a) => [a.at, a.kind, a.actorId, a.actorName, a.recordingId ?? '', a.detail]))
}

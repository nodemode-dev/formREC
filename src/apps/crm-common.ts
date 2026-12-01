/**
 * What the Salesforce and HubSpot apps share: reading an AppEvent as "a known person watched", the per-person
 * engagement ledger each app keeps through AppContext state (views, furthest percent, last viewed), small HTTP
 * helpers for the app routes, and timing-safe comparison. No routes of its own.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { AppContext, AppEvent, AppId } from './types.js'

/** Events within this long of the last one for the same person and share belong to the same visit. */
export const VISIT_WINDOW_MS = 30 * 60 * 1000
const BODY_LIMIT = 64 * 1024

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The viewer's email when the share page knew it (who is a verified email), lowercased; undefined otherwise. */
export function viewerEmail(event: AppEvent): string | undefined {
  const who = event.who.trim().toLowerCase()
  return EMAIL.test(who) ? who : undefined
}

/** The viewer's progress, 0 to 100, from an event's detail ("75%", "75", "watched 75%"); 0 when it says nothing. */
export function percentOf(detail: string | undefined): number {
  const m = /(\d{1,3})(?:\.\d+)?\s*%/.exec(detail ?? '') ?? /^\s*(\d{1,3})(?:\.\d+)?\s*$/.exec(detail ?? '')
  return m ? Math.min(100, Number(m[1])) : 0
}

export const LedgerEntrySchema = z.object({
  shareId: z.string(),
  url: z.string(),
  title: z.string(),
  views: z.number().int().min(0),
  bestPct: z.number().min(0).max(100),
  firstViewedAt: z.string(),
  lastViewedAt: z.string(),
  /** The CRM record the last Task or event was written to, so a later event in the visit updates it. */
  crmId: z.string().optional(),
})
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>

export const LedgerSchema = z.object({ people: z.record(z.string(), z.array(LedgerEntrySchema)) })
export type Ledger = z.infer<typeof LedgerSchema>

export interface Visit {
  entry: LedgerEntry
  /** True when this event began a new visit (a new view). */
  isNewVisit: boolean
  /** True when this event is the first of its visit to reach 95% or more. */
  reachedEnd: boolean
}

/** Fold one viewed event into the person's ledger and save it; returns the updated entry. */
export async function recordView(ctx: AppContext, appId: AppId, email: string, event: AppEvent): Promise<Visit> {
  const ledger = (await ctx.readState(appId, 'engagement', LedgerSchema)) ?? { people: {} }
  const list = ledger.people[email] ?? []
  const now = ctx.now()
  const nowIso = now.toISOString()
  const pct = percentOf(event.detail)
  const prior = list.find((e) => e.shareId === event.shareId)
  const sameVisit = prior !== undefined && now.getTime() - Date.parse(prior.lastViewedAt) < VISIT_WINDOW_MS
  const entry: LedgerEntry = prior
    ? {
        ...prior,
        title: event.title || prior.title,
        url: event.url || prior.url,
        views: sameVisit ? prior.views : prior.views + 1,
        bestPct: sameVisit ? Math.max(prior.bestPct, pct) : pct,
        lastViewedAt: nowIso,
        crmId: sameVisit ? prior.crmId : undefined,
      }
    : { shareId: event.shareId, url: event.url, title: event.title, views: 1, bestPct: pct, firstViewedAt: nowIso, lastViewedAt: nowIso }
  const reachedEnd = entry.bestPct >= 95 && (!sameVisit || (prior?.bestPct ?? 0) < 95)
  await saveEntry(ctx, appId, email, entry)
  return { entry, isNewVisit: !sameVisit, reachedEnd }
}

/** Replace one person's entry (for example to remember the CRM record id written for it). */
export async function saveEntry(ctx: AppContext, appId: AppId, email: string, entry: LedgerEntry): Promise<void> {
  const ledger = (await ctx.readState(appId, 'engagement', LedgerSchema)) ?? { people: {} }
  const rest = (ledger.people[email] ?? []).filter((e) => e.shareId !== entry.shareId)
  await ctx.writeState(appId, 'engagement', LedgerSchema, { people: { ...ledger.people, [email]: [entry, ...rest] } })
}

export interface WatchedRecording {
  shareId: string
  title: string
  url: string
  embedUrl: string
  durationMs: number
  views: number
  completionPct: number
  lastViewedAt: string
}

export interface Engagement {
  email: string
  views: number
  completionPct: number
  lastViewedAt: string | null
  recordings: WatchedRecording[]
}

/** What one person watched, newest first, with titles hidden for shares whose privacy hides previews. */
export async function engagementFor(ctx: AppContext, appId: AppId, email: string): Promise<Engagement> {
  const ledger = (await ctx.readState(appId, 'engagement', LedgerSchema)) ?? { people: {} }
  const entries = [...(ledger.people[email.toLowerCase()] ?? [])].sort((a, b) => b.lastViewedAt.localeCompare(a.lastViewedAt))
  const recordings: WatchedRecording[] = []
  for (const e of entries) {
    const info = await ctx.lookup(e.url)
    if (!info) continue
    recordings.push({
      shareId: e.shareId,
      title: info.preview ? info.title : 'Shared recording',
      url: info.url,
      embedUrl: info.embedUrl,
      durationMs: info.durationMs,
      views: e.views,
      completionPct: Math.round(e.bestPct),
      lastViewedAt: e.lastViewedAt,
    })
  }
  return {
    email: email.toLowerCase(),
    views: recordings.reduce((n, r) => n + r.views, 0),
    completionPct: recordings.length ? Math.max(...recordings.map((r) => r.completionPct)) : 0,
    lastViewedAt: recordings[0]?.lastViewedAt ?? null,
    recordings,
  }
}

/** Runs jobs one after another, so events for one person read and write the ledger in order. Failures are the job's to handle. */
export function serialQueue(): (job: () => Promise<void>) => void {
  let tail: Promise<void> = Promise.resolve()
  return (job) => {
    tail = tail.then(job, job)
  }
}

/** Constant-time string comparison; false for different lengths without comparing. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'cache-control': 'no-store' })
  res.end()
}

export function sendPage(res: ServerResponse, status: number, message: string): void {
  const text = `<!doctype html><meta charset="utf-8"><title>FormREC</title><p>${message.replace(/[<>&]/g, '')}</p>`
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

/** The request body as text, up to 64 KiB; undefined when it is larger. */
export async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    const b = Buffer.from(c as Buffer)
    size += b.length
    if (size > BODY_LIMIT) return undefined
    chunks.push(b)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A random URL-safe token. */
export function newToken(bytes = 32): string {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url')
}

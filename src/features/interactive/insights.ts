/**
 * Demo insights, computed (never stored) from the recording's share-events.jsonl, where the demo page's player writes
 * its events through the share listener's /s-api/<shareId>/events (the same gates and the same rate limit as a video's
 * events). Event types: demo-view (a visit began, `step` is the first step), demo-step (a visit arrived at `step`,
 * `via` says how: next, hotspot, key, back or jump), demo-cta (the end card's button), demo-done (the visit reached
 * the end card; with `via` when that was a move off the last step, which has no demo-step event of its own). Within a visit, atMs (milliseconds since the page opened) orders the events.
 *
 * Only the steps that are shown count: an event naming a hidden or unknown step is ignored here and refused when it
 * arrives (demoEventOk), so a hidden step never appears in a number or a row. No names or emails are read: a demo's
 * insights are counts, as a video's plays are for the owner's own view of "Anonymous".
 */
import type { ShareEvent } from '../share/model.js'
import { visibleSteps, type Demo } from './model.js'

export const DEMO_EVENT_TYPES = ['demo-view', 'demo-step', 'demo-cta', 'demo-done'] as const
export const DEMO_VIA = ['next', 'hotspot', 'key', 'back', 'jump'] as const
export type DemoVia = (typeof DEMO_VIA)[number]

export interface StepInsight {
  id: string
  title: string
  /** Visits that were at this step at least once. */
  reached: number
  /** Visits whose last place was this step and who did not reach the end card. */
  stoppedHere: number
  /** Visits that moved on from this step, by what they used. */
  leftBy: { hotspot: number; next: number; key: number }
}

export interface DemoInsights {
  recordingId: string
  views: number
  completions: number
  completionRate: number
  ctaClicks: number
  ctaClickRate: number
  /** Forward moves made with the hotspot, against Next (button) and the keys. */
  hotspotMoves: number
  nextMoves: number
  keyMoves: number
  hotspotShare: number
  steps: StepInsight[]
  firstViewAt?: string
  lastViewAt?: string
}

const ratio = (a: number, b: number): number => (b ? Math.round((a / b) * 1000) / 1000 : 0)
const isDemoEvent = (e: ShareEvent): boolean => (DEMO_EVENT_TYPES as readonly string[]).includes(e.type)

/** Whether an incoming event may be written: it names a step that is shown (when it names one) and the demo has what it is about. */
export function demoEventOk(demo: Demo, e: { type: string; step?: string; via?: string }): boolean {
  if (!(DEMO_EVENT_TYPES as readonly string[]).includes(e.type)) return true
  const shown = new Set(visibleSteps(demo).map((s) => s.id))
  if (e.type === 'demo-view' || e.type === 'demo-step') return Boolean(e.step && shown.has(e.step))
  if (e.type === 'demo-cta') return Boolean(demo.end?.cta)
  return true
}

export function demoInsights(demo: Demo, events: readonly ShareEvent[]): DemoInsights {
  const steps = visibleSteps(demo)
  const rows = new Map<string, StepInsight>(steps.map((s) => [s.id, { id: s.id, title: s.title, reached: 0, stoppedHere: 0, leftBy: { hotspot: 0, next: 0, key: 0 } }]))
  const visits = new Map<string, ShareEvent[]>()
  for (const e of events) {
    if (!isDemoEvent(e)) continue
    const list = visits.get(e.visit) ?? []
    list.push(e)
    visits.set(e.visit, list)
  }
  let views = 0
  let completions = 0
  let withCta = 0
  let ctaClicks = 0
  let first: string | undefined
  let last: string | undefined
  for (const list of visits.values()) {
    const ordered = list.map((e, i) => ({ e, i })).sort((a, b) => a.e.atMs - b.e.atMs || a.i - b.i).map((x) => x.e)
    let at: string | undefined
    let done = false
    let cta = 0
    let counted = false
    const seen = new Set<string>()
    for (const e of ordered) {
      if (e.type === 'demo-cta') { cta += 1; continue }
      if (e.type === 'demo-done') {
        done = true
        if (at !== undefined && (e.via === 'next' || e.via === 'hotspot' || e.via === 'key')) rows.get(at)!.leftBy[e.via] += 1
        continue
      }
      if (!e.step || !rows.has(e.step)) continue
      counted = true
      if (e.type === 'demo-step' && at !== undefined && at !== e.step && (e.via === 'next' || e.via === 'hotspot' || e.via === 'key')) rows.get(at)!.leftBy[e.via] += 1
      at = e.step
      seen.add(e.step)
    }
    if (!counted && cta === 0 && !done) continue
    views += 1
    if (done) completions += 1
    ctaClicks += cta
    if (cta > 0) withCta += 1
    for (const id of seen) rows.get(id)!.reached += 1
    if (at !== undefined && !done) rows.get(at)!.stoppedHere += 1
    const when = ordered[0]?.ts
    if (when) {
      if (!first || when < first) first = when
      if (!last || when > last) last = when
    }
  }
  const out = [...rows.values()]
  const sum = (k: 'hotspot' | 'next' | 'key'): number => out.reduce((n, r) => n + r.leftBy[k], 0)
  const hotspotMoves = sum('hotspot')
  const nextMoves = sum('next')
  const keyMoves = sum('key')
  return {
    recordingId: demo.recordingId, views, completions, completionRate: ratio(completions, views), ctaClicks, ctaClickRate: ratio(withCta, views),
    hotspotMoves, nextMoves, keyMoves, hotspotShare: ratio(hotspotMoves, hotspotMoves + nextMoves + keyMoves), steps: out,
    ...(first ? { firstViewAt: first } : {}), ...(last ? { lastViewAt: last } : {}),
  }
}

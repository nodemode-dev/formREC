/**
 * Where the action is, as targets (plan.ts): a walkthrough's chapters (the step's action, when it began and the
 * target's box in the recording's viewport) and a person's clicks (clicks.jsonl; else the desktop app's own click log;
 * else the click ripples on the annotate track). Positions are normalised to the picture here.
 */
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { readSidecar } from '../store.js'
import { readTrack } from '../annotate/track.js'
import { CLICKS_SIDECAR, ClickLogSchema } from '../desktop/schema.js'
import { readClicks, type ClickLine } from './clicks.js'
import { clampBox, pointBox, type PlanOptions, type Target } from './plan.js'

/** The actions that put the viewer's eyes on a place. Hover, scroll, goto and waits do not. */
export const ZOOM_ACTIONS: ReadonlySet<string> = new Set(['click', 'dblclick', 'fill', 'type', 'select', 'check', 'press'])

export function targetsFromChapters(rec: Recording): Target[] {
  const vp = rec.viewport
  if (!vp || !(vp.width > 0) || !(vp.height > 0)) return []
  const out: Target[] = []
  for (const c of rec.chapters) {
    if (!c.action || !ZOOM_ACTIONS.has(c.action) || !c.box || c.actionMs === undefined) continue
    if (!(c.box.width > 0 || c.box.height > 0)) continue
    const box = clampBox({ x: c.box.x / vp.width, y: c.box.y / vp.height, w: c.box.width / vp.width, h: c.box.height / vp.height })
    if (box.w <= 0 && box.h <= 0) continue
    out.push({ tMs: c.actionMs, box, kind: c.action, source: 'walkthrough', label: c.title, stepId: c.stepId })
  }
  return out
}

export function targetsFromClicks(clicks: readonly ClickLine[], o: Pick<PlanOptions, 'fill' | 'pointScale'>): Target[] {
  return clicks.map((c) => ({
    tMs: c.t, box: pointBox(c.x / c.w, c.y / c.h, o), kind: `${c.button} click`, source: 'clicks' as const, label: 'Click',
  }))
}

export type ClickSource = 'clicks.jsonl' | 'desktop' | 'annotate' | 'none'

/** A person's clicks from the best place that has them. */
export async function clicksFor(library: Library, rec: Recording, o: Pick<PlanOptions, 'fill' | 'pointScale'>): Promise<{ targets: Target[]; from: ClickSource }> {
  const own = await readClicks(library, rec.id)
  if (own && own.length > 0) return { targets: targetsFromClicks(own, o), from: 'clicks.jsonl' }
  const log = await readSidecar(library, rec.id, CLICKS_SIDECAR, ClickLogSchema).catch(() => undefined)
  if (log && log.clicks.length > 0) {
    const lines: ClickLine[] = log.clicks.map((c) => ({
      t: c.t, x: c.x - log.origin.x, y: c.y - log.origin.y, w: log.screen.width, h: log.screen.height, button: c.button, source: 'desktop' as const,
    })).filter((c) => c.x >= 0 && c.y >= 0 && c.x <= c.w && c.y <= c.h)
    if (lines.length > 0) return { targets: targetsFromClicks(lines, o), from: 'desktop' }
  }
  const track = await readTrack(library, rec.id).catch(() => undefined)
  const ripples = (track?.items ?? []).filter((i) => i.kind === 'click')
  if (ripples.length > 0) {
    const lines: ClickLine[] = ripples.map((i) => ({ t: i.startMs, x: i.x, y: i.y, w: 1, h: 1, button: i.button, source: 'studio' as const }))
    return { targets: targetsFromClicks(lines, o), from: 'annotate' }
  }
  return { targets: [], from: 'none' }
}

/** Every target of a recording: the walkthrough's steps, else the person's clicks. */
export async function targetsFor(library: Library, rec: Recording, o: Pick<PlanOptions, 'fill' | 'pointScale'>): Promise<{ targets: Target[]; from: ClickSource | 'chapters' }> {
  const steps = targetsFromChapters(rec)
  if (steps.length > 0) return { targets: steps, from: 'chapters' }
  return clicksFor(library, rec, o)
}

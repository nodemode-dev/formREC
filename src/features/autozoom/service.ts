/**
 * Automatic zoom: suggestions for a recording and applying them. Suggestions are computed from the recording every
 * time (never trusted from a client); applying one adds its zoom item through edit's service, so the player and the one
 * exporter draw it like any other zoom. Zooms the person already made are never overlapped; an applied suggestion is
 * reported as applied.
 */
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { serviceFor } from '../edit/index.js'
import { NotFound } from '../edit/service.js'
import { readTrack, removeItems } from '../annotate/track.js'
import { DEFAULTS, limits, plan, toItem, type PlanOptions, type Suggestion } from './plan.js'
import { targetsFor, type ClickSource } from './sources.js'

export const OptionsSchema = z.object({
  fill: z.number().min(0.15).max(0.9).optional(),
  minScale: z.number().min(1.05).max(2.5).optional(),
  maxScale: z.number().min(1.1).max(2.5).optional(),
  easeMs: z.number().min(100).max(3000).optional(),
  minHoldMs: z.number().min(1000).max(30_000).optional(),
  mergeGapMs: z.number().min(0).max(30_000).optional(),
  pointScale: z.number().min(1.1).max(2.5).optional(),
}).strict()
export type Options = z.infer<typeof OptionsSchema>

export const ApplySchema = z.object({
  /** Suggestion ids from GET; absent or all: true applies every suggestion not yet applied. */
  ids: z.array(z.string().regex(/^zoom-auto-[0-9-]{1,30}$/)).max(500).optional(),
  all: z.boolean().optional(),
  options: OptionsSchema.optional(),
})

export interface Listed extends Suggestion {
  /** Already on the track. */
  applied: boolean
}

export interface Suggestions {
  id: string
  durationMs: number
  /** Where the targets came from: chapters (a walkthrough), clicks.jsonl, desktop, annotate or none. */
  from: ClickSource | 'chapters'
  suggestions: Listed[]
  /** Suggestions left out because a zoom of the person's own covers that time. */
  covered: number
  options: Omit<PlanOptions, 'durationMs'>
}

const AUTO = /^zoom-auto-\d+-\d+-\d+$/

async function recordingOf(library: Library, id: string): Promise<Recording> {
  const rec = await library.get(id).catch(() => undefined)
  if (!rec) throw new NotFound(`no recording ${id}`)
  return rec
}

export async function suggest(library: Library, id: string, options: Options = {}): Promise<Suggestions> {
  const rec = await recordingOf(library, id)
  const o = limits({ ...options, durationMs: rec.durationMs })
  const { targets, from } = await targetsFor(library, rec, o)
  const made = plan(targets, { ...o })
  const track = await readTrack(library, id).catch(() => undefined)
  const zooms = (track?.items ?? []).filter((i) => i.kind === 'zoom')
  const listed: Listed[] = []
  let covered = 0
  for (const s of made) {
    const applied = zooms.some((z) => z.id === s.id)
    if (!applied && zooms.some((z) => !AUTO.test(z.id) && z.startMs < s.endMs && z.endMs > s.startMs)) { covered++; continue }
    listed.push({ ...s, applied })
  }
  const { durationMs: _d, ...shown } = o
  return { id, durationMs: rec.durationMs, from, suggestions: listed, covered, options: shown }
}

/** Apply suggestions as zoom operations through edit's service. */
export async function apply(library: Library, id: string, body: z.infer<typeof ApplySchema>): Promise<{ applied: string[]; skipped: string[] } & Pick<Suggestions, 'from'>> {
  const found = await suggest(library, id, body.options)
  const wanted = body.ids ? new Set(body.ids) : undefined
  const pick = found.suggestions.filter((s) => (wanted ? wanted.has(s.id) : true))
  const fresh = pick.filter((s) => !s.applied)
  if (fresh.length > 0) {
    // An earlier automatic zoom (other options) under a new one is replaced, so two never stack.
    const track = await readTrack(library, id)
    const stale = track.items.filter((i) => i.kind === 'zoom' && AUTO.test(i.id) && fresh.some((s) => i.startMs < s.endMs && i.endMs > s.startMs)).map((i) => i.id)
    if (stale.length > 0) await removeItems(library, id, stale)
    await serviceFor(library).applyZooms(id, fresh.map(toItem))
  }
  const skipped = [...(wanted ?? [])].filter((w) => !found.suggestions.some((s) => s.id === w))
  return { from: found.from, applied: fresh.map((s) => s.id), skipped }
}

/** Take the automatic zooms off the track again (zooms the person made stay). */
export async function clear(library: Library, id: string): Promise<{ removed: number; ids: string[] }> {
  await recordingOf(library, id)
  const track = await readTrack(library, id)
  const ids = track.items.filter((i) => i.kind === 'zoom' && AUTO.test(i.id)).map((i) => i.id)
  if (ids.length === 0) return { removed: 0, ids }
  return { removed: (await removeItems(library, id, ids)).removed, ids }
}

export { DEFAULTS }

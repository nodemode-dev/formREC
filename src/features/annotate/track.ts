/**
 * Reading and changing a recording's annotate track (<recording>/annotate.json). Every change reads the stored track,
 * builds a new one and writes it atomically; changes to one recording run one after another, so two writers (the
 * editor and an agent) never lose each other's items.
 */
import { randomBytes } from 'node:crypto'
import { readSidecar, writeSidecar } from '../store.js'
import type { Library } from '../../store/library.js'
import { autoZoom, clicksFromLog, type Item as MathItem } from '../../../web/src/annotate-math.js'
import { ClickLogSchema, ItemSchema, MAX_ITEMS, TrackSchema, emptyTrack, type Item, type Track } from './schema.js'

export const FEATURE_ID = 'annotate'

export class AnnotateError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const queues = new Map<string, Promise<unknown>>()

function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const run = prev.then(work, work)
  const tail = run.catch(() => undefined)
  queues.set(key, tail)
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  return run
}

async function mustExist(library: Library, id: string): Promise<void> {
  if (!(await library.exists(id))) throw new AnnotateError(`no recording ${id}`, 404)
}

export async function readTrack(library: Library, id: string): Promise<Track> {
  await mustExist(library, id)
  return (await readSidecar(library, id, FEATURE_ID, TrackSchema)) ?? emptyTrack()
}

async function write(library: Library, id: string, items: Item[], now: Date): Promise<Track> {
  if (items.length > MAX_ITEMS) throw new AnnotateError(`a track holds at most ${MAX_ITEMS} items`)
  const sorted = [...items].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id))
  return writeSidecar(library, id, FEATURE_ID, TrackSchema, { formrec: 1, kind: 'annotate', items: sorted, updatedAt: now.toISOString() })
}

/** Check items, giving those without an id a new one. Throws AnnotateError with zod's reasons. */
export function checkItems(raw: unknown[]): Item[] {
  return raw.map((value, n) => {
    const v = value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : value
    if (v && typeof v === 'object' && !('id' in v)) (v as Record<string, unknown>)['id'] = `${String((v as { kind?: unknown }).kind ?? 'item')}-${randomBytes(4).toString('hex')}`.toLowerCase().replace(/[^a-z0-9-]/g, '')
    const parsed = ItemSchema.safeParse(v)
    if (!parsed.success) throw new AnnotateError(`item ${n}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'item'} ${i.message}`).join('; ')}`)
    return parsed.data
  })
}

/** Replace the whole track (the editor's save, the studio's take). */
export function replaceTrack(library: Library, id: string, value: unknown, now = new Date()): Promise<Track> {
  return serial(id, async () => {
    await mustExist(library, id)
    const parsed = TrackSchema.safeParse(value)
    if (!parsed.success) throw new AnnotateError(parsed.error.issues.map((i) => `${i.path.join('.') || 'track'} ${i.message}`).join('; '))
    return write(library, id, parsed.data.items, now)
  })
}

/** Add items; an item with the id of a stored one replaces it (that is how an item is moved or changed). */
export function addItems(library: Library, id: string, raw: unknown[], now = new Date()): Promise<{ track: Track; added: Item[] }> {
  const added = checkItems(raw)
  return serial(id, async () => {
    const track = await readTrack(library, id)
    const ids = new Set(added.map((i) => i.id))
    return { track: await write(library, id, [...track.items.filter((i) => !ids.has(i.id)), ...added], now), added }
  })
}

export function removeItems(library: Library, id: string, ids: string[], now = new Date()): Promise<{ track: Track; removed: number }> {
  return serial(id, async () => {
    const track = await readTrack(library, id)
    const drop = new Set(ids)
    const kept = track.items.filter((i) => !drop.has(i.id))
    return { track: await write(library, id, kept, now), removed: track.items.length - kept.length }
  })
}

/** Import the desktop agent's click log as click ripples; with zoom, also zoom keyframes on the click areas. */
export function importClicks(library: Library, id: string, raw: unknown, opts: { zoom?: boolean } = {}, now = new Date()): Promise<{ track: Track; clicks: number; zooms: number }> {
  const parsed = ClickLogSchema.safeParse(raw)
  if (!parsed.success) throw new AnnotateError(parsed.error.issues.map((i) => `${i.path.join('.') || 'log'} ${i.message}`).join('; '))
  const clicks = checkItems(clicksFromLog(parsed.data))
  return serial(id, async () => {
    const track = await readTrack(library, id)
    const ids = new Set(clicks.map((c) => c.id))
    let items: Item[] = [...track.items.filter((i) => !ids.has(i.id)), ...clicks]
    let zooms = 0
    if (opts.zoom) {
      const made = checkItems(autoZoom(items as MathItem[]))
      zooms = made.length
      items = [...items, ...made.filter((z) => !items.some((i) => i.id === z.id))]
    }
    return { track: await write(library, id, items, now), clicks: clicks.length, zooms }
  })
}

/** Zoom keyframes on the track's click areas (R2-46 auto-zoom). */
export function addAutoZoom(library: Library, id: string, opts: { scale?: number } = {}, now = new Date()): Promise<{ track: Track; zooms: number }> {
  return serial(id, async () => {
    const track = await readTrack(library, id)
    const made = checkItems(autoZoom(track.items as MathItem[], { scale: opts.scale })).filter((z) => !track.items.some((i) => i.id === z.id))
    return { track: await write(library, id, [...track.items, ...made], now), zooms: made.length }
  })
}

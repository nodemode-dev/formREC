/**
 * Items the player's annotate layer draws besides the ones it loaded: a zoom being previewed (not yet applied) and
 * items added while the player is open (automatic zoom's Apply). The layer reads them every frame, so a change shows
 * at once without rebuilding the layer or reloading the player.
 */
import type { Item } from './annotate-math.js'

type Slot = 'preview' | 'added'
const slots = new Map<string, Map<Slot, Item[]>>()
const listeners = new Set<(recordingId: string) => void>()

const gone = new Map<string, Set<string>>()

/** Items taken off the track while the player is open: the layer stops drawing the ones it loaded earlier. */
export function setRemoved(recordingId: string, ids: readonly string[]): void {
  gone.set(recordingId, new Set([...(gone.get(recordingId) ?? []), ...ids]))
  for (const fn of listeners) fn(recordingId)
}

export function setExtra(recordingId: string, slot: Slot, items: Item[]): void {
  const mine = slots.get(recordingId) ?? new Map<Slot, Item[]>()
  mine.set(slot, items)
  slots.set(recordingId, mine)
  for (const fn of listeners) fn(recordingId)
}

/** The extra items for a recording, a preview last so it wins where it overlaps. */
export function extraItems(recordingId: string): Item[] {
  const mine = slots.get(recordingId)
  return mine ? [...(mine.get('added') ?? []), ...(mine.get('preview') ?? [])] : []
}

export function onExtra(fn: (recordingId: string) => void, signal: AbortSignal): void {
  listeners.add(fn)
  signal.addEventListener('abort', () => listeners.delete(fn), { once: true })
}

/** The loaded items with the extras, an extra replacing a loaded item of the same id. */
export function withExtras(recordingId: string, loaded: readonly Item[]): Item[] {
  const extra = extraItems(recordingId)
  const removed = gone.get(recordingId)
  if (extra.length === 0 && !removed?.size) return loaded as Item[]
  const ids = new Set(extra.map((i) => i.id))
  return [...loaded.filter((i) => !ids.has(i.id) && !removed?.has(i.id)), ...extra]
}

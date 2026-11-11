/**
 * What the keycast feature keeps per recording, in <recording>/keycast.json: the person's choices (on, position, size,
 * how long each keycap shows) and, for a tab recording made with the browser extension, the keys it saw. A walkthrough's
 * keys live in recording.json (`keys`, written by the runner); readKeys gives whichever the recording has.
 *
 * Private data: keys are never logged. The extension's keys are bounded and checked again here (isShortcutLabel): a
 * label that is a plain character or a count is dropped, so a browser that sent more than it should leaves nothing.
 */
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { cleanPrefs, collapseKeys, DEFAULT_PREFS, isShortcutLabel, POSITIONS, type KeyEvent, type KeycastPrefs } from '../../../shared/keycast-math.js'
import { readSidecar, writeSidecar } from '../store.js'
import { videoSettings } from '../workspace/video-settings.js'

export const SIDECAR = 'keycast'
export const MAX_KEYS = 2000
const DAY_MS = 24 * 3600 * 1000

export const KeyEventSchema = z.object({ atMs: z.number().int().min(0).max(DAY_MS), label: z.string().min(1).max(60) })
export const PrefsSchema = z.object({
  on: z.boolean().default(DEFAULT_PREFS.on),
  position: z.enum(POSITIONS).default(DEFAULT_PREFS.position),
  size: z.number().int().min(1).max(5).default(DEFAULT_PREFS.size),
  showMs: z.number().int().min(400).max(6000).default(DEFAULT_PREFS.showMs),
})
/** A change to some of the choices. Built without defaults: a missing key must stay missing, not become the default. */
export const PrefsPatchSchema = z.object({
  on: z.boolean().optional(),
  position: z.enum(POSITIONS).optional(),
  size: z.number().int().min(1).max(5).optional(),
  showMs: z.number().int().min(400).max(6000).optional(),
})
export const ExtensionKeysSchema = z.object({ startedAt: z.number().optional(), keys: z.array(z.unknown()).max(MAX_KEYS * 2) })

const StoredSchema = z.object({
  keycast: z.literal(1).default(1),
  prefs: PrefsSchema.optional(),
  /** Keys a browser extension saw (a tab recording with keystrokes turned on). */
  keys: z.array(KeyEventSchema).max(MAX_KEYS).optional(),
  browser: z.object({ id: z.string().max(80), name: z.string().max(120) }).optional(),
  savedAt: z.string().optional(),
})
type Stored = z.infer<typeof StoredSchema>

async function stored(library: Library, id: string): Promise<Stored | undefined> {
  return readSidecar(library, id, SIDECAR, StoredSchema).catch(() => undefined)
}

export async function readPrefs(library: Library, id: string): Promise<KeycastPrefs> {
  return cleanPrefs((await stored(library, id))?.prefs)
}

export async function writePrefs(library: Library, id: string, patch: z.infer<typeof PrefsPatchSchema>): Promise<KeycastPrefs> {
  const current = await stored(library, id)
  const prefs = cleanPrefs({ ...current?.prefs, ...patch })
  await writeSidecar(library, id, SIDECAR, StoredSchema, { ...(current ?? { keycast: 1 as const }), prefs })
  return prefs
}

export type KeySource = 'runner' | 'extension' | 'none'

/** The recording's keys on its timeline, and where they came from. */
export async function readKeys(library: Library, rec: Pick<Recording, 'id' | 'keys'>): Promise<{ keys: KeyEvent[]; source: KeySource }> {
  if (rec.keys && rec.keys.length > 0) return { keys: collapseKeys(rec.keys), source: 'runner' }
  const own = (await stored(library, rec.id))?.keys
  return own && own.length > 0 ? { keys: collapseKeys(own), source: 'extension' } : { keys: [], source: 'none' }
}

/** What a browser sent, cleaned: only shortcuts and named keys, in time order, repeats collapsed, at most MAX_KEYS. */
export function cleanExtensionKeys(raw: readonly unknown[]): KeyEvent[] {
  const kept: KeyEvent[] = []
  for (const item of raw) {
    const parsed = KeyEventSchema.safeParse(item)
    if (parsed.success && isShortcutLabel(parsed.data.label)) kept.push(parsed.data)
  }
  return collapseKeys(kept).slice(0, MAX_KEYS)
}

/** Save the keys a paired browser saw for a recording it made. Replaces the earlier ones. */
export async function writeExtensionKeys(library: Library, id: string, raw: readonly unknown[], browser: { id: string; name: string } | undefined, at: Date): Promise<number> {
  const keys = cleanExtensionKeys(raw)
  const current = await stored(library, id)
  await writeSidecar(library, id, SIDECAR, StoredSchema, { ...(current ?? { keycast: 1 as const }), keys, ...(browser ? { browser } : {}), savedAt: at.toISOString() })
  return keys.length
}

/** What the share page draws: the keys and the prefs, only when the owner turned the layer on for this recording. */
export async function shareKeys(library: Library, rec: Recording): Promise<{ keys: KeyEvent[]; prefs: KeycastPrefs } | undefined> {
  if (!(await videoSettings(library, rec.id)).keycast) return undefined
  const prefs = await readPrefs(library, rec.id)
  if (!prefs.on) return undefined
  const { keys } = await readKeys(library, rec)
  return keys.length > 0 ? { keys, prefs } : undefined
}

/**
 * What a relay is sent for a recording whose layer is on for viewers: the person's choices and the keys a browser
 * extension saw, in keycast.json's own shape, without which browser it was or when. The runner's keys travel in
 * recording.json (relay/publish.ts). Undefined when there is nothing of the person's own to send.
 */
export async function pushedSidecar(library: Library, id: string): Promise<Buffer | undefined> {
  const own = await stored(library, id)
  if (!own || (!own.prefs && !own.keys)) return undefined
  const { prefs, keys } = own
  return Buffer.from(`${JSON.stringify({ keycast: 1, ...(prefs ? { prefs } : {}), ...(keys ? { keys } : {}) })}\n`)
}

/** Whether a recording has keys to show at all (cheap; for the share page's first frame). */
export async function hasShareKeys(library: Library, rec: Recording): Promise<boolean> {
  return (await shareKeys(library, rec).catch(() => undefined)) !== undefined
}

/** The keys an export draws: the prefs say on, and there are keys. */
export async function exportKeys(library: Library, rec: Pick<Recording, 'id' | 'keys'>): Promise<{ keys: KeyEvent[]; prefs: KeycastPrefs } | undefined> {
  const prefs = await readPrefs(library, rec.id)
  if (!prefs.on) return undefined
  const { keys } = await readKeys(library, rec)
  return keys.length > 0 ? { keys, prefs } : undefined
}

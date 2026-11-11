/**
 * Per-video settings with workspace defaults (Loom's video Settings tab, R4-40). The workspace owns them: the defaults
 * are policy.ts `recordingDefaults` (read only through `recordingDefault()` here), and each recording's own values live
 * in <recording>/workspace.json. A recording takes the defaults when the library saves it for the first time (the
 * workspace feature's `saved` listener) or, for a recording that predates this file, when it is first read; either way
 * the values are written down, so changing a default later never changes an existing recording. A person or an agent
 * overrides one recording with `setVideoSettings`.
 *
 * Features read through here and keep no copy of a default:
 *   engage      comments, reactions, replies, notifyComments, viewCounts (the switches in the player and on share pages)
 *   transcripts transcript (made at all) and transcriptShown (hidden from viewers)
 *   share       speed, download, viewCounts, brandedPlayer, gifThumbnail
 *   edit        stitch (a recording is a clip in another's stitch only when allowed)
 *   keycast     keycast: whether share pages draw the recording's keys (`shareKeys` in keycast/store.ts reads it here).
 *   effects     noiseFilter: the seam is `recordingNoiseFilter(library, id)` (and `recordingDefault(dataDir, 'noiseFilter')`
 *               for a recording being set up); the filter itself is the effects feature's.
 *
 * A recording that predates workspace.json keeps what it had: engage.json's switches, share.json's speed, download and
 * view counts, effects.json's noiseFilter and the transcripts feature's hidden list are read once as its own values.
 * The workspace is the one owner of noiseFilter, its default and its per-recording value; the effects feature's routes
 * and the share pages (on the LAN and on a relay) read and write it only here.
 *
 * Routes (workspace feature): GET|PATCH /api/workspace/recordings/:id/settings.
 */
import { readText } from '../../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { readSidecar, writeSidecar } from '../store.js'
import { policy, RecordingDefaultsSchema, type RecordingDefaults } from './policy.js'

export type VideoSettings = RecordingDefaults
export type VideoKey = keyof VideoSettings
export const VIDEO_KEYS = Object.keys(RecordingDefaultsSchema.shape) as VideoKey[]

/** What the settings dialog and the Policies page say for each setting: one list, so labels are the same everywhere. */
export const VIDEO_LABELS: Record<VideoKey, { label: string; hint: string }> = {
  comments: { label: 'Comments', hint: 'Viewers may comment.' },
  reactions: { label: 'Emoji reactions', hint: 'Viewers may react.' },
  replies: { label: 'Record a reply', hint: 'Viewers may answer with a recording.' },
  notifyComments: { label: 'Notify me of comments', hint: 'New comments reach you (and your email, when mail is set up).' },
  transcript: { label: 'Transcripts', hint: 'Make a transcript for the recording.' },
  transcriptShown: { label: 'Show the transcript to viewers', hint: 'Off hides the transcript on share pages; captions stay.' },
  viewCounts: { label: 'Show analytics to viewer', hint: 'Viewers see how many have watched.' },
  brandedPlayer: { label: 'Branded player', hint: 'Share pages use your branding (Branding).' },
  speed: { label: 'Playback speed', hint: 'The speed a share page starts at.' },
  download: { label: 'Allow downloads', hint: 'Share pages offer the video (the Downloads policy still wins).' },
  gifThumbnail: { label: 'Animated GIF thumbnail', hint: 'Link previews and email may use the animated picture.' },
  stitch: { label: 'Allow stitching', hint: 'Others may use the recording as a clip in an edit.' },
  noiseFilter: { label: 'Noise filter', hint: 'Clean the microphone sound of the recording.' },
  keycast: { label: 'Show keystrokes to viewers', hint: 'Share pages show the shortcuts and keys pressed (never typed text) over the picture.' },
}

const StoredSchema = z.object({
  workspace: z.literal(1).default(1),
  video: z.record(z.string(), z.unknown()).default({}),
})

const SIDECAR = 'workspace'

/** The workspace's default for one setting now. The only way a feature reads a default. */
export async function recordingDefault<K extends VideoKey>(dataDir: string, key: K): Promise<VideoSettings[K]> {
  return (await policy(dataDir)).recordingDefaults[key]
}

/** All defaults now. */
export async function recordingDefaults(dataDir: string): Promise<VideoSettings> {
  return (await policy(dataDir)).recordingDefaults
}

function pick(raw: Record<string, unknown>): Partial<VideoSettings> {
  const out: Record<string, unknown> = {}
  for (const k of VIDEO_KEYS) {
    const parsed = RecordingDefaultsSchema.shape[k].safeParse(raw[k])
    if (raw[k] !== undefined && parsed.success) out[k] = parsed.data
  }
  return out as Partial<VideoSettings>
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const v = JSON.parse(await readText(file)) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** What a recording that predates workspace.json already had, read once: engage, share and transcripts. */
async function legacyValues(library: Library, id: string): Promise<Partial<VideoSettings>> {
  const dir = library.folder(id)
  const out: Record<string, unknown> = {}
  const engage = (await readJson(path.join(dir, 'engage.json')))?.['switches'] as Record<string, unknown> | undefined
  if (engage) Object.assign(out, pick({ comments: engage['comments'], reactions: engage['reactions'], replies: engage['replies'], notifyComments: engage['notifyComments'], viewCounts: engage['showViewCount'] }))
  const share = await readJson(path.join(dir, 'share.json'))
  if (share) Object.assign(out, pick({ speed: share['speed'], download: share['download'], viewCounts: share['showViews'] }))
  const effects = await readJson(path.join(dir, 'effects.json'))
  if (effects) Object.assign(out, pick({ noiseFilter: effects['noiseFilter'] }))
  const hidden = (await readJson(path.join(library.dataDir, 'transcripts', 'settings.json')))?.['hidden']
  if (Array.isArray(hidden) && hidden.includes(id)) out['transcriptShown'] = false
  return out as Partial<VideoSettings>
}

const chains = new Map<string, Promise<unknown>>()

function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).then(fn, fn)
  chains.set(key, run.catch(() => undefined))
  return run
}

async function load(library: Library, id: string): Promise<VideoSettings> {
  const defaults = await recordingDefaults(library.dataDir)
  if (!(await library.exists(id))) return defaults
  const stored = await readSidecar(library, id, SIDECAR, StoredSchema)
  const own = stored ? pick(stored.video) : {}
  const missing = VIDEO_KEYS.some((k) => own[k] === undefined)
  if (!missing) return own as VideoSettings
  const legacy = stored ? {} : await legacyValues(library, id)
  const next = { ...defaults, ...legacy, ...own } as VideoSettings
  await writeSidecar(library, id, SIDECAR, StoredSchema, { workspace: 1, video: next })
  return next
}

/** A recording's settings: its own values, filled from the workspace defaults the first time it is read. */
export function videoSettings(library: Library, id: string): Promise<VideoSettings> {
  return serial(`${library.dataDir}:${id}`, () => load(library, id))
}

/** Override some of one recording's settings; the rest keep their values. Returns the recording's settings. */
export function setVideoSettings(library: Library, id: string, patch: Partial<VideoSettings>): Promise<VideoSettings> {
  return serial(`${library.dataDir}:${id}`, async () => {
    if (!(await library.exists(id))) throw new Error(`no recording ${id}`)
    const change = pick(patch as Record<string, unknown>)
    const next = { ...(await load(library, id)), ...change } as VideoSettings
    await writeSidecar(library, id, SIDECAR, StoredSchema, { workspace: 1, video: next })
    return next
  })
}

/** Give a saved recording its settings now (the workspace's `saved` listener); a recording that has them is left alone. */
export async function applyDefaults(library: Library, id: string): Promise<void> {
  await videoSettings(library, id)
}

/** The seam for the effects feature: whether the noise filter is on for this recording (its value, else the default). */
export async function recordingNoiseFilter(library: Library, id: string): Promise<boolean> {
  return (await videoSettings(library, id)).noiseFilter
}

/** Whether the recording may be used as a clip in another recording's stitch. */
export async function stitchAllowed(library: Library, id: string): Promise<boolean> {
  return (await videoSettings(library, id)).stitch
}

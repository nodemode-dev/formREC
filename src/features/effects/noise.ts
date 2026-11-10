/**
 * The noise filter's server side (R1-28, R2-15). Two things are stored:
 * - the workspace default for the player's Noise filter, in the effects feature's own settings,
 *   <data>/effects/noise.json `playerNoiseFilterDefault` (the name the workspace feature reads when it lists defaults);
 * - each recording's own choice, `noiseFilter` in its effects.json (true, false, or absent to follow the default).
 * `noiseFilterFor` is the one answer the player, the share pages and the export dialog all use.
 * Routes (behind the run's token, mounted by index.ts):
 *   GET /api/effects/-/noise              { stored, settings: { playerNoiseFilterDefault } }
 *   PUT /api/effects/-/noise              { playerNoiseFilterDefault: boolean } -> the same
 *   GET /api/effects/:id/noise-filter     { recordingId, enabled, setting: boolean | null, default }
 *   PUT /api/effects/:id/noise-filter     { enabled: boolean | null } (null follows the default) -> the same
 */
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { readFeatureJson, readSidecar, writeFeatureJson } from '../store.js'
import { EffectsSchema } from './schema.js'

const FEATURE_ID = 'effects'

export const NoiseSettingsSchema = z.object({
  effects: z.literal(1),
  /** The Noise filter a recording gets when it has not chosen: on or off for the player and share pages. */
  playerNoiseFilterDefault: z.boolean(),
  updatedAt: z.string(),
}).strict()
export type NoiseSettings = z.infer<typeof NoiseSettingsSchema>

export const NoiseSettingsPatchSchema = z.object({ playerNoiseFilterDefault: z.boolean() }).strict()
export const NoiseFilterBodySchema = z.object({ enabled: z.boolean().nullable() }).strict()

/** Off until someone turns it on: a recording plays as it was recorded unless the person asked for the filter. */
export const NOISE_DEFAULT = false

export async function readNoiseSettings(dataDir: string): Promise<{ stored: boolean; settings: NoiseSettings }> {
  const stored = await readFeatureJson(dataDir, FEATURE_ID, 'noise', NoiseSettingsSchema).catch(() => undefined)
  return { stored: Boolean(stored), settings: stored ?? { effects: 1, playerNoiseFilterDefault: NOISE_DEFAULT, updatedAt: new Date(0).toISOString() } }
}

export async function changeNoiseSettings(dataDir: string, patch: z.infer<typeof NoiseSettingsPatchSchema>, now: Date): Promise<NoiseSettings> {
  return writeFeatureJson(dataDir, FEATURE_ID, 'noise', NoiseSettingsSchema, { effects: 1, playerNoiseFilterDefault: patch.playerNoiseFilterDefault, updatedAt: now.toISOString() })
}

export interface NoiseFilterState { recordingId: string; enabled: boolean; setting: boolean | null; default: boolean }

/**
 * Whether the recording plays through the noise filter: its own setting, else the workspace default. Never throws for a
 * missing or unreadable effects.json (the default applies), so a share page cannot fail because of it.
 */
export async function noiseFilterFor(library: Library, dataDir: string, recordingId: string): Promise<NoiseFilterState> {
  const fx = await readSidecar(library, recordingId, FEATURE_ID, EffectsSchema).catch(() => undefined)
  const fallback = (await readNoiseSettings(dataDir)).settings.playerNoiseFilterDefault
  const setting = fx?.noiseFilter ?? null
  return { recordingId, enabled: setting ?? fallback, setting, default: fallback }
}

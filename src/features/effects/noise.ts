/**
 * The noise filter's server side (R1-28, R2-15). The workspace owns the filter's value and its default: a recording's
 * own value is `noiseFilter` in its per-video settings (workspace/video-settings.ts, <recording>/workspace.json) and
 * the default a new recording starts with is the policy's recordingDefaults.noiseFilter. Nothing about the filter is
 * kept by the effects feature; this file is the routes and the one answer the player, the share pages (on the LAN and
 * on a relay, which gets workspace.json with the recording) and the export dialog all use.
 * Builds that kept it here (effects.json `noiseFilter`, <data>/effects/noise.json `playerNoiseFilterDefault`) are moved
 * to the workspace once, when the app starts (`migrateNoise`); a recording imported later with the old field is read
 * once by video-settings.ts.
 * Routes (behind the run's token, mounted by index.ts):
 *   GET /api/effects/-/noise              { stored, settings: { playerNoiseFilterDefault } }   the workspace default
 *   PUT /api/effects/-/noise              { playerNoiseFilterDefault: boolean } -> the same
 *   GET /api/effects/:id/noise-filter     { recordingId, enabled, setting: boolean, default }
 *   PUT /api/effects/:id/noise-filter     { enabled: boolean | null } (null sets the workspace default now) -> the same
 */
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { featureDir, readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import { recordingDefault, setVideoSettings, videoSettings } from '../workspace/video-settings.js'
import { setPolicy } from '../workspace/policy.js'
import { EffectsSchema } from './schema.js'

const FEATURE_ID = 'effects'

/** The settings file of builds before the workspace owned the default; read once by `migrateNoise`. */
const LegacySettingsSchema = z.object({ effects: z.literal(1), playerNoiseFilterDefault: z.boolean(), updatedAt: z.string() }).strict()
const MigratedSchema = z.object({ effects: z.literal(1), at: z.string() }).strict()

export const NoiseSettingsPatchSchema = z.object({ playerNoiseFilterDefault: z.boolean() }).strict()
export const NoiseFilterBodySchema = z.object({ enabled: z.boolean().nullable() }).strict()

export interface NoiseSettings { playerNoiseFilterDefault: boolean }

/** Whether the workspace policy holds a saved value for the default (else it is the built-in off). */
async function defaultStored(dataDir: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(path.join(dataDir, 'workspace', 'policy.json'), 'utf8')) as { recordingDefaults?: { noiseFilter?: unknown } }
    return typeof raw.recordingDefaults?.noiseFilter === 'boolean'
  } catch {
    return false
  }
}

export async function readNoiseSettings(dataDir: string): Promise<{ stored: boolean; settings: NoiseSettings }> {
  return { stored: await defaultStored(dataDir), settings: { playerNoiseFilterDefault: await recordingDefault(dataDir, 'noiseFilter') } }
}

export async function changeNoiseSettings(dataDir: string, patch: z.infer<typeof NoiseSettingsPatchSchema>): Promise<NoiseSettings> {
  const { policy } = await setPolicy(dataDir, { recordingDefaults: { noiseFilter: patch.playerNoiseFilterDefault } })
  return { playerNoiseFilterDefault: policy.recordingDefaults.noiseFilter }
}

export interface NoiseFilterState { recordingId: string; enabled: boolean; setting: boolean; default: boolean }

/**
 * Whether the recording plays through the noise filter: the value in its per-video settings, which took the workspace
 * default when the recording was saved. Never throws (the default applies), so a share page cannot fail because of it.
 */
export async function noiseFilterFor(library: Library, dataDir: string, recordingId: string): Promise<NoiseFilterState> {
  const fallback = await recordingDefault(dataDir, 'noiseFilter')
  const own = await videoSettings(library, recordingId).then((v) => v.noiseFilter, () => fallback)
  return { recordingId, enabled: own, setting: own, default: fallback }
}

/** Set one recording's Noise filter: true or false, or null for the workspace default as it is now. */
export async function setNoiseFilter(library: Library, dataDir: string, recordingId: string, enabled: boolean | null): Promise<NoiseFilterState> {
  await setVideoSettings(library, recordingId, { noiseFilter: enabled ?? (await recordingDefault(dataDir, 'noiseFilter')) })
  return noiseFilterFor(library, dataDir, recordingId)
}

/**
 * Move what earlier builds kept in the effects feature to the workspace, once (a marker file says it was done): the
 * default from <data>/effects/noise.json into the policy, then each recording's effects.json `noiseFilter` into its
 * per-video settings, leaving the field out of effects.json. Without a marker a second start would copy a stale value.
 */
export async function migrateNoise(library: Library, dataDir: string, now: Date): Promise<void> {
  if (await readFeatureJson(dataDir, FEATURE_ID, 'noise-migrated', MigratedSchema).catch(() => undefined)) return
  const old = await readFeatureJson(dataDir, FEATURE_ID, 'noise', LegacySettingsSchema).catch(() => undefined)
  if (old) {
    await setPolicy(dataDir, { recordingDefaults: { noiseFilter: old.playerNoiseFilterDefault } })
    await rm(path.join(await featureDir(dataDir, FEATURE_ID), 'noise.json'), { force: true })
  }
  for (const rec of await library.list()) {
    const fx = await readSidecar(library, rec.id, FEATURE_ID, EffectsSchema).catch(() => undefined)
    if (fx?.noiseFilter === undefined) continue
    await setVideoSettings(library, rec.id, { noiseFilter: fx.noiseFilter })
    const { noiseFilter: _moved, ...rest } = fx
    await writeSidecar(library, rec.id, FEATURE_ID, EffectsSchema, rest)
  }
  await writeFeatureJson(dataDir, FEATURE_ID, 'noise-migrated', MigratedSchema, { effects: 1, at: now.toISOString() })
}

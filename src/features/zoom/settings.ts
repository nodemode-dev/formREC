/**
 * What the zoom feature keeps in <data>/zoom/ (private, atomic): settings.json (the connection's shape, the auto-import
 * switch, the last check and the last error; nothing secret), secrets.json (the client secret and the tokens Zoom gave;
 * write-only, never sent to the client), imported.json (which Zoom recordings were imported, so none imports twice).
 * Per recording the meeting it came from is in <data>/recordings/<id>/zoom.json.
 */
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { outgoingUrl } from '../integrations/connections.js'

export const FEATURE_ID = 'zoom'

const Url = z.string().max(2000).refine(outgoingUrl, 'must be an https link (http only to this computer)')

export const SettingsSchema = z.object({
  /** s2s: a Server-to-Server OAuth app (account id, client id, client secret). oauth: a General app, authorization code with PKCE through a loopback redirect. */
  method: z.enum(['s2s', 'oauth']).default('s2s'),
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  clientId: z.string().min(1).max(300).optional(),
  /** Whose recordings: a user id or email (`me` for a General app; a Server-to-Server app names the user). */
  userId: z.string().min(1).max(320).default('me'),
  /** user: GET /users/{userId}/recordings. account: GET /accounts/{accountId}/recordings (the Master API, for master accounts). */
  scope: z.enum(['user', 'account']).default('user'),
  autoImport: z.boolean().default(false),
  /** How often the timer checks for new recordings while the app runs, in minutes. */
  pollMinutes: z.number().int().min(1).max(1440).default(15),
  connectedAt: z.string().optional(),
  lastCheck: z.string().optional(),
  lastError: z.object({ at: z.string(), message: z.string().max(1000) }).optional(),
  /** Where Zoom is (tests point these at a local fake; the real values are Zoom's: https://zoom.us and https://api.zoom.us/v2). */
  endpoints: z.object({ oauth: Url.optional(), api: Url.optional() }).default({}),
})
export type Settings = z.infer<typeof SettingsSchema>
export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({})

/** No defaults here: a field left out of a patch must stay as it is (a default inside optional() would overwrite it). */
export const SettingsPatchSchema = z.object({
  method: z.enum(['s2s', 'oauth']).optional(),
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  clientId: z.string().min(1).max(300).optional(),
  userId: z.string().min(1).max(320).optional(),
  scope: z.enum(['user', 'account']).optional(),
  autoImport: z.boolean().optional(),
  pollMinutes: z.number().int().min(1).max(1440).optional(),
  endpoints: z.object({ oauth: Url.optional(), api: Url.optional() }).optional(),
  /** Write-only: stored, never returned. */
  clientSecret: z.string().min(1).max(400).optional(),
}).strict()
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>

export const SecretsSchema = z.object({
  clientSecret: z.string().max(400).optional(),
  access: z.string().max(8000).optional(),
  refresh: z.string().max(8000).optional(),
  expiresAt: z.number().optional(),
})
export type Secrets = z.infer<typeof SecretsSchema>

export const ImportedSchema = z.object({
  items: z.record(z.string().max(300), z.object({ recordingId: z.string().max(200), importedAt: z.string(), topic: z.string().max(300) })).default({}),
})
export type Imported = z.infer<typeof ImportedSchema>

async function read<T>(dataDir: string, name: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
  try {
    return (await readFeatureJson(dataDir, FEATURE_ID, name, schema)) ?? fallback
  } catch {
    return fallback
  }
}

/** One writer at a time per file inside this process. */
const queues = new Map<string, Promise<unknown>>()
function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work)
  queues.set(key, run.catch(() => undefined))
  return run
}

export const readSettings = (dataDir: string): Promise<Settings> => read(dataDir, 'settings', SettingsSchema, DEFAULT_SETTINGS)
export const readSecrets = (dataDir: string): Promise<Secrets> => read(dataDir, 'secrets', SecretsSchema, {})
export const readImported = (dataDir: string): Promise<Imported> => read(dataDir, 'imported', ImportedSchema, { items: {} })

export function updateSettings(dataDir: string, change: (s: Settings) => Settings): Promise<Settings> {
  return serial(`${dataDir}:settings`, async () => writeFeatureJson(dataDir, FEATURE_ID, 'settings', SettingsSchema, SettingsSchema.parse(change(await readSettings(dataDir)))))
}

export function updateSecrets(dataDir: string, change: (s: Secrets) => Secrets): Promise<Secrets> {
  return serial(`${dataDir}:secrets`, async () => writeFeatureJson(dataDir, FEATURE_ID, 'secrets', SecretsSchema, change(await readSecrets(dataDir))))
}

export function updateImported(dataDir: string, change: (i: Imported) => Imported): Promise<Imported> {
  return serial(`${dataDir}:imported`, async () => writeFeatureJson(dataDir, FEATURE_ID, 'imported', ImportedSchema, change(await readImported(dataDir))))
}

/** Apply a patch from the client: the secret goes to secrets.json, a changed connection forgets the old tokens. */
export async function patchSettings(dataDir: string, patch: SettingsPatch): Promise<Settings> {
  const { clientSecret, ...rest } = SettingsPatchSchema.parse(patch)
  const before = await readSettings(dataDir)
  const next = await updateSettings(dataDir, (s) => ({
    ...s,
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
    ...(rest.autoImport === true && !s.lastCheck ? { lastCheck: new Date().toISOString() } : {}),
  }) as Settings)
  const moved = next.method !== before.method || next.clientId !== before.clientId || next.accountId !== before.accountId
  if (clientSecret !== undefined) await updateSecrets(dataDir, () => ({ clientSecret }))
  else if (moved) await updateSecrets(dataDir, () => ({}))
  if (clientSecret !== undefined || moved) return updateSettings(dataDir, (s) => ({ ...s, connectedAt: undefined }))
  return next
}

/** Forget the connection: the app's ids, the secret and every token. Imported recordings stay. */
export async function disconnect(dataDir: string): Promise<Settings> {
  await updateSecrets(dataDir, () => ({}))
  return updateSettings(dataDir, (s) => ({ ...DEFAULT_SETTINGS, endpoints: s.endpoints, pollMinutes: s.pollMinutes }))
}

export async function noteCheck(dataDir: string, at: string, error?: string): Promise<Settings> {
  return updateSettings(dataDir, (s) => ({
    ...s,
    ...(error ? { lastError: { at, message: error.slice(0, 1000) } } : { lastCheck: at, lastError: undefined }),
  }))
}

/** The settings as the client may see them: whether a secret and tokens exist, never their values. */
export async function publicState(dataDir: string) {
  const [settings, secrets, imported] = await Promise.all([readSettings(dataDir), readSecrets(dataDir), readImported(dataDir)])
  return {
    ...settings,
    hasSecret: Boolean(secrets.clientSecret),
    connected: Boolean(settings.connectedAt),
    imported: Object.keys(imported.items).length,
  }
}

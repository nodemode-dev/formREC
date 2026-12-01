/**
 * What the meetings feature keeps in <data>/meetings/ (private, atomic): settings.json (auto-record rule, consent,
 * notetaker, recap), accounts.json (the owner's own OAuth client for Google and Microsoft and the tokens FormRec was
 * given; never sent to the client in full) and runs.json (the notetaker's recent runs). Per recording the meeting that
 * made it is in <data>/recordings/<id>/meetings.json.
 */
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { outgoingUrl } from '../integrations/connections.js'

export const FEATURE_ID = 'meetings'

export const RULES = ['all', 'internal', 'internal-no-1on1', 'manual'] as const
export type Rule = (typeof RULES)[number]

/** The name the notetaker joins with. Loom's bot says it is a recorder in its name; so does this one. */
export const NOTETAKER_NAME = 'FormREC Notetaker (recording)'

export const DEFAULT_CONSENT_MESSAGE =
  'Heads up: this meeting is being recorded by FormREC on {owner}\'s computer, with audio and a transcript. If you do not want to be recorded, please say so or leave the meeting.'

const Url = z.string().max(2000).refine(outgoingUrl, 'must be an https link (http only to this computer)')

export const SettingsSchema = z.object({
  /** Which meetings are marked to record: all, only those whose attendees all share the owner's domains, the same without one-to-ones, or none unless toggled. */
  rule: z.enum(RULES).default('manual'),
  /** The owner's own email domains, besides those found from the connected accounts. */
  internalDomains: z.array(z.string().toLowerCase().max(253)).max(20).default([]),
  /** Per meeting: the person's own choice beats the rule. Pruned to the newest 500. */
  overrides: z.record(z.string().regex(/^m-[a-f0-9]{16}$/), z.boolean()).default({}),
  consent: z.object({
    /** Show the consent step before FormRec records a call on this computer. The Recording indicator is always on. */
    notice: z.boolean().default(true),
    message: z.string().min(1).max(1000).default(DEFAULT_CONSENT_MESSAGE),
    /** The notetaker posts the message in the meeting chat when the product lets it. */
    postInChat: z.boolean().default(true),
  }).default({ notice: true, message: DEFAULT_CONSENT_MESSAGE, postInChat: true }),
  notetaker: z.object({
    /** Join marked meetings by itself when they start (otherwise only "Send FormRec Notetaker" and pasted links join). */
    auto: z.boolean().default(false),
    headless: z.boolean().default(true),
    name: z.string().min(1).max(80).default(NOTETAKER_NAME),
    /** How long it waits in a lobby for the host, in minutes. */
    admitMinutes: z.number().int().min(1).max(60).default(10),
    /** It leaves when it has been alone this long, in seconds. */
    aloneSeconds: z.number().int().min(5).max(900).default(60),
    /** The longest it stays, in minutes. */
    maxMinutes: z.number().int().min(5).max(720).default(240),
  }).default({ auto: false, headless: true, name: NOTETAKER_NAME, admitMinutes: 10, aloneSeconds: 60, maxMinutes: 240 }),
  recap: z.object({
    /** Make the AI recap (summary, action items, highlights) when a meeting recording is saved. */
    make: z.boolean().default(true),
    /** Email the recap to the attendees (needs mail set up; the owner is asked first unless this is on). */
    email: z.boolean().default(false),
  }).default({ make: true, email: false }),
  /** Where the connected accounts' APIs are (tests point these at a local fake; real values are the vendors'). */
  endpoints: z.object({
    google: z.object({ authorize: Url, token: Url, api: Url }).partial().optional(),
    microsoft: z.object({ authorize: Url, token: Url, api: Url }).partial().optional(),
  }).default({}),
})
export type Settings = z.infer<typeof SettingsSchema>
export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({})

export const SettingsPatchSchema = z.object({
  rule: z.enum(RULES).optional(),
  internalDomains: z.array(z.string().toLowerCase().regex(/^[a-z0-9.-]{1,253}$/)).max(20).optional(),
  consent: SettingsSchema.shape.consent.unwrap().partial().optional(),
  notetaker: SettingsSchema.shape.notetaker.unwrap().partial().optional(),
  recap: SettingsSchema.shape.recap.unwrap().partial().optional(),
  endpoints: SettingsSchema.shape.endpoints.unwrap().optional(),
}).strict()
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>

export async function readSettings(dataDir: string): Promise<Settings> {
  try {
    return (await readFeatureJson(dataDir, FEATURE_ID, 'settings', SettingsSchema)) ?? DEFAULT_SETTINGS
  } catch {
    return DEFAULT_SETTINGS
  }
}

/** One writer at a time inside this process. */
let queue: Promise<unknown> = Promise.resolve()

export function updateSettings(dataDir: string, change: (s: Settings) => Settings): Promise<Settings> {
  const run = queue.then(async () => {
    const next = SettingsSchema.parse(change(await readSettings(dataDir)))
    const keys = Object.keys(next.overrides)
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete next.overrides[k]
    return writeFeatureJson(dataDir, FEATURE_ID, 'settings', SettingsSchema, next)
  })
  queue = run.catch(() => undefined)
  return run
}

export function patchSettings(dataDir: string, patch: SettingsPatch): Promise<Settings> {
  const p = SettingsPatchSchema.parse(patch)
  return updateSettings(dataDir, (s) => ({
    ...s,
    rule: p.rule ?? s.rule,
    internalDomains: p.internalDomains ?? s.internalDomains,
    consent: { ...s.consent, ...p.consent },
    notetaker: { ...s.notetaker, ...p.notetaker },
    recap: { ...s.recap, ...p.recap },
    endpoints: p.endpoints ?? s.endpoints,
  }))
}

export function setOverride(dataDir: string, meetingId: string, record: boolean | null): Promise<Settings> {
  return updateSettings(dataDir, (s) => {
    const overrides = { ...s.overrides }
    delete overrides[meetingId]
    if (record !== null) overrides[meetingId] = record
    return { ...s, overrides }
  })
}

// --- accounts ---

export const PROVIDERS = ['google', 'microsoft'] as const
export type Provider = (typeof PROVIDERS)[number]

export const AccountSchema = z.object({
  clientId: z.string().min(1).max(300),
  /** Google asks desktop apps to send their client secret even though it cannot be kept secret; Microsoft public clients send none. */
  clientSecret: z.string().max(400).optional(),
  /** Microsoft: common, organizations, consumers or a tenant id. */
  tenant: z.string().regex(/^[A-Za-z0-9.-]{1,80}$/).default('common'),
  tokens: z.object({
    access: z.string().max(8000),
    refresh: z.string().max(8000).optional(),
    expiresAt: z.number(),
    scope: z.string().max(1000).optional(),
  }).optional(),
  /** The account's own address, when the provider gave it (calendar attendee marked self, or the organizer). */
  email: z.string().max(320).optional(),
  connectedAt: z.string().optional(),
})
export type Account = z.infer<typeof AccountSchema>

export const AccountsSchema = z.object({
  google: AccountSchema.optional(),
  microsoft: AccountSchema.optional(),
})
export type Accounts = z.infer<typeof AccountsSchema>

export async function readAccounts(dataDir: string): Promise<Accounts> {
  try {
    return (await readFeatureJson(dataDir, FEATURE_ID, 'accounts', AccountsSchema)) ?? {}
  } catch {
    return {}
  }
}

let accountQueue: Promise<unknown> = Promise.resolve()

export function updateAccounts(dataDir: string, change: (a: Accounts) => Accounts): Promise<Accounts> {
  const run = accountQueue.then(async () => writeFeatureJson(dataDir, FEATURE_ID, 'accounts', AccountsSchema, change(await readAccounts(dataDir))))
  accountQueue = run.catch(() => undefined)
  return run
}

/** The accounts as the client may see them: whether each is set up and connected, never a secret or a token. */
export function publicAccounts(a: Accounts) {
  return Object.fromEntries(PROVIDERS.map((p) => {
    const x = a[p]
    return [p, { configured: Boolean(x), connected: Boolean(x?.tokens), clientId: x?.clientId ?? '', hasSecret: Boolean(x?.clientSecret), tenant: x?.tenant ?? 'common', email: x?.email, connectedAt: x?.connectedAt }]
  })) as Record<Provider, { configured: boolean; connected: boolean; clientId: string; hasSecret: boolean; tenant: string; email?: string; connectedAt?: string }>
}

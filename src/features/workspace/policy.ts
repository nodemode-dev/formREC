/**
 * The library's policies and branding: what the share listener (src/features/share) reads before it makes or serves a
 * link, and what the retention sweep applies. Stored in <data>/workspace/policy.json and branding.json, both private.
 *
 * For the share agent: `policy(dataDir)` and `branding(dataDir)` always return a complete, valid value (the defaults
 * when nothing was saved, or when the file is unreadable), so a listener never fails open on a missing file. The
 * decision helpers (`mayCreateLink`, `clampExpiry`, `gatedEmailAllowed`) hold the rules in one place; see
 * docs/parity/workspace.md for how each field maps to a Loom setting.
 */
import { readFeatureJson, writeFeatureJson } from '../store.js'

import { z } from 'zod'

export const FEATURE_ID = 'workspace'

/** A share's audience, from narrowest to widest ('workspace': any signed-in person of the workspace). */
export const PRIVACY = ['private', 'people', 'workspace', 'network'] as const
export type Privacy = (typeof PRIVACY)[number]
/** What link previews show; see PolicySchema.previews. */
export const PREVIEWS = ['off', 'public', 'all'] as const

const GROUP_ID = /^[a-z0-9][a-z0-9-]{0,40}$/
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const FOLDER_ID = /^[a-z0-9][a-z0-9-]{0,80}$/

export const RetentionRuleSchema = z.object({
  /** keep: never act; archive: mark archived (the recording stays); trash: move to the library's trash (restorable). */
  action: z.enum(['keep', 'archive', 'trash']),
  /** Counted from the recording's creation date, like Loom's rules. */
  days: z.number().int().min(1).max(36_500),
})
export type RetentionRule = z.infer<typeof RetentionRuleSchema>

/**
 * Every per-video setting and the workspace default a new recording starts with (Loom's Settings tab: Enhancement and
 * Audience). The one list: video-settings.ts keeps each recording's values under these names, and every feature reads
 * a default only through recordingDefault() there.
 */
export const RecordingDefaultsSchema = z.object({
  /** Viewers may comment. */
  comments: z.boolean().default(true),
  /** Viewers may react with emoji. */
  reactions: z.boolean().default(true),
  /** Viewers may answer with a recorded reply. */
  replies: z.boolean().default(true),
  /** The owner is told of new comments (and by email when integrations has mail). */
  notifyComments: z.boolean().default(true),
  /** A transcript is made for the recording (automatically, when the transcripts feature is set to). */
  transcript: z.boolean().default(true),
  /** Viewers see the transcript on share pages (off: hidden from viewers; captions stay). */
  transcriptShown: z.boolean().default(true),
  /** Viewers see how many have watched (Loom's "show analytics to viewer"). */
  viewCounts: z.boolean().default(false),
  /** Share pages use the workspace branding. */
  brandedPlayer: z.boolean().default(true),
  /** The recommended playback speed of a share. */
  speed: z.number().min(0.5).max(2.5).default(1),
  /** Share pages offer the video for download (the policy's downloads switch still wins). */
  download: z.boolean().default(false),
  /** Link previews may use the animated GIF thumbnail. */
  gifThumbnail: z.boolean().default(true),
  /** The recording may be used as a clip in another recording's stitch. */
  stitch: z.boolean().default(true),
  /** The noise filter is on for the recording (built by the effects feature; it reads this default through video-settings.ts). */
  noiseFilter: z.boolean().default(false),
  /** Share pages draw the keys pressed on screen (keycast); the layer is the keycast feature's, the switch is the workspace's. */
  keycast: z.boolean().default(false),
})
export type RecordingDefaults = z.infer<typeof RecordingDefaultsSchema>

export const PolicySchema = z.object({
  /** Who may make an on-network link: anyone using this library, only the owner, people in the named groups, or nobody. */
  networkLinks: z.enum(['anyone', 'owner', 'groups', 'nobody']).default('anyone'),
  networkLinkGroups: z.array(z.string().regex(GROUP_ID)).max(50).default([]),
  /** The privacy a new share starts with (each share may change its own, within these rules). */
  defaultPrivacy: z.enum(PRIVACY).default('private'),
  /**
   * Who an email-gated ("people") share opens for: only the people this library knows, or also any address on the
   * allowed domains (Loom's "users with your email domains").
   */
  gatedAccess: z.enum(['people', 'domains']).default('people'),
  allowedDomains: z.array(z.string().toLowerCase().regex(DOMAIN)).max(50).default([]),
  /**
   * Domain join (R4-24): what a signed-in person on an allowed domain gets when they ask to join: 'off' nothing,
   * 'approval' a request an admin approves, 'instant' access as a creator at once.
   */
  domainJoin: z.enum(['off', 'approval', 'instant']).default('off'),
  /** Link expiry: the default for a new link and the longest any link may have (null: no default / no maximum). */
  linkExpiryDefaultDays: z.number().int().min(1).max(3650).nullable().default(null),
  linkExpiryMaxDays: z.number().int().min(1).max(3650).nullable().default(null),
  /** Whether share pages offer the video and transcript for download (Loom's workspace "disable downloads"). */
  downloads: z.boolean().default(true),
  /** Every new link must carry a passcode of at least passcodeMinLength characters. */
  requirePasscode: z.boolean().default(false),
  passcodeMinLength: z.number().int().min(4).max(64).default(6),
  /** Viewers of a share page must give an email before they comment or react (Loom's sign-in requirement). */
  commentsNeedEmail: z.boolean().default(true),
  /**
   * Link previews, the one switch for every preview FormRec makes (R3-24, R4-36): 'public' shows the poster, title and
   * summary of link-only shares (share pages' Open Graph and oEmbed, integrations' messages and unfurls) and the title
   * only for protected ones; 'all' also previews password and people shares; 'off' gives the title and link only.
   */
  previews: z.enum(PREVIEWS).default('public'),
  /** Retention: the library-wide rule, and per-folder rules (the library feature's folder ids) that override it. */
  retention: z.object({
    library: RetentionRuleSchema.nullable().default(null),
    folders: z.record(z.string().regex(FOLDER_ID), RetentionRuleSchema).default({}),
  }).default({ library: null, folders: {} }),
  /** Storage limits for this library (null: none). The meter warns at 90 percent and when over. */
  limits: z.object({
    maxBytes: z.number().int().min(1).nullable().default(null),
    maxRecordings: z.number().int().min(1).nullable().default(null),
    maxDurationMinutes: z.number().int().min(1).nullable().default(null),
  }).default({ maxBytes: null, maxRecordings: null, maxDurationMinutes: null }),
  /** Whether the meetings feature may send FormRec Notetaker into meetings (Loom lets admins turn its bot off). */
  notetaker: z.boolean().default(true),
  /** Per-recording defaults for new recordings (Loom's video settings, defaults apply to new videos only). */
  recordingDefaults: RecordingDefaultsSchema.default(RecordingDefaultsSchema.parse({})),
})
export type Policy = z.infer<typeof PolicySchema>

/** A partial change; nested objects merge one level down. */
export const PolicyPatchSchema = z.object({
  networkLinks: PolicySchema.shape.networkLinks.unwrap().optional(),
  networkLinkGroups: z.array(z.string().regex(GROUP_ID)).max(50).optional(),
  defaultPrivacy: z.enum(PRIVACY).optional(),
  gatedAccess: z.enum(['people', 'domains']).optional(),
  allowedDomains: z.array(z.string().toLowerCase().regex(DOMAIN)).max(50).optional(),
  domainJoin: z.enum(['off', 'approval', 'instant']).optional(),
  linkExpiryDefaultDays: z.number().int().min(1).max(3650).nullable().optional(),
  linkExpiryMaxDays: z.number().int().min(1).max(3650).nullable().optional(),
  downloads: z.boolean().optional(),
  requirePasscode: z.boolean().optional(),
  passcodeMinLength: z.number().int().min(4).max(64).optional(),
  commentsNeedEmail: z.boolean().optional(),
  previews: z.enum(PREVIEWS).optional(),
  notetaker: z.boolean().optional(),
  retention: z.object({
    library: RetentionRuleSchema.nullable().optional(),
    folders: z.record(z.string().regex(FOLDER_ID), RetentionRuleSchema.nullable()).optional(),
  }).optional(),
  limits: z.object({
    maxBytes: z.number().int().min(1).nullable().optional(),
    maxRecordings: z.number().int().min(1).nullable().optional(),
    maxDurationMinutes: z.number().int().min(1).nullable().optional(),
  }).optional(),
  recordingDefaults: z.object({
    comments: z.boolean().optional(),
    reactions: z.boolean().optional(),
    replies: z.boolean().optional(),
    notifyComments: z.boolean().optional(),
    transcript: z.boolean().optional(),
    transcriptShown: z.boolean().optional(),
    viewCounts: z.boolean().optional(),
    brandedPlayer: z.boolean().optional(),
    speed: z.number().min(0.5).max(2.5).optional(),
    download: z.boolean().optional(),
    gifThumbnail: z.boolean().optional(),
    stitch: z.boolean().optional(),
    noiseFilter: z.boolean().optional(),
    keycast: z.boolean().optional(),
  }).strict().optional(),
}).strict()
export type PolicyPatch = z.infer<typeof PolicyPatchSchema>

export const DEFAULT_POLICY: Policy = PolicySchema.parse({})

const HEX = /^#[0-9a-f]{6}$/i

export const BrandingSchema = z.object({
  /** The accent for share pages' buttons and timeline (#rrggbb), or null for FormRec's own. */
  accent: z.string().regex(HEX).nullable().default(null),
  /** Whether a logo was uploaded (served at /api/workspace/logo; the file name is fixed: logo.png or logo.jpg). */
  logo: z.enum(['png', 'jpg']).nullable().default(null),
  /** A name shown beside the logo on share pages. */
  name: z.string().max(80).default(''),
  /** Hide "Made with FormRec" on share pages (Loom's "hide Made with Loom"). */
  hideFormrec: z.boolean().default(false),
  /** Show viewers a small "Record your own with FormRec" link (Loom's sign-up prompt); off by default. */
  promptViewers: z.boolean().default(false),
})
export type Branding = z.infer<typeof BrandingSchema>
export const BrandingPatchSchema = BrandingSchema.partial().omit({ logo: true }).strict()
export const DEFAULT_BRANDING: Branding = BrandingSchema.parse({})

/** The library's policy now: always complete, the defaults when none was saved or the file cannot be read. */
export async function policy(dataDir: string): Promise<Policy> {
  try {
    return (await readFeatureJson(dataDir, FEATURE_ID, 'policy', PolicySchema)) ?? DEFAULT_POLICY
  } catch {
    return DEFAULT_POLICY
  }
}

/** Merge a change into the saved policy and save it. Returns the new policy and the names of the fields that changed. */
export async function setPolicy(dataDir: string, patch: PolicyPatch): Promise<{ policy: Policy; changed: string[] }> {
  const change = PolicyPatchSchema.parse(patch)
  const before = await policy(dataDir)
  const folders = { ...before.retention.folders }
  for (const [id, rule] of Object.entries(change.retention?.folders ?? {})) {
    if (rule === null) delete folders[id]
    else folders[id] = rule
  }
  const next = PolicySchema.parse({
    ...before,
    ...change,
    retention: {
      library: change.retention?.library === undefined ? before.retention.library : change.retention.library,
      folders,
    },
    limits: { ...before.limits, ...change.limits },
    recordingDefaults: { ...before.recordingDefaults, ...change.recordingDefaults },
  })
  if (next.linkExpiryDefaultDays !== null && next.linkExpiryMaxDays !== null && next.linkExpiryDefaultDays > next.linkExpiryMaxDays) {
    throw new z.ZodError([{ code: 'custom', path: ['linkExpiryDefaultDays'], message: 'the default expiry is longer than the maximum', input: next.linkExpiryDefaultDays }])
  }
  await writeFeatureJson(dataDir, FEATURE_ID, 'policy', PolicySchema, next)
  const changed = Object.keys(next).filter((k) => JSON.stringify(next[k as keyof Policy]) !== JSON.stringify(before[k as keyof Policy]))
  return { policy: next, changed }
}

export async function branding(dataDir: string): Promise<Branding> {
  try {
    return (await readFeatureJson(dataDir, FEATURE_ID, 'branding', BrandingSchema)) ?? DEFAULT_BRANDING
  } catch {
    return DEFAULT_BRANDING
  }
}

export async function setBranding(dataDir: string, patch: Partial<Branding>): Promise<Branding> {
  const next = BrandingSchema.parse({ ...(await branding(dataDir)), ...patch })
  return writeFeatureJson(dataDir, FEATURE_ID, 'branding', BrandingSchema, next)
}

/** Who is asking for a link: the owner (the person at this computer), an agent over MCP, or a person in some groups. */
export interface LinkActor {
  kind: 'owner' | 'agent' | 'person'
  groups?: readonly string[]
}

/** Whether actor may make a link with this privacy, and why not. Only 'network' links are restricted by networkLinks. */
export function mayCreateLink(p: Policy, privacy: Privacy, actor: LinkActor): { ok: true } | { ok: false; reason: string } {
  if (privacy !== 'network') return { ok: true }
  switch (p.networkLinks) {
    case 'anyone': return { ok: true }
    case 'nobody': return { ok: false, reason: 'network links are turned off for this library (Settings, Policies)' }
    case 'owner': return actor.kind === 'owner' ? { ok: true } : { ok: false, reason: 'only the library owner may make network links' }
    case 'groups':
      if (actor.kind === 'owner') return { ok: true }
      return (actor.groups ?? []).some((g) => p.networkLinkGroups.includes(g))
        ? { ok: true }
        : { ok: false, reason: 'network links are limited to some groups (Settings, Policies)' }
  }
}

/**
 * The expiry a new link gets, in days from now (null: never): the asked number, or the default, never past the
 * maximum. A link asked to never expire gets the maximum when there is one.
 */
export function clampExpiry(p: Policy, askedDays: number | null | undefined): number | null {
  const wanted = askedDays === undefined ? p.linkExpiryDefaultDays : askedDays
  if (p.linkExpiryMaxDays === null) return wanted
  if (wanted === null) return p.linkExpiryMaxDays
  return Math.min(wanted, p.linkExpiryMaxDays)
}

/** Whether a passcode satisfies the policy (undefined: none given). */
export function passcodeAllowed(p: Policy, passcode: string | undefined): { ok: true } | { ok: false; reason: string } {
  if (!p.requirePasscode) return { ok: true }
  if (!passcode) return { ok: false, reason: 'this library requires a passcode on every link' }
  if (passcode.length < p.passcodeMinLength) return { ok: false, reason: `passcodes need at least ${p.passcodeMinLength} characters` }
  return { ok: true }
}

/**
 * Whether an email may open a people-gated share: an address of someone the library knows (`known`), or, when
 * gatedAccess is 'domains', any address on an allowed domain. Case-insensitive.
 */
export function gatedEmailAllowed(p: Policy, email: string, known: (email: string) => boolean): boolean {
  const address = email.trim().toLowerCase()
  const at = address.lastIndexOf('@')
  if (at < 1 || at === address.length - 1) return false
  if (known(address)) return true
  return p.gatedAccess === 'domains' && p.allowedDomains.includes(address.slice(at + 1))
}

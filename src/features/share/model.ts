/**
 * The share feature's formats.
 * - Per recording, <data>/recordings/<id>/share.json: the recording's one share link (Loom gives a video one link too)
 *   and its settings: who may watch (privacy), the password's scrypt hash, the people and email domains allowed, the
 *   expiry, the email gate, downloads, view counts, the recommended speed, listing on this network, branding overrides.
 * - Per feature, <data>/share/settings.json: the defaults new shares start from, the branding, the network listener
 *   (on or off, its port), the profile's policy (who may make link-only shares, downloads, private previews, the email
 *   domains that count as "private"), the address the person hosts exported pages at, and copy-link-after-saving.
 * - Per feature, <data>/share/index.json: shareId to recording id, so the listener finds a share without a scan.
 * - Per recording, share-events.jsonl: view events from the share page, one JSON object per line, append only.
 */
import { z } from 'zod'

export const SHARE_ID = /^[A-Za-z0-9_-]{22}$/
export const PRIVACY = ['link', 'password', 'people'] as const
export const EMAIL_GATE = ['off', 'ask', 'require'] as const
export const SPEEDS = [0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5] as const
/** 8770 is the command line's server, 8771 the guest listener, 8772 the desktop app's server, 8774 the recorder SDK. */
export const DEFAULT_SHARE_PORT = 8773

const Email = z.string().trim().toLowerCase().max(254).regex(/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/, 'not an email address')
const Domain = z.string().trim().toLowerCase().max(253).regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/, 'not a domain')
const Colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour like #f97316')
const Speed = z.number().min(0.5).max(2.5)

export const BrandingSchema = z.object({
  /** The play button, progress and link colour on share pages; empty keeps FormRec's accent. */
  accent: z.union([Colour, z.literal('')]).default(''),
  /** The name shown beside the logo (a team or a person). */
  name: z.string().max(60).default(''),
  /** Drop "Made with FormRec" from share pages and embeds (R3-61). */
  hideBranding: z.boolean().default(false),
  /** Whether a logo has been uploaded (<data>/share/logo.png). */
  logo: z.boolean().default(false),
})
export type Branding = z.infer<typeof BrandingSchema>

export const DefaultsSchema = z.object({
  privacy: z.enum(PRIVACY).default('link'),
  requireEmail: z.enum(EMAIL_GATE).default('off'),
  download: z.boolean().default(false),
  showViews: z.boolean().default(true),
  speed: Speed.default(1),
  /** New links expire after this many days; 0 never. */
  expiryDays: z.number().int().min(0).max(3650).default(0),
  listed: z.boolean().default(false),
})

export const PolicySchema = z.object({
  /** Who may make shares anyone with the link can open: everyone (the person and agents), the person only, nobody. */
  linkPrivacy: z.enum(['everyone', 'person', 'nobody']).default('everyone'),
  /** Off: no share allows downloads, whatever the share says (R3-30). */
  downloads: z.boolean().default(true),
  /** On: link previews and oEmbed of protected shares show the title and thumbnail (R3-24, R4-36). */
  privatePreview: z.boolean().default(false),
  /** Email domains whose people count as allowed in every "people" share (R3-07, R4-32). */
  domains: z.array(Domain).max(20).default([]),
})

export const SettingsSchema = z.object({
  defaults: DefaultsSchema.default(DefaultsSchema.parse({})),
  branding: BrandingSchema.default(BrandingSchema.parse({})),
  listener: z.object({ enabled: z.boolean().default(false), port: z.number().int().min(0).max(65535).default(DEFAULT_SHARE_PORT) }).default({ enabled: false, port: DEFAULT_SHARE_PORT }),
  policy: PolicySchema.default(PolicySchema.parse({})),
  /** Where the person hosts exported pages, for example https://videos.example.com/ (R3-62); empty when unknown. */
  hostedAt: z.union([z.string().url().max(300).regex(/^https?:\/\//), z.literal('')]).default(''),
  /** Copy the share link to the clipboard when a recording is saved (R3-01). */
  autoCopy: z.boolean().default(false),
})
export type Settings = z.infer<typeof SettingsSchema>
export const defaultSettings = (): Settings => SettingsSchema.parse({})

export const PasswordSchema = z.object({ salt: z.string().min(16).max(64), hash: z.string().min(32).max(256) })

export const ShareSchema = z.object({
  shareId: z.string().regex(SHARE_ID),
  createdAt: z.string(),
  updatedAt: z.string(),
  by: z.enum(['person', 'agent']).default('person'),
  privacy: z.enum(PRIVACY),
  password: PasswordSchema.optional(),
  people: z.array(Email).max(200).default([]),
  domains: z.array(Domain).max(20).default([]),
  /** A note shown above the recording to the people it is shared with. */
  message: z.string().max(500).default(''),
  expiresAt: z.string().nullable().default(null),
  requireEmail: z.enum(EMAIL_GATE).default('off'),
  download: z.boolean().default(false),
  showViews: z.boolean().default(true),
  speed: Speed.default(1),
  /** Shown on the listener's front page, the network's "all-company space" (R3-05). */
  listed: z.boolean().default(false),
  branding: z.object({ accent: z.union([Colour, z.literal('')]).optional(), hideBranding: z.boolean().optional() }).default({}),
})
export type Share = z.infer<typeof ShareSchema>

/** What a person or an agent may change on a share. A password is given in clear and stored only as a hash. */
export const ShareInputSchema = z.object({
  privacy: z.enum(PRIVACY).optional(),
  password: z.string().min(4).max(200).optional(),
  people: z.array(Email).max(200).optional(),
  domains: z.array(Domain).max(20).optional(),
  message: z.string().max(500).optional(),
  /** Days from now; 0 removes the expiry. */
  expiresInDays: z.number().int().min(0).max(3650).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  requireEmail: z.enum(EMAIL_GATE).optional(),
  download: z.boolean().optional(),
  showViews: z.boolean().optional(),
  speed: Speed.optional(),
  listed: z.boolean().optional(),
  accent: z.union([Colour, z.literal('')]).optional(),
  hideBranding: z.boolean().optional(),
})
export type ShareInput = z.infer<typeof ShareInputSchema>

export const IndexSchema = z.object({ shares: z.record(z.string().regex(SHARE_ID), z.string()).default({}) })

export const EVENT_TYPES = ['view', 'play', 'pause', 'seek', 'progress', 'complete', 'speed', 'cta', 'download'] as const
export const EventInputSchema = z.object({
  type: z.enum(EVENT_TYPES),
  /** Where on the timeline, in ms. */
  atMs: z.number().min(0).max(24 * 3600_000).default(0),
  /** A random id the page makes per visit, so views count once per visit. */
  visit: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/),
  percent: z.number().min(0).max(100).optional(),
  speed: Speed.optional(),
  label: z.string().max(80).optional(),
})
export type ShareEvent = z.infer<typeof EventInputSchema> & { ts: string; shareId: string; email?: string }

/** "1m20s", "80s", "80", "1:20" to ms (R3-16); undefined when it is none of those. */
export function parseTime(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const v = value.trim()
  let m = /^(\d{1,5})(?:\.\d+)?s?$/.exec(v)
  if (m) return Number(m[1]) * 1000
  m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,5})s)?$/.exec(v)
  if (m && (m[1] || m[2] || m[3])) return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000
  m = /^(?:(\d{1,3}):)?(\d{1,4}):(\d{2})$/.exec(v)
  if (m) return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000
  return undefined
}

/** ms to the t= form the share pages read, for example 80500 -> "1m20s". */
export function timeParam(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  return m > 0 ? `${m}m${s % 60}s` : `${s}s`
}

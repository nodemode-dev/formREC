/**
 * The connections store: what the person entered for each service (webhook URLs, tokens, sites, projects), kept in
 * <data>/integrations/connections.json (0600, folder 0700, atomic writes through ../store.ts). Secrets never leave the
 * server in full: `redact` turns each into { set, hint } before anything is sent to the client or an agent.
 */
import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { policy, setPolicy } from '../workspace/policy.js'

export const FEATURE_ID = 'integrations'

/** http(s) only; plain http only to this computer (a local test server, a self-hosted instance behind a tunnel). */
export function outgoingUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.username || url.password) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

/**
 * Where a self-hosted service the person runs may be: https anywhere, plain http on this computer or inside the local
 * network (a loopback, private, link-local or carrier-grade NAT address, an IPv6 unique-local address, a name with no
 * dot or ending in .local, .lan, .home.arpa or .internal). Never credentials in the address.
 */
export function lanUrl(value: string): boolean {
  if (outgoingUrl(value)) return true
  try {
    const url = new URL(value)
    if (url.username || url.password || url.protocol !== 'http:') return false
    return localHost(url.hostname)
  } catch {
    return false
  }
}

function localHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (name.includes(':')) return name === '::1' || /^f[cd][0-9a-f]{2}:/.test(name) || /^fe[89ab][0-9a-f]:/.test(name)
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  return !name.includes('.') || /\.(local|lan|internal)$/.test(name) || name.endsWith('.home.arpa')
}

const Url = z.string().max(2000).refine(outgoingUrl, 'must be an https link (http only to this computer)')
/** form.md's address: https, or http on this computer or the local network; kept as scheme, host and port. */
const FormmdAddress = z.string().trim().max(2000).refine(lanUrl, 'must be https, or http on this computer or the local network')
  .transform((v) => new URL(v).origin)
/** A form.md id (workspace or page): the lower case letters and digits form.md's ids are made of. */
const FormmdId = z.string().regex(/^[a-z0-9]{10,40}$/, 'is not a form.md id')
const Secret = z.string().min(1).max(4000)
const Short = z.string().max(200)

export const SERVICE_IDS = ['slack', 'teams', 'jira', 'linear', 'github', 'gitlab', 'formmd', 'confluence', 'calendar'] as const
export type ServiceId = (typeof SERVICE_IDS)[number]

/** Each service's fields. Field names ending in a secret key (`secretFields`) are never returned in full. */
export const ServiceSchemas = {
  slack: z.object({ webhookUrl: Url, channel: Short.optional() }),
  teams: z.object({ webhookUrl: Url }),
  jira: z.object({ site: Url, email: z.string().max(320), token: Secret, project: z.string().regex(/^[A-Z][A-Z0-9_]{0,19}$/), issueType: Short.default('Bug') }),
  linear: z.object({ token: Secret, teamId: z.string().min(1).max(80), teamKey: z.string().max(20).optional(), apiBase: Url.optional() }),
  github: z.object({ token: Secret.optional(), repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/), apiBase: Url.optional(), labels: z.array(Short).max(10).optional() }),
  gitlab: z.object({ project: z.string().regex(/^[A-Za-z0-9_.\/-]{1,200}$/), site: Url.default('https://gitlab.com') }),
  formmd: z.object({ address: FormmdAddress, token: Secret, workspaceId: FormmdId, parentPageId: FormmdId.optional(), transcript: z.boolean().default(false), video: z.enum(['card', 'video']).default('card') }),
  confluence: z.object({ site: Url, email: z.string().max(320), token: Secret, spaceKey: z.string().regex(/^[A-Za-z0-9~_]{1,40}$/), parentId: z.string().regex(/^\d{1,20}$/).optional() }),
  calendar: z.object({ url: Url.optional(), file: z.string().max(1000).regex(/\.ics$/i, 'must be an .ics file').optional(), remindMinutes: z.number().int().min(0).max(120).default(2) })
    .refine((c) => Boolean(c.url) !== Boolean(c.file), 'give either a calendar link or an .ics file'),
} satisfies Record<ServiceId, z.ZodType>

export type ServiceConfig<S extends ServiceId> = z.infer<(typeof ServiceSchemas)[S]>

const SECRET_KEYS = new Set(['token', 'webhookUrl', 'secret'])

/**
 * notification, digest and code are email-style notices ({ to, subject, text }, notices.ts) for a mail step. analytics
 * carries rows of the analytics schema ({ schema, table, key, mode: 'upsert', rows }, src/features/analytics/), sent by
 * a destination of kind webhook set up in Settings, Analytics export.
 */
export const WEBHOOK_EVENTS = ['saved', 'shared', 'viewed', 'commented', 'notification', 'digest', 'code', 'analytics', 'test'] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

export const WebhookSchema = z.object({
  id: z.string().regex(/^wh-[a-f0-9]{12}$/),
  label: z.string().min(1).max(80),
  url: Url,
  secret: z.string().min(16).max(200),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
  created: z.string(),
})
export type Webhook = z.infer<typeof WebhookSchema>

export const ConnectionsSchema = z.object({
  services: z.object(Object.fromEntries(SERVICE_IDS.map((s) => [s, z.unknown().optional()])) as Record<ServiceId, z.ZodOptional<z.ZodUnknown>>),
  webhooks: z.array(WebhookSchema).default([]),
  /** R3-24: whether messages and unfurls carry the poster and summary (on), or the title and link only (off). */
  previews: z.boolean().default(true),
  /** Where the person hosts static share pages; links become <publicBase>/<id>/ when the share feature gave none. */
  publicBase: Url.optional(),
  sdk: z.object({ enabled: z.boolean().default(false), port: z.number().int().min(1024).max(65535).default(8774) }).default({ enabled: false, port: 8774 }),
  lastTest: z.record(z.string(), z.object({ ok: z.boolean(), at: z.string(), detail: z.string().max(500) })).default({}),
})
export type Connections = z.infer<typeof ConnectionsSchema>

const EMPTY: Connections = { services: {} as Connections['services'], webhooks: [], previews: true, sdk: { enabled: false, port: 8774 }, lastTest: {} }

/** One writer at a time inside this process, so two saves never lose each other's change. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * The saved connections. `previews` is not integrations' own: it is the workspace's one link-previews switch
 * (src/features/workspace/policy.ts `previews`, Settings, Policies), on unless that says 'off'.
 */
export async function readConnections(dataDir: string): Promise<Connections> {
  const saved = (await readFeatureJson(dataDir, FEATURE_ID, 'connections', ConnectionsSchema)) ?? structuredClone(EMPTY)
  return { ...saved, previews: (await policy(dataDir)).previews !== 'off' }
}

export function updateConnections(dataDir: string, change: (c: Connections) => Connections | Promise<Connections>): Promise<Connections> {
  const next = queue.then(async () => {
    const before = await readConnections(dataDir)
    const after = await change(before)
    // Turning previews on or off here (PUT /api/integrations/options) changes the workspace's switch.
    if (after.previews !== before.previews) await setPolicy(dataDir, { previews: after.previews ? 'public' : 'off' })
    return { ...(await writeFeatureJson(dataDir, FEATURE_ID, 'connections', ConnectionsSchema, after)), previews: after.previews }
  })
  queue = next.catch(() => undefined)
  return next
}

/** A service's saved settings, parsed, or undefined when it is not connected. */
export function service<S extends ServiceId>(c: Connections, id: S): ServiceConfig<S> | undefined {
  const raw = c.services[id]
  if (raw === undefined) return undefined
  const parsed = ServiceSchemas[id].safeParse(raw)
  return parsed.success ? (parsed.data as ServiceConfig<S>) : undefined
}

/**
 * Save a service. Secret fields left empty keep their saved value, so the client can save other fields without ever
 * having been sent the secret.
 */
export async function saveService(dataDir: string, id: ServiceId, input: Record<string, unknown>): Promise<Connections> {
  return updateConnections(dataDir, (c) => {
    const before = (c.services[id] ?? {}) as Record<string, unknown>
    const merged: Record<string, unknown> = { ...input }
    for (const key of SECRET_KEYS) if ((merged[key] === undefined || merged[key] === '') && before[key] !== undefined) merged[key] = before[key]
    for (const [k, v] of Object.entries(merged)) if (v === '') delete merged[k]
    const valid = ServiceSchemas[id].parse(merged)
    return { ...c, services: { ...c.services, [id]: valid } }
  })
}

export async function removeService(dataDir: string, id: ServiceId): Promise<Connections> {
  return updateConnections(dataDir, (c) => {
    const services = { ...c.services }
    delete services[id]
    const lastTest = { ...c.lastTest }
    delete lastTest[id]
    return { ...c, services, lastTest }
  })
}

export async function addWebhook(dataDir: string, input: { label: string; url: string; events: WebhookEvent[]; secret?: string }, now = new Date()): Promise<Webhook> {
  const hook = WebhookSchema.parse({
    id: `wh-${randomBytes(6).toString('hex')}`,
    label: input.label,
    url: input.url,
    secret: input.secret ?? randomBytes(24).toString('base64url'),
    events: input.events,
    created: now.toISOString(),
  })
  await updateConnections(dataDir, (c) => ({ ...c, webhooks: [...c.webhooks, hook] }))
  return hook
}

export async function removeWebhook(dataDir: string, id: string): Promise<boolean> {
  let had = false
  await updateConnections(dataDir, (c) => {
    had = c.webhooks.some((w) => w.id === id)
    return { ...c, webhooks: c.webhooks.filter((w) => w.id !== id) }
  })
  return had
}

export async function recordTest(dataDir: string, key: string, ok: boolean, detail: string, now = new Date()): Promise<void> {
  await updateConnections(dataDir, (c) => ({ ...c, lastTest: { ...c.lastTest, [key]: { ok, at: now.toISOString(), detail: detail.slice(0, 500) } } }))
}

/** "...abcd" for a token, the host for a webhook link: enough to recognise it, never enough to use it. */
export function hint(key: string, value: string): string {
  if (key === 'webhookUrl' || key === 'url') {
    try {
      return `${new URL(value).host}/...`
    } catch {
      return '...'
    }
  }
  return value.length > 8 ? `...${value.slice(-4)}` : '...'
}

export type Redacted = Record<string, string | number | boolean | string[] | { set: true; hint: string } | undefined>

function redactFields(raw: Record<string, unknown>): Redacted {
  const out: Redacted = {}
  for (const [k, v] of Object.entries(raw)) {
    if (SECRET_KEYS.has(k) && typeof v === 'string') out[k] = { set: true, hint: hint(k, v) }
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || Array.isArray(v)) out[k] = v as Redacted[string]
  }
  return out
}

/** What the client and agents see: every service's status and its non-secret fields, every webhook without its secret. */
export function redact(c: Connections) {
  return {
    services: SERVICE_IDS.map((id) => {
      const raw = c.services[id] as Record<string, unknown> | undefined
      const valid = raw !== undefined && ServiceSchemas[id].safeParse(raw).success
      return { id, connected: valid, fields: raw ? redactFields(raw) : {}, lastTest: c.lastTest[id] }
    }),
    webhooks: c.webhooks.map((w) => ({ id: w.id, label: w.label, url: hint('url', w.url), events: w.events, created: w.created, secret: { set: true as const, hint: hint('secret', w.secret) }, lastTest: c.lastTest[w.id] })),
    previews: c.previews,
    publicBase: c.publicBase,
    sdk: c.sdk,
  }
}

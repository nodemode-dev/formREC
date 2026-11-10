/**
 * What the analytics feature keeps in <data>/analytics/ (0700): settings.json (destinations, their schedule and
 * non-secret settings), state.json (each destination's cursors and last run) and secrets.json (0600: passwords and
 * private keys). Secrets are write-only: nothing here, no route and no tool ever returns one; a destination only says
 * whether it has one. Every write is atomic (atomicWrite) and the files are changed one at a time through a chain, so
 * a scheduled run and a click never lose each other's change.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../../store/library.js'
import { featureDir } from '../store.js'

export const FEATURE_ID = 'analytics'

const Ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/, 'letters, digits and underscores, not starting with a digit')
const Prefix = z.string().regex(/^[A-Za-z0-9_]{0,20}$/).default('')
const Host = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9._:-]+$/, 'a host name or address')
const BaseUrl = z.string().url().max(300).refine((u) => {
  const x = new URL(u)
  return x.protocol === 'https:' || (x.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(x.hostname))
}, 'https, or http on this computer').optional()

export const TargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('folder'), path: z.string().min(1).max(1024), format: z.enum(['csv', 'ndjson']).default('csv') }),
  z.object({
    kind: z.literal('postgres'), host: Host, port: z.number().int().min(1).max(65535).default(5432), database: z.string().min(1).max(63), user: z.string().min(1).max(63),
    schema: Ident.default('formrec'), prefix: Prefix,
    /** verify: encrypted and the certificate checked; encrypt: encrypted, not checked (like libpq's require); off: plain, only to this computer. */
    tls: z.enum(['verify', 'encrypt', 'off']).default('verify'), caCert: z.string().max(20000).optional(),
  }),
  z.object({ kind: z.literal('bigquery'), project: z.string().regex(/^[a-z][a-z0-9:.-]{4,60}$/), dataset: Ident, location: z.string().regex(/^[A-Za-z0-9-]{2,30}$/).optional(), prefix: Prefix, baseUrl: BaseUrl }),
  z.object({
    kind: z.literal('snowflake'), account: z.string().regex(/^[A-Za-z0-9._-]{3,100}$/), user: z.string().min(1).max(255), role: z.string().max(255).optional(), warehouse: z.string().max(255).optional(),
    database: z.string().min(1).max(255), schema: z.string().min(1).max(255).default('PUBLIC'), prefix: Prefix, baseUrl: BaseUrl,
  }),
  z.object({ kind: z.literal('webhook') }),
])
export type Target = z.infer<typeof TargetSchema>
export type TargetKind = Target['kind']

export const SCHEDULES = ['manual', 'stream', 'hourly', 'daily'] as const

export const DestinationSchema = z.object({
  id: z.string().regex(/^an-[a-f0-9]{8}$/),
  label: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  schedule: z.enum(SCHEDULES).default('manual'),
  /** For daily: the hour (0 to 23, this computer's time) after which the day's run happens. */
  hour: z.number().int().min(0).max(23).default(3),
  target: TargetSchema,
  created: z.string(),
})
export type Destination = z.infer<typeof DestinationSchema>

const SettingsSchema = z.object({ destinations: z.array(DestinationSchema).max(20).default([]) })

export const CursorSchema = z.object({ after: z.string(), ids: z.array(z.string()).max(5000) })
export const RunSchema = z.object({
  at: z.string(),
  ok: z.boolean(),
  full: z.boolean().default(false),
  ms: z.number().int().min(0),
  rows: z.record(z.string(), z.number().int().min(0)).default({}),
  error: z.string().max(600).optional(),
})
export type RunRecord = z.infer<typeof RunSchema>
const StateSchema = z.record(z.string(), z.object({
  cursors: z.record(z.string(), CursorSchema).default({}),
  /** The last dimension snapshot sent, by table (a hash), so an unchanged dimension is not sent again. */
  hashes: z.record(z.string(), z.string()).default({}),
  last: RunSchema.optional(),
  lastOk: z.string().optional(),
}))
export type DestinationState = z.infer<typeof StateSchema>[string]

export const SecretsSchema = z.object({
  password: z.string().max(2000).optional(),
  /** A BigQuery service account's JSON key, or a Snowflake private key in PEM. */
  key: z.string().max(20000).optional(),
  passphrase: z.string().max(2000).optional(),
})
export type Secrets = z.infer<typeof SecretsSchema>
const AllSecrets = z.record(z.string(), SecretsSchema)

const chains = new Map<string, Promise<unknown>>()

export class AnalyticsStore {
  constructor(readonly dataDir: string, readonly now: () => Date = () => new Date()) {}

  private async file(name: string): Promise<string> {
    return path.join(await featureDir(this.dataDir, FEATURE_ID), name)
  }

  private async load<T>(name: string, schema: z.ZodType<T>, empty: T): Promise<T> {
    try {
      return schema.parse(JSON.parse(await readFile(await this.file(name), 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return empty
      throw new Error(`analytics/${name} is unreadable: ${(error as Error).message}`)
    }
  }

  /** One change at a time per data folder, whatever the last one did. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.dataDir)
    const next = (chains.get(key) ?? Promise.resolve()).then(work, work)
    chains.set(key, next.catch(() => undefined))
    return next
  }

  private async change<T extends object>(name: string, schema: z.ZodType<T>, empty: T, fn: (value: T) => T): Promise<T> {
    return this.serial(async () => {
      const next = schema.parse(fn(await this.load(name, schema, empty)))
      await atomicWrite(await this.file(name), `${JSON.stringify(next, null, 2)}\n`)
      return next
    })
  }

  async destinations(): Promise<Destination[]> {
    return (await this.load('settings.json', SettingsSchema, { destinations: [] })).destinations
  }

  async destination(id: string): Promise<Destination> {
    const found = (await this.destinations()).find((d) => d.id === id)
    if (!found) throw new Error(`no destination ${id}`)
    return found
  }

  async add(input: Omit<Destination, 'id' | 'created'>, secrets: Secrets = {}): Promise<Destination> {
    const dest: Destination = DestinationSchema.parse({ ...input, id: `an-${randomBytes(4).toString('hex')}`, created: this.now().toISOString() })
    await this.change('settings.json', SettingsSchema, { destinations: [] }, (v) => ({ destinations: [...v.destinations, dest] }))
    if (Object.values(secrets).some(Boolean)) await this.setSecrets(dest.id, secrets)
    return dest
  }

  async update(id: string, patch: Partial<Pick<Destination, 'label' | 'enabled' | 'schedule' | 'hour'>>): Promise<Destination> {
    let out: Destination | undefined
    await this.change('settings.json', SettingsSchema, { destinations: [] }, (v) => ({
      destinations: v.destinations.map((d) => (d.id === id ? (out = DestinationSchema.parse({ ...d, ...patch })) : d)),
    }))
    if (!out) throw new Error(`no destination ${id}`)
    return out
  }

  async remove(id: string): Promise<void> {
    const had = (await this.destinations()).some((d) => d.id === id)
    if (!had) throw new Error(`no destination ${id}`)
    await this.change('settings.json', SettingsSchema, { destinations: [] }, (v) => ({ destinations: v.destinations.filter((d) => d.id !== id) }))
    await this.change('state.json', StateSchema, {}, (v) => Object.fromEntries(Object.entries(v).filter(([k]) => k !== id)))
    await this.change('secrets.json', AllSecrets, {}, (v) => Object.fromEntries(Object.entries(v).filter(([k]) => k !== id)))
  }

  async state(id: string): Promise<DestinationState> {
    return (await this.load('state.json', StateSchema, {}))[id] ?? { cursors: {}, hashes: {} }
  }

  async states(): Promise<Record<string, DestinationState>> {
    return this.load('state.json', StateSchema, {})
  }

  patchState(id: string, fn: (s: DestinationState) => DestinationState): Promise<unknown> {
    return this.change('state.json', StateSchema, {}, (v) => ({ ...v, [id]: fn(v[id] ?? { cursors: {}, hashes: {} }) }))
  }

  /** Write-only: set what was given and keep the rest. */
  setSecrets(id: string, secrets: Secrets): Promise<unknown> {
    return this.change('secrets.json', AllSecrets, {}, (v) => ({ ...v, [id]: { ...(v[id] ?? {}), ...Object.fromEntries(Object.entries(secrets).filter(([, x]) => Boolean(x))) } }))
  }

  /** For the loaders only; never sent to a route or a tool. */
  async secrets(id: string): Promise<Secrets> {
    return (await this.load('secrets.json', AllSecrets, {}))[id] ?? {}
  }

  async hasSecrets(id: string): Promise<{ password: boolean; key: boolean; passphrase: boolean }> {
    const s = await this.secrets(id)
    return { password: Boolean(s.password), key: Boolean(s.key), passphrase: Boolean(s.passphrase) }
  }
}

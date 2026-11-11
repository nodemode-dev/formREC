/**
 * The mail settings, kept in <data>/mail/settings.json (0600, folder 0700, atomic writes). Secrets (the SMTP password,
 * OAuth client secrets, refresh tokens) are write-only through the API: `redact` is what leaves the server and holds
 * only whether each is set. FormRec ships no OAuth client: the owner registers their own with Google or Microsoft
 * and enters its id here.
 *
 *   provider  'none' | 'smtp' | 'gmail' | 'outlook'
 *   from      "Name <address>" the mail comes from (SMTP needs one unless the user name is an address)
 *   smtp      host, port, security ('tls' implicit TLS as on 465, 'starttls' as on 587, 'none' only to this computer),
 *             user and password, auth ('auto' picks the best the server offers), ca (PEM of an extra authority to
 *             trust, for a private mail server; certificates are always verified)
 *   gmail     clientId, clientSecret (optional for a Desktop client), refreshToken and email once connected
 *   outlook   clientId, tenant ('common', 'consumers', 'organizations' or a tenant id), clientSecret (optional),
 *             refreshToken and email once connected
 */
import { mkdir } from 'node:fs/promises'
import { readText } from '../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../store/library.js'

export const PROVIDERS = ['none', 'smtp', 'gmail', 'outlook'] as const
export type Provider = (typeof PROVIDERS)[number]
export type Via = 'smtp' | 'gmail' | 'outlook'

const Short = z.string().max(300)
const Secret = z.string().max(8000)

export const SmtpSchema = z.object({
  host: z.string().max(253).default(''),
  port: z.number().int().min(1).max(65535).default(587),
  security: z.enum(['tls', 'starttls', 'none']).default('starttls'),
  user: Short.default(''),
  password: Secret.default(''),
  auth: z.enum(['auto', 'plain', 'login']).default('auto'),
  ca: z.string().max(20000).default(''),
})

export const GmailSchema = z.object({
  clientId: Short.default(''),
  clientSecret: Secret.default(''),
  refreshToken: Secret.default(''),
  email: Short.default(''),
})

export const OutlookSchema = z.object({
  clientId: Short.default(''),
  tenant: z.string().regex(/^[A-Za-z0-9.-]{1,80}$/).default('common'),
  clientSecret: Secret.default(''),
  refreshToken: Secret.default(''),
  email: Short.default(''),
})

export const MailSettingsSchema = z.object({
  provider: z.enum(PROVIDERS).default('none'),
  from: Short.default(''),
  smtp: SmtpSchema.default(SmtpSchema.parse({})),
  gmail: GmailSchema.default(GmailSchema.parse({})),
  outlook: OutlookSchema.default(OutlookSchema.parse({})),
})
export type MailSettings = z.infer<typeof MailSettingsSchema>

/** What a person or an agent may change: every field optional; a secret left out or empty keeps the saved one. */
export const MailSettingsInput = z.object({
  provider: z.enum(PROVIDERS).optional(),
  from: Short.optional(),
  smtp: z.object({
    host: z.string().max(253).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    security: z.enum(['tls', 'starttls', 'none']).optional(),
    user: Short.optional(),
    password: Secret.optional(),
    auth: z.enum(['auto', 'plain', 'login']).optional(),
    ca: z.string().max(20000).optional(),
  }).strict().optional(),
  gmail: z.object({ clientId: Short.optional(), clientSecret: Secret.optional() }).strict().optional(),
  outlook: z.object({ clientId: Short.optional(), clientSecret: Secret.optional(), tenant: z.string().regex(/^[A-Za-z0-9.-]{1,80}$/).optional() }).strict().optional(),
}).strict()
export type MailSettingsInput = z.infer<typeof MailSettingsInput>

const file = (dataDir: string) => path.join(dataDir, 'mail', 'settings.json')

export async function readMailSettings(dataDir: string): Promise<MailSettings> {
  try {
    return MailSettingsSchema.parse(JSON.parse(await readText(file(dataDir))))
  } catch {
    return MailSettingsSchema.parse({})
  }
}

export async function writeMailSettings(dataDir: string, settings: MailSettings): Promise<void> {
  await mkdir(path.join(dataDir, 'mail'), { recursive: true, mode: 0o700 })
  await atomicWrite(file(dataDir), JSON.stringify(MailSettingsSchema.parse(settings), null, 2))
}

/** Serialised read-modify-write, so two OAuth refreshes or saves never lose each other's change. */
const queues = new Map<string, Promise<unknown>>()
export function updateMailSettings(dataDir: string, change: (s: MailSettings) => MailSettings): Promise<MailSettings> {
  const run = async (): Promise<MailSettings> => {
    const next = change(await readMailSettings(dataDir))
    await writeMailSettings(dataDir, next)
    return next
  }
  const queued = (queues.get(dataDir) ?? Promise.resolve()).then(run, run)
  queues.set(dataDir, queued.catch(() => undefined))
  return queued
}

/** A secret field given empty or not at all keeps what was saved. */
function keep(given: string | undefined, saved: string): string {
  return given === undefined || given === '' ? saved : given
}

export function applyInput(old: MailSettings, input: MailSettingsInput): MailSettings {
  const smtp = input.smtp
  const gmail = input.gmail
  const outlook = input.outlook
  const changedClient = (given: string | undefined, saved: string) => given !== undefined && given !== saved
  return MailSettingsSchema.parse({
    provider: input.provider ?? old.provider,
    from: input.from ?? old.from,
    smtp: { ...old.smtp, ...smtp, password: keep(smtp?.password, old.smtp.password) },
    gmail: {
      ...old.gmail, ...gmail, clientSecret: keep(gmail?.clientSecret, old.gmail.clientSecret),
      // A different client invalidates the connection made with the old one.
      ...(changedClient(gmail?.clientId, old.gmail.clientId) ? { refreshToken: '', email: '' } : {}),
    },
    outlook: {
      ...old.outlook, ...outlook, clientSecret: keep(outlook?.clientSecret, old.outlook.clientSecret),
      ...(changedClient(outlook?.clientId, old.outlook.clientId) || changedClient(outlook?.tenant, old.outlook.tenant) ? { refreshToken: '', email: '' } : {}),
    },
  })
}

/** Whether the chosen provider has everything it needs to send. */
export function isReady(s: MailSettings): boolean {
  if (s.provider === 'smtp') return s.smtp.host !== '' && fromAddress(s) !== undefined
  if (s.provider === 'gmail') return s.gmail.clientId !== '' && s.gmail.refreshToken !== ''
  if (s.provider === 'outlook') return s.outlook.clientId !== '' && s.outlook.refreshToken !== ''
  return false
}

/** The From header: the configured one, else the SMTP user when it is an address, else the connected account. */
export function fromAddress(s: MailSettings): string | undefined {
  if (s.from.trim()) return s.from.trim()
  if (s.provider === 'smtp' && /^[^\s@]+@[^\s@]+$/.test(s.smtp.user)) return s.smtp.user
  if (s.provider === 'gmail' && s.gmail.email) return s.gmail.email
  if (s.provider === 'outlook' && s.outlook.email) return s.outlook.email
  return undefined
}

const set = (v: string) => v !== ''

/** The settings as the client and agents see them: no secret, only whether it is set. */
export function redact(s: MailSettings) {
  return {
    provider: s.provider,
    from: s.from,
    smtp: { host: s.smtp.host, port: s.smtp.port, security: s.smtp.security, user: s.smtp.user, auth: s.smtp.auth, passwordSet: set(s.smtp.password), caSet: set(s.smtp.ca) },
    gmail: { clientId: s.gmail.clientId, clientSecretSet: set(s.gmail.clientSecret), connected: set(s.gmail.refreshToken), email: s.gmail.email },
    outlook: { clientId: s.outlook.clientId, tenant: s.outlook.tenant, clientSecretSet: set(s.outlook.clientSecret), connected: set(s.outlook.refreshToken), email: s.outlook.email },
  }
}

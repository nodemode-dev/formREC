/**
 * Viewer sign-in storage (R3-14, R4-30), all under the data folder's share/ folder so the relay, which has a data
 * folder of the same layout, keeps its own:
 *   share/auth.json        the sign-in settings: email links on or off and the OpenID Connect providers the owner set
 *                          up, client secrets included (the file is 0600; the owner's API never returns a secret and
 *                          an empty secret in a change keeps the stored one: write-only)
 *   share/sessions/<h>.json one signed-in viewer, <h> the SHA-256 of the cookie's random id (the id is never stored)
 *   share/magic/<h>.json    one email link waiting to be used, <h> the SHA-256 of the token in the link
 * A session lasts 30 days from the last request (sliding; the file is rewritten at most once an hour). A magic link is
 * single use (claimed by renaming its file, which only one request can win) and lives 15 minutes.
 * The relay fills share/auth.json when the owner pushes settings: readAuthSettings and writeAuthSettings are the seam.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { readText } from '../../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../../store/library.js'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import type { SamlSessionInfo } from '../sso/saml.js'
import { allowedUrl } from './oidc.js'

export const SESSION_DAYS = 30
export const MAGIC_MINUTES = 15
const HOUR = 3_600_000
const DAY = 86_400_000

const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/, 'a short id like google')

export const ProviderSchema = z.object({
  id: ProviderId,
  kind: z.enum(['google', 'microsoft', 'okta', 'oidc']).default('oidc'),
  /** The label on the sign-in button. */
  name: z.string().trim().min(1).max(60),
  issuer: z.string().url().max(300).refine(allowedUrl, 'the issuer must be an https address'),
  clientId: z.string().min(1).max(300),
  /** Empty for a public client; in a change, empty keeps the stored secret. */
  clientSecret: z.string().max(500).default(''),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/).max(100)).max(10).default(['openid', 'email', 'profile']),
})
export type Provider = z.infer<typeof ProviderSchema>

export const AuthSettingsSchema = z.object({
  /** Offer the email link when mail is set up. */
  email: z.object({ enabled: z.boolean().default(true) }).default({ enabled: true }),
  providers: z.array(ProviderSchema).max(12).default([]),
})
export type AuthSettings = z.infer<typeof AuthSettingsSchema>

/** The sign-in settings now, secrets included (server use only); the defaults when none were saved. */
export async function readAuthSettings(dataDir: string): Promise<AuthSettings> {
  try {
    return (await readFeatureJson(dataDir, 'share', 'auth', AuthSettingsSchema)) ?? AuthSettingsSchema.parse({})
  } catch {
    return AuthSettingsSchema.parse({})
  }
}

export async function writeAuthSettings(dataDir: string, value: AuthSettings): Promise<AuthSettings> {
  return writeFeatureJson(dataDir, 'share', 'auth', AuthSettingsSchema, AuthSettingsSchema.parse(value))
}

/** What the owner's screens may see: the providers without their secrets. */
export function publicAuth(s: AuthSettings): { email: AuthSettings['email']; providers: (Omit<Provider, 'clientSecret'> & { hasSecret: boolean })[] } {
  return { email: s.email, providers: s.providers.map(({ clientSecret, ...p }) => ({ ...p, hasSecret: clientSecret.length > 0 })) }
}

/** A change from the owner: a provider sent without a secret keeps its stored one; providers not sent are removed. */
export function mergeAuth(old: AuthSettings, change: unknown): AuthSettings {
  const next = AuthSettingsSchema.parse(change)
  const kept = new Map(old.providers.map((p) => [p.id, p.clientSecret]))
  return { ...next, providers: next.providers.map((p) => ({ ...p, clientSecret: p.clientSecret || kept.get(p.id) || '' })) }
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex')
const newSecret = (): string => randomBytes(32).toString('base64url')
const SECRET = /^[A-Za-z0-9_-]{43}$/

async function folder(dataDir: string, name: 'sessions' | 'magic'): Promise<string> {
  const dir = path.join(dataDir, 'share', name)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readText(file)) as T
  } catch {
    return undefined
  }
}

export interface SessionRecord {
  email: string
  name: string
  via: 'email' | 'oidc' | 'saml'
  provider?: string
  /** A SAML session: the identity provider's names for it, which single logout looks it up by (never shown to the owner). */
  saml?: SamlSessionInfo
  verifiedAt: string
  createdAt: string
  lastSeen: string
  expires: string
}

/** Start a session; returns the cookie value (the only copy of the id). */
export async function createSession(dataDir: string, who: { email: string; name: string; via: 'email' | 'oidc' | 'saml'; provider?: string; saml?: SamlSessionInfo }, now: Date): Promise<string> {
  const id = newSecret()
  const at = now.toISOString()
  const record: SessionRecord = { ...who, verifiedAt: at, createdAt: at, lastSeen: at, expires: new Date(now.getTime() + SESSION_DAYS * DAY).toISOString() }
  await atomicWrite(path.join(await folder(dataDir, 'sessions'), `${sha(id)}.json`), JSON.stringify(record))
  return id
}

/** The session a cookie value names, extended when it has not been touched for an hour; undefined if unknown or expired. */
export async function findSession(dataDir: string, id: string | undefined, now: Date): Promise<SessionRecord | undefined> {
  if (!id || !SECRET.test(id)) return undefined
  const file = path.join(await folder(dataDir, 'sessions'), `${sha(id)}.json`)
  const record = await readJson<SessionRecord>(file)
  if (!record) return undefined
  if (Date.parse(record.expires) <= now.getTime()) {
    await rm(file, { force: true })
    return undefined
  }
  if (now.getTime() - Date.parse(record.lastSeen) < HOUR) return record
  const next = { ...record, lastSeen: now.toISOString(), expires: new Date(now.getTime() + SESSION_DAYS * DAY).toISOString() }
  await atomicWrite(file, JSON.stringify(next)).catch(() => undefined)
  return next
}

export async function endSession(dataDir: string, id: string | undefined): Promise<void> {
  if (id && SECRET.test(id)) await rm(path.join(await folder(dataDir, 'sessions'), `${sha(id)}.json`), { force: true })
}

export interface SessionEntry extends SessionRecord { ref: string }

/** Every live session, for the owner's list; expired ones are removed as they are found. */
export async function listSessions(dataDir: string, now: Date): Promise<SessionEntry[]> {
  const dir = await folder(dataDir, 'sessions')
  const out: SessionEntry[] = []
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = /^([0-9a-f]{64})\.json$/.exec(name)
    if (!m) continue
    const record = await readJson<SessionRecord>(path.join(dir, name))
    if (!record) continue
    if (Date.parse(record.expires) <= now.getTime()) await rm(path.join(dir, name), { force: true })
    else out.push({ ...record, ref: m[1]!.slice(0, 16) })
  }
  return out.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
}

/** Sign viewers out from the owner's side: by the list's ref, or every session of one email. Returns how many. */
export async function revokeSessions(dataDir: string, by: { ref?: string; email?: string }): Promise<number> {
  const dir = await folder(dataDir, 'sessions')
  let n = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = /^([0-9a-f]{64})\.json$/.exec(name)
    if (!m) continue
    const hit = by.ref ? m[1]!.startsWith(by.ref) && by.ref.length >= 16 : by.email ? (await readJson<SessionRecord>(path.join(dir, name)))?.email === by.email.toLowerCase() : false
    if (hit) {
      await rm(path.join(dir, name), { force: true })
      n += 1
    }
  }
  return n
}

interface MagicRecord { email: string; return: string; expires: string }

/** A single-use token for an emailed link. Old files are swept as new ones are made. */
export async function issueMagic(dataDir: string, email: string, ret: string, now: Date): Promise<string> {
  const dir = await folder(dataDir, 'magic')
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const rec = await readJson<MagicRecord>(path.join(dir, name))
    if (!rec || Date.parse(rec.expires) <= now.getTime()) await rm(path.join(dir, name), { force: true })
  }
  const token = newSecret()
  const record: MagicRecord = { email, return: ret, expires: new Date(now.getTime() + MAGIC_MINUTES * 60_000).toISOString() }
  await atomicWrite(path.join(dir, `${sha(token)}.json`), JSON.stringify(record))
  return token
}

/** Use a token: the person it was made for, once. A second use, an expired or an unknown token gives undefined. */
export async function consumeMagic(dataDir: string, token: string, now: Date): Promise<{ email: string; return: string } | undefined> {
  if (!SECRET.test(token)) return undefined
  const file = path.join(await folder(dataDir, 'magic'), `${sha(token)}.json`)
  const claimed = `${file}.${randomBytes(4).toString('hex')}.used`
  try {
    await rename(file, claimed)
  } catch {
    return undefined
  }
  const record = await readJson<MagicRecord>(claimed)
  await rm(claimed, { force: true })
  if (!record || Date.parse(record.expires) <= now.getTime()) return undefined
  return { email: record.email, return: record.return }
}

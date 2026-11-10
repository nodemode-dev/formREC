/**
 * Shares on disk: the settings, the index, each recording's share.json, the view events, the listener's published
 * address (so the MCP process can build links to the listener the app runs), and the uploaded logo.
 * Every write is atomic and private (store.ts), the events file is appended with 0600.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { appendFile, readFile, stat, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { atomicWrite } from '../../store/library.js'
import { featureDir, readFeatureJson, readSidecar, removeSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import {
  defaultSettings, IndexSchema, SettingsSchema, SHARE_ID, ShareSchema,
  type Settings, type Share, type ShareEvent, type ShareInput,
} from './model.js'

export const FEATURE = 'share'
const scrypt = promisify(scryptCb) as (password: string, salt: string, len: number) => Promise<Buffer>
/** The events file stops growing past this; a share page cannot fill the disk. */
export const EVENTS_CAP = 20 * 1024 * 1024
export const EVENTS_FILE = 'share-events.jsonl'

export class ShareError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function readSettings(dataDir: string): Promise<Settings> {
  return (await readFeatureJson(dataDir, FEATURE, 'settings', SettingsSchema)) ?? defaultSettings()
}

export async function writeSettings(dataDir: string, value: Settings): Promise<Settings> {
  return writeFeatureJson(dataDir, FEATURE, 'settings', SettingsSchema, value)
}

async function readIndex(dataDir: string): Promise<Record<string, string>> {
  return (await readFeatureJson(dataDir, FEATURE, 'index', IndexSchema))?.shares ?? {}
}

async function writeIndex(dataDir: string, shares: Record<string, string>): Promise<void> {
  await writeFeatureJson(dataDir, FEATURE, 'index', IndexSchema, { shares })
}

export async function getShare(library: Library, recordingId: string): Promise<Share | undefined> {
  return readSidecar(library, recordingId, FEATURE, ShareSchema)
}

/** The recording a share id opens, and its share, only while both exist and agree. */
export async function findShare(library: Library, shareId: string): Promise<{ recordingId: string; share: Share } | undefined> {
  if (!SHARE_ID.test(shareId)) return undefined
  const recordingId = (await readIndex(library.dataDir))[shareId]
  if (!recordingId) return undefined
  const share = await getShare(library, recordingId).catch(() => undefined)
  if (!share || share.shareId !== shareId || !(await library.exists(recordingId))) return undefined
  return { recordingId, share }
}

export async function listShares(library: Library): Promise<{ recordingId: string; share: Share }[]> {
  const index = await readIndex(library.dataDir)
  const out: { recordingId: string; share: Share }[] = []
  for (const [shareId, recordingId] of Object.entries(index)) {
    const share = await getShare(library, recordingId).catch(() => undefined)
    if (share?.shareId === shareId) out.push({ recordingId, share })
  }
  return out.sort((a, b) => b.share.updatedAt.localeCompare(a.share.updatedAt))
}

export async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(16).toString('base64url')
  return { salt, hash: (await scrypt(password, salt, 32)).toString('base64url') }
}

export async function checkPassword(stored: { salt: string; hash: string } | undefined, given: string): Promise<boolean> {
  if (!stored) return false
  const want = Buffer.from(stored.hash, 'base64url')
  const got = await scrypt(given, stored.salt, want.length)
  return got.length === want.length && timingSafeEqual(got, want)
}

export function expired(share: Share, now: Date): boolean {
  return share.expiresAt !== null && Date.parse(share.expiresAt) <= now.getTime()
}

/**
 * Make or change a recording's share. New shares start from the settings' defaults; the policy can refuse a link-only
 * share (R3-09, R4-33: the local "groups" are the person and agents over MCP).
 */
export async function saveShare(library: Library, recordingId: string, input: ShareInput, by: 'person' | 'agent', now = new Date()): Promise<Share> {
  if (!(await library.exists(recordingId))) throw new ShareError(404, 'no such recording')
  const settings = await readSettings(library.dataDir)
  const old = await getShare(library, recordingId)
  const d = settings.defaults
  const privacy = input.privacy ?? old?.privacy ?? d.privacy
  const rule = settings.policy.linkPrivacy
  if (privacy === 'link' && (rule === 'nobody' || (rule === 'person' && by === 'agent')) && old?.privacy !== 'link') {
    throw new ShareError(403, rule === 'nobody'
      ? 'Sharing policy allows no link-only shares; use a password or specific people.'
      : 'Sharing policy lets only the person make link-only shares; use a password or specific people.')
  }
  const password = input.password ? await hashPassword(input.password) : old?.password
  if (privacy === 'password' && !password) throw new ShareError(400, 'a password share needs a password')
  const people = input.people ?? old?.people ?? []
  const domains = input.domains ?? old?.domains ?? []
  if (privacy === 'people' && people.length === 0 && domains.length === 0 && settings.policy.domains.length === 0) {
    throw new ShareError(400, 'a people share needs at least one email address or domain')
  }
  let expiresAt = old?.expiresAt ?? (d.expiryDays > 0 ? new Date(now.getTime() + d.expiryDays * 86_400_000).toISOString() : null)
  if (input.expiresInDays !== undefined) expiresAt = input.expiresInDays === 0 ? null : new Date(now.getTime() + input.expiresInDays * 86_400_000).toISOString()
  if (input.expiresAt !== undefined) expiresAt = input.expiresAt
  const share: Share = ShareSchema.parse({
    shareId: old?.shareId ?? randomBytes(16).toString('base64url').slice(0, 22),
    createdAt: old?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
    by: old?.by ?? by,
    privacy,
    password,
    people,
    domains,
    message: input.message ?? old?.message ?? '',
    expiresAt,
    requireEmail: input.requireEmail ?? old?.requireEmail ?? d.requireEmail,
    download: input.download ?? old?.download ?? d.download,
    showViews: input.showViews ?? old?.showViews ?? d.showViews,
    speed: input.speed ?? old?.speed ?? d.speed,
    listed: input.listed ?? old?.listed ?? d.listed,
    branding: {
      ...(old?.branding ?? {}),
      ...(input.accent !== undefined ? { accent: input.accent } : {}),
      ...(input.hideBranding !== undefined ? { hideBranding: input.hideBranding } : {}),
    },
  })
  await writeSidecar(library, recordingId, FEATURE, ShareSchema, share)
  const index = await readIndex(library.dataDir)
  if (index[share.shareId] !== recordingId) await writeIndex(library.dataDir, { ...index, [share.shareId]: recordingId })
  return share
}

/** The settings a share would start with, unsaved: what an export uses for a recording not shared on the network. */
export function draftShare(settings: Settings, now = new Date()): Share {
  const d = settings.defaults
  return ShareSchema.parse({
    shareId: randomBytes(16).toString('base64url').slice(0, 22), createdAt: now.toISOString(), updatedAt: now.toISOString(),
    privacy: 'link', download: d.download, showViews: false, speed: d.speed,
  })
}

/** Stop sharing: the link stops working at once; a later share gets a new link. The events stay with the recording. */
export async function stopShare(library: Library, recordingId: string): Promise<boolean> {
  const share = await getShare(library, recordingId).catch(() => undefined)
  const index = await readIndex(library.dataDir)
  const ids = Object.entries(index).filter(([id, rec]) => rec === recordingId || id === share?.shareId).map(([id]) => id)
  if (ids.length > 0) await writeIndex(library.dataDir, Object.fromEntries(Object.entries(index).filter(([id]) => !ids.includes(id))))
  await removeSidecar(library, recordingId, FEATURE)
  return Boolean(share)
}

/** A recording was removed: drop its index entries (its folder, share.json included, is gone). */
export async function forgetRecording(dataDir: string, recordingId: string): Promise<void> {
  const index = await readIndex(dataDir)
  const kept = Object.entries(index).filter(([, rec]) => rec !== recordingId)
  if (kept.length !== Object.keys(index).length) await writeIndex(dataDir, Object.fromEntries(kept))
}

/** Append one view event (append only; see docs/parity/share.md for the line format). */
export async function appendEvent(library: Library, recordingId: string, event: ShareEvent): Promise<boolean> {
  const file = path.join(library.folder(recordingId), EVENTS_FILE)
  const size = (await stat(file).catch(() => undefined))?.size ?? 0
  if (size > EVENTS_CAP) return false
  await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 })
  return true
}

export async function readEvents(library: Library, recordingId: string): Promise<ShareEvent[]> {
  const text = await readFile(path.join(library.folder(recordingId), EVENTS_FILE), 'utf8').catch(() => '')
  const out: ShareEvent[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      out.push(JSON.parse(line) as ShareEvent)
    } catch {
      // A torn last line (a crash mid-append) is skipped.
    }
  }
  return out
}

/** Views: visits that sent a view event, for the current share id. */
export async function viewCount(library: Library, recordingId: string, shareId: string): Promise<number> {
  const visits = new Set<string>()
  for (const e of await readEvents(library, recordingId)) if (e.type === 'view' && e.shareId === shareId) visits.add(e.visit)
  return visits.size
}

/** The listener's address, published for the MCP process (which runs apart from the app). */
const ListenerFileSchema = z.object({ port: z.number().int(), addresses: z.array(z.string()), fingerprint: z.string().optional(), pid: z.number().int() })
export type ListenerFile = z.infer<typeof ListenerFileSchema>

export async function publishListener(dataDir: string, value: ListenerFile | undefined): Promise<void> {
  const file = path.join(await featureDir(dataDir, FEATURE), 'listener.json')
  if (!value) await rm(file, { force: true })
  else await atomicWrite(file, `${JSON.stringify(value)}\n`)
}

export async function readListener(dataDir: string): Promise<ListenerFile | undefined> {
  try {
    const value = ListenerFileSchema.parse(JSON.parse(await readFile(path.join(await featureDir(dataDir, FEATURE), 'listener.json'), 'utf8')))
    try {
      process.kill(value.pid, 0)
    } catch {
      return undefined
    }
    return value
  } catch {
    return undefined
  }
}

export async function logoFile(dataDir: string): Promise<string> {
  return path.join(await featureDir(dataDir, FEATURE), 'logo.png')
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const LOGO_LIMIT = 512 * 1024

export async function saveLogo(dataDir: string, bytes: Buffer): Promise<void> {
  if (bytes.length > LOGO_LIMIT) throw new ShareError(413, 'the logo is larger than 512 KB')
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG)) throw new ShareError(400, 'the logo must be a PNG')
  await atomicWrite(await logoFile(dataDir), bytes)
}

/** The links a share has: one per address the listener answers on. */
export function links(share: Share, listener: { port?: number; addresses: string[] } | undefined): string[] {
  if (!listener?.port) return []
  return listener.addresses.map((a) => `https://${a}:${listener.port}/v/${share.shareId}`)
}

/** What the owner and agents see of a share: never the password hash. */
export function publicShare(share: Share): Omit<Share, 'password'> & { hasPassword: boolean } {
  const { password, ...rest } = share
  return { ...rest, hasPassword: Boolean(password) }
}

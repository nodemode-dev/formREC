/**
 * Shares on disk: the settings, the index, each recording's share.json, the view events, the listener's published
 * address (so the MCP process can build links to the listener the app runs), and the uploaded logo.
 * Every write is atomic and private (store.ts), the events file is appended with 0600.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { stat, rm } from 'node:fs/promises'
import { appendText, readText } from '../../store/sealed.js'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { atomicWrite } from '../../store/library.js'
import { featureDir, readFeatureJson, readSidecar, removeSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import {
  IndexSchema, SettingsSchema, SHARE_ID, ShareSchema, StoredSettingsSchema,
  type Branding, type Settings, type Share, type ShareEvent, type ShareInput, type SharePolicy,
} from './model.js'
import {
  branding, clampExpiry, mayCreateLink, passcodeAllowed, policy, setBranding, setPolicy,
  type Branding as WorkspaceBranding, type Policy, type PolicyPatch,
} from '../workspace/policy.js'
import { imagePath, PeopleSchema, readPeople, removeImage, saveImage, type People } from '../workspace/people.js'
import { emptyVisibility, readVisibility, type Visibility } from '../workspace/visibility.js'
import { logActivity } from '../workspace/activity.js'
import { setVideoSettings, videoSettings } from '../workspace/video-settings.js'

export const FEATURE = 'share'
const scrypt = promisify(scryptCb) as (password: string, salt: string, len: number) => Promise<Buffer>
/** The events file stops growing past this; a share page cannot fill the disk. */
export const EVENTS_CAP = 20 * 1024 * 1024
export const EVENTS_FILE = 'share-events.jsonl'

/**
 * What shares announce for other features (integrations' webhooks): `shared` after a share is saved (`created` true
 * when it is new), `event` after a view event is appended. Each names its library's data folder, so a listener hears
 * only its own app's. Listeners must not throw.
 */
export const shareNews = new EventEmitter<{
  shared: [dataDir: string, recordingId: string, share: Share, created: boolean]
  event: [dataDir: string, recordingId: string, event: ShareEvent]
  /** A recording stopped being shared (the relay feature takes its public copy down). */
  stopped: [dataDir: string, recordingId: string]
}>()

export class ShareError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const LINK_RULE = { anyone: 'everyone', owner: 'person', groups: 'person', nobody: 'nobody' } as const
const NETWORK_LINKS = { everyone: 'anyone', person: 'owner', nobody: 'nobody' } as const

/** The workspace's policy and people as share applies them (model.ts PolicySchema). */
export function policyView(rules: Policy, people: People, visibility: Visibility = emptyVisibility()): SharePolicy {
  const active = people.people.filter((p) => p.active)
  const groups: Record<string, string[]> = {}
  for (const p of active) for (const g of p.groups) (groups[g] ??= []).push(p.email)
  return {
    roles: Object.fromEntries(active.map((p) => [p.email, p.role])),
    visibility,
    linkPrivacy: LINK_RULE[rules.networkLinks],
    downloads: rules.downloads,
    privatePreview: rules.previews === 'all',
    domains: rules.gatedAccess === 'domains' ? rules.allowedDomains : [],
    rules,
    known: active.map((p) => p.email),
    inactive: people.people.filter((p) => !p.active).map((p) => p.email),
    groups,
  }
}

/** The workspace's branding as share pages show it; a recording with the branded player off shows FormRec's own (content.ts). */
export function brandingView(_rules: Policy, b: WorkspaceBranding): Branding {
  return { accent: b.accent ?? '', name: b.name, hideBranding: b.hideFormrec, logo: b.logo !== null }
}

/**
 * The settings share works with: its own stored part, the workspace's policy and branding as views, and the new-link
 * defaults the workspace owns (expiry, view counts, and the privacy when the workspace names one).
 */
export async function readSettings(dataDir: string): Promise<Settings> {
  const stored = (await readFeatureJson(dataDir, FEATURE, 'settings', StoredSettingsSchema)) ?? StoredSettingsSchema.parse({})
  const [rules, brand, people, visibility] = await Promise.all([
    policy(dataDir), branding(dataDir), readPeople(dataDir).catch(() => PeopleSchema.parse({})), readVisibility(dataDir).catch(() => emptyVisibility()),
  ])
  const privacy = rules.defaultPrivacy === 'network' ? 'link' : rules.defaultPrivacy === 'people' ? 'people' : rules.defaultPrivacy === 'workspace' ? 'workspace' : stored.defaults.privacy
  return SettingsSchema.parse({
    ...stored,
    defaults: {
      ...stored.defaults, privacy, expiryDays: rules.linkExpiryDefaultDays ?? 0,
      showViews: rules.recordingDefaults.viewCounts, speed: rules.recordingDefaults.speed, download: rules.recordingDefaults.download,
    },
    policy: policyView(rules, people, visibility),
    branding: brandingView(rules, brand),
  })
}

/**
 * Save share's own settings. The policy, branding and workspace-owned defaults in value are views: a field that differs
 * from what readSettings gave is written to the workspace (its one owner), so older callers of PUT /api/share/settings
 * still work; unchanged views write nothing.
 */
export async function writeSettings(dataDir: string, value: Settings): Promise<Settings> {
  const now = await readSettings(dataDir)
  const patch: PolicyPatch = {}
  const p = value.policy
  const c = now.policy
  if (p.linkPrivacy !== c.linkPrivacy) patch.networkLinks = NETWORK_LINKS[p.linkPrivacy]
  if (p.downloads !== c.downloads) patch.downloads = p.downloads
  if (p.privatePreview !== c.privatePreview) patch.previews = p.privatePreview ? 'all' : 'public'
  if (p.domains.join() !== c.domains.join()) {
    patch.allowedDomains = p.domains
    if (p.domains.length > 0) patch.gatedAccess = 'domains'
  }
  if (value.defaults.expiryDays !== now.defaults.expiryDays) patch.linkExpiryDefaultDays = value.defaults.expiryDays > 0 ? value.defaults.expiryDays : null
  const changedDefaults: Partial<Policy['recordingDefaults']> = {}
  if (value.defaults.showViews !== now.defaults.showViews) changedDefaults.viewCounts = value.defaults.showViews
  if (value.defaults.speed !== now.defaults.speed) changedDefaults.speed = value.defaults.speed
  if (value.defaults.download !== now.defaults.download) changedDefaults.download = value.defaults.download
  if (Object.keys(changedDefaults).length > 0) patch.recordingDefaults = changedDefaults
  if (value.defaults.privacy !== now.defaults.privacy && c.rules.defaultPrivacy !== 'private') {
    patch.defaultPrivacy = value.defaults.privacy === 'link' ? 'network' : value.defaults.privacy === 'people' ? 'people' : value.defaults.privacy === 'workspace' ? 'workspace' : 'private'
  }
  if (Object.keys(patch).length > 0) {
    const { changed } = await setPolicy(dataDir, patch)
    if (changed.length) await logActivity(dataDir, { actor: 'owner', action: 'policy-changed', target: 'policy', detail: `${changed.join(', ')} (from Sharing)` })
  }
  const b = value.branding
  const was = now.branding
  if (b.accent !== was.accent || b.name !== was.name || b.hideBranding !== was.hideBranding) {
    await setBranding(dataDir, { accent: b.accent || null, name: b.name, hideFormrec: b.hideBranding })
    await logActivity(dataDir, { actor: 'owner', action: 'branding-changed', detail: 'from Sharing' })
  }
  if (was.logo && !b.logo) {
    await removeImage(dataDir, 'logo')
    await setBranding(dataDir, { logo: null })
  }
  await writeFeatureJson(dataDir, FEATURE, 'settings', StoredSettingsSchema, StoredSettingsSchema.parse(value))
  return readSettings(dataDir)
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

const DAY_MS = 86_400_000

/**
 * The expiry a saved share gets under the workspace's rules (clampExpiry): a new share starts from the workspace's
 * default; a change asks for days or a date; none is ever past the maximum.
 */
function expiryFor(rules: Policy, old: Share | undefined, input: ShareInput, now: Date): string | null {
  const at = (days: number | null): string | null => (days === null ? null : new Date(now.getTime() + days * DAY_MS).toISOString())
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null) return at(clampExpiry(rules, null))
    const asked = Math.max(1, Math.ceil((Date.parse(input.expiresAt) - now.getTime()) / DAY_MS))
    return clampExpiry(rules, asked) === asked ? input.expiresAt : at(clampExpiry(rules, asked))
  }
  if (input.expiresInDays !== undefined) return at(clampExpiry(rules, input.expiresInDays === 0 ? null : input.expiresInDays))
  if (old) return old.expiresAt
  return at(clampExpiry(rules, undefined))
}

/**
 * Make or change a recording's share, under the workspace's policy (src/features/workspace/policy.ts, the one owner):
 * who may make link-only shares (mayCreateLink: the person is the owner, an agent over MCP is an agent; R3-09,
 * R4-33), the passcode rule for open links (passcodePolicy), the expiry default and maximum (clampExpiry), and the
 * new-share defaults (privacy, view counts). Each new or changed share is logged in the workspace's activity log.
 */
export async function saveShare(library: Library, recordingId: string, input: ShareInput, by: 'person' | 'agent', now = new Date(), actor?: string): Promise<Share> {
  if (!(await library.exists(recordingId))) throw new ShareError(404, 'no such recording')
  const settings = await readSettings(library.dataDir)
  const rules = settings.policy.rules
  const old = await getShare(library, recordingId)
  const d = settings.defaults
  const privacy = input.privacy ?? old?.privacy ?? d.privacy
  if (privacy === 'link' && old?.privacy !== 'link') {
    const may = mayCreateLink(rules, 'network', { kind: by === 'person' ? 'owner' : 'agent' })
    if (!may.ok) throw new ShareError(403, `Sharing policy: ${may.reason}; use a password or specific people.`)
  }
  if (privacy === 'link' && rules.requirePasscode) throw new ShareError(403, 'Sharing policy: this library requires a passcode on every open link; use a password share.')
  if (privacy === 'password' && (input.password || !old?.password)) {
    const pc = passcodeAllowed(rules, input.password)
    if (!pc.ok) throw new ShareError(input.password ? 400 : 403, `Sharing policy: ${pc.reason}.`)
  }
  const password = input.password ? await hashPassword(input.password) : old?.password
  if (privacy === 'password' && !password) throw new ShareError(400, 'a password share needs a password')
  const people = input.people ?? old?.people ?? []
  const domains = input.domains ?? old?.domains ?? []
  const groups = input.groups ?? old?.groups ?? []
  if (privacy === 'people' && people.length === 0 && domains.length === 0 && groups.length === 0 && settings.policy.domains.length === 0) {
    throw new ShareError(400, 'a people share needs at least one email address, domain or group')
  }
  const expiresAt = expiryFor(rules, old, input, now)
  // Speed, download and view counts are the recording's own settings (workspace/video-settings.ts), which took the
  // workspace's defaults when it was saved; what the person gave here overrides them for this recording.
  const asked = {
    ...(input.download === undefined ? {} : { download: input.download }),
    ...(input.showViews === undefined ? {} : { viewCounts: input.showViews }),
    ...(input.speed === undefined ? {} : { speed: input.speed }),
  }
  const own = Object.keys(asked).length > 0 ? await setVideoSettings(library, recordingId, asked) : await videoSettings(library, recordingId)
  const share: Share = ShareSchema.parse({
    shareId: old?.shareId ?? randomBytes(16).toString('base64url').slice(0, 22),
    createdAt: old?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
    by: old?.by ?? by,
    owner: old ? old.owner : actor,
    privacy,
    password,
    people,
    domains,
    groups,
    message: input.message ?? old?.message ?? '',
    expiresAt,
    requireEmail: input.requireEmail ?? old?.requireEmail ?? d.requireEmail,
    download: own.download,
    showViews: own.viewCounts,
    speed: own.speed,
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
  await logActivity(library.dataDir, { actor: actor ?? (by === 'agent' ? 'agent' : 'owner'), action: old ? 'share-changed' : 'shared', target: recordingId, detail: share.privacy }, now)
  shareNews.emit('shared', library.dataDir, recordingId, share, !old)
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
  if (share) await logActivity(library.dataDir, { actor: 'owner', action: 'unshared', target: recordingId })
  shareNews.emit('stopped', library.dataDir, recordingId)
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
  await appendText(file, `${JSON.stringify(event)}\n`)
  shareNews.emit('event', library.dataDir, recordingId, event)
  return true
}

export async function readEvents(library: Library, recordingId: string): Promise<ShareEvent[]> {
  const text = await readText(path.join(library.folder(recordingId), EVENTS_FILE)).catch(() => '')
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
    const value = ListenerFileSchema.parse(JSON.parse(await readText(path.join(await featureDir(dataDir, FEATURE), 'listener.json'))))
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

/** The workspace's logo (Settings, Branding owns it); a path that does not exist when there is none. */
export async function logoFile(dataDir: string): Promise<string> {
  return (await imagePath(dataDir, 'logo', (await branding(dataDir)).logo)) ?? path.join(await featureDir(dataDir, FEATURE), 'no-logo.png')
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const LOGO_LIMIT = 512 * 1024

/** PUT /api/share/logo, kept for older callers: the PNG becomes the workspace's logo. */
export async function saveLogo(dataDir: string, bytes: Buffer): Promise<void> {
  if (bytes.length > LOGO_LIMIT) throw new ShareError(413, 'the logo is larger than 512 KB')
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG)) throw new ShareError(400, 'the logo must be a PNG')
  await setBranding(dataDir, { logo: await saveImage(dataDir, 'logo', bytes) })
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

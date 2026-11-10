/**
 * The team library's operations on this computer, shared by its routes: push the space directory to the relay (owner),
 * pull the Team index (any enrolled key), publish a recording into a team space (add or move), Save a copy of a team
 * recording into this library, hand a leaving person's relay recordings to the receiver, and the folder sync of the
 * synced spaces. Nothing here knows about HTTP.
 */
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { RecordingSchema } from '../../model/recording.js'
import { allowed } from '../../relay/allow.js'
import { newId } from '../../store/library.js'
import { readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import type { LibraryStore } from '../library/store.js'
import { deviceIdentity, listConflicts, syncFolder, type FolderSync } from '../library/sync-folder.js'
import { OrgSchema } from '../library/model.js'
import { clientFor, publishRecording, type RelayEnv } from '../relay/publish.js'
import { RelayHttpError } from '../relay/client.js'
import { readConnection } from '../relay/state.js'
import { getShare, saveShare } from '../share/store.js'
import { FEATURE_ID, FollowSchema, LinkSchema, type Follow } from './model.js'

const TeamItemSchema = z.object({
  id: z.string(), shareId: z.string(), title: z.string(), summary: z.string().default(''), durationMs: z.number().default(0),
  owner: z.string().nullable(), updatedAt: z.string(), spaces: z.array(z.string()), poster: z.string().nullable(), mine: z.boolean().default(false),
})
const TeamSpaceSchema = z.object({ id: z.string(), name: z.string(), visibility: z.enum(['open', 'closed']), members: z.number() })
const IndexSchema = z.object({ spaces: z.array(TeamSpaceSchema), items: z.array(TeamItemSchema) })
export type TeamItem = z.infer<typeof TeamItemSchema>
export type TeamIndex = z.infer<typeof IndexSchema>

export type TeamEnv = RelayEnv

export async function readFollow(dataDir: string): Promise<Follow> {
  return (await readFeatureJson(dataDir, FEATURE_ID, 'follow', FollowSchema).catch(() => undefined)) ?? FollowSchema.parse({})
}
const writeFollow = (dataDir: string, value: Follow): Promise<Follow> => writeFeatureJson(dataDir, FEATURE_ID, 'follow', FollowSchema, value)
const readCache = (dataDir: string): Promise<TeamIndex | undefined> => readFeatureJson(dataDir, FEATURE_ID, 'team', IndexSchema).catch(() => undefined)

/** Follow or stop following a team space (a relay space or a synced folder space) on this computer. */
export async function setFollowed(dataDir: string, spaceId: string, followed: boolean): Promise<Follow> {
  const f = await readFollow(dataDir)
  const rest = f.unfollowed.filter((s) => s !== spaceId)
  return writeFollow(dataDir, { ...f, unfollowed: followed ? rest : [...rest, spaceId] })
}

// The directory the owner pushes -----------------------------------------------------------------------------------

/** The spaces as the relay needs them: id, name, open or closed, and the members' emails (a name that is not an email is local only). */
export async function directoryOf(dataDir: string): Promise<{ id: string; name: string; visibility: 'open' | 'closed'; members: string[]; admins: string[] }[]> {
  const org = (await readFeatureJson(dataDir, 'library', 'organisation', OrgSchema).catch(() => undefined))?.spaces ?? []
  const emails = (list: string[]): string[] => [...new Set(list.map((m) => m.trim().toLowerCase()).filter((m) => /^[^@\s]+@[^@\s]+$/.test(m)))]
  return org.filter((s) => !s.archived).map((s) => ({ id: s.id, name: s.name, visibility: s.visibility, members: emails(s.members), admins: emails(s.admins) }))
}

/** Push the space directory to the relay when it changed (owner key). Returns whether it was sent. */
export async function pushDirectory(env: TeamEnv): Promise<boolean> {
  const conn = await readConnection(env.dataDir)
  if (!conn?.owner) return false
  const spaces = await directoryOf(env.dataDir)
  const hash = createHash('sha256').update(JSON.stringify(spaces)).digest('hex')
  const f = await readFollow(env.dataDir)
  if (f.directoryHash === hash) return false
  const { client } = await clientFor(env)
  await client.json('PUT', '/relay-api/team/spaces', { spaces })
  await writeFollow(env.dataDir, { ...(await readFollow(env.dataDir)), directoryHash: hash })
  return true
}

// The Team index ---------------------------------------------------------------------------------------------------

/** Pull the spaces this key may see and what is in them; remember the answer and when it came. */
export async function refreshTeam(env: TeamEnv): Promise<TeamIndex> {
  try {
    const { client } = await clientFor(env)
    const index = IndexSchema.parse(await client.json('GET', '/relay-api/team/index'))
    await writeFeatureJson(env.dataDir, FEATURE_ID, 'team', IndexSchema, index)
    await writeFollow(env.dataDir, { ...(await readFollow(env.dataDir)), lastIndex: env.now().toISOString(), lastError: undefined })
    return index
  } catch (error) {
    await writeFollow(env.dataDir, { ...(await readFollow(env.dataDir)), lastError: { at: env.now().toISOString(), message: (error as Error).message.slice(0, 400) } }).catch(() => undefined)
    throw error
  }
}

export interface TeamView {
  connected: boolean
  url?: string
  lastIndex?: string
  lastError?: { at: string; message: string }
  spaces: (TeamIndex['spaces'][number] & { followed: boolean })[]
  items: (TeamItem & { link: string; embed: string; savedAs?: string })[]
}

/** The copies already saved here, by the relay recording they came from. */
async function copiesHere(env: Pick<TeamEnv, 'library'>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const rec of await env.library.list()) {
    const link = await readSidecar(env.library, rec.id, FEATURE_ID, LinkSchema).catch(() => undefined)
    if (link?.copyOf) out.set(link.copyOf.recordingId, rec.id)
  }
  return out
}

/** What the Team view shows: followed spaces only, newest first, each with its play link and whether a copy is saved. */
export async function teamView(env: TeamEnv, refresh = false): Promise<TeamView> {
  const conn = await readConnection(env.dataDir)
  if (!conn) return { connected: false, spaces: [], items: [] }
  let index = await readCache(env.dataDir)
  if (refresh || !index) index = await refreshTeam(env).catch(() => index ?? { spaces: [], items: [] })
  const f = await readFollow(env.dataDir)
  const followed = (id: string): boolean => !f.unfollowed.includes(id)
  const saved = await copiesHere(env)
  const items = index.items
    .filter((i) => i.spaces.some(followed))
    .map((i) => ({ ...i, link: `${conn.url}/v/${i.shareId}`, embed: `${conn.url}/e/${i.shareId}`, ...(saved.has(i.id) ? { savedAs: saved.get(i.id)! } : {}) }))
  return { connected: true, url: conn.url, ...(f.lastIndex ? { lastIndex: f.lastIndex } : {}), ...(f.lastError ? { lastError: f.lastError } : {}), spaces: index.spaces.map((s) => ({ ...s, followed: followed(s.id) })), items }
}

// Publishing into a team space ---------------------------------------------------------------------------------------

/**
 * Publish a recording to the relay as this computer's key and put it in a team space. `add` shares it to the space as
 * well as wherever it already sits; `move` makes the space its one home (Loom's rule, R4-08). A recording that is not
 * shared yet gets a share for the workspace first: a team space is for the workspace's people.
 */
export async function publishToSpace(env: TeamEnv, recordingId: string, spaceId: string, mode: 'add' | 'move' | 'remove'): Promise<{ spaces: string[]; link: string }> {
  if (!(await env.library.exists(recordingId))) throw new RelayHttpError(404, `no recording ${recordingId}`)
  const { client } = await clientFor(env)
  if (!(await getShare(env.library, recordingId))) await saveShare(env.library, recordingId, { privacy: 'workspace' }, 'person', env.now())
  const published = await publishRecording(env, recordingId)
  const out = await client.json<{ spaces: string[] }>('PUT', `/relay-api/team/recordings/${encodeURIComponent(recordingId)}/spaces`, { spaces: [spaceId], mode })
  return { spaces: out.spaces, link: published.link }
}

// Save a copy ------------------------------------------------------------------------------------------------------

/**
 * Pull a team recording's full shared files into this library as a recording of its own. The copy has a new id, no
 * owner and no share; its teamsync.json keeps a link to the origin on the relay.
 */
export async function saveCopy(env: TeamEnv, relayRecordingId: string): Promise<{ id: string; title: string }> {
  const { client, url } = await clientFor(env)
  const base = `/relay-api/team/recordings/${encodeURIComponent(relayRecordingId)}`
  const manifest = z.object({ id: z.string(), shareId: z.string(), title: z.string(), owner: z.string().nullable(), files: z.record(z.string(), z.object({ sha256: z.string(), bytes: z.number() })) }).parse(await client.json('GET', base))
  const names = Object.keys(manifest.files).filter((n) => allowed(n) && !/^engage-reply-/.test(n))
  if (!names.includes('recording.json')) throw new RelayHttpError(502, 'the relay has no recording.json for this recording')
  const id = newId(manifest.title, env.now())
  const folder = await env.library.prepare(id)
  try {
    for (const name of names.filter((n) => n !== 'recording.json')) {
      const got = await client.downloadTo(`${base}/files/${encodeURIComponent(name)}`, path.join(folder, name))
      if (got !== manifest.files[name]!.sha256) throw new RelayHttpError(502, `${name} did not arrive intact; try again`)
    }
    // Not hash-checked: the relay rewrites recording.json to name its owner after the publish, so the manifest's hash is the creator's.
    const raw = await client.download(`${base}/files/recording.json`)
    const rec = RecordingSchema.parse(JSON.parse(raw.toString('utf8')))
    const copy = { ...rec, id }
    delete copy.owner
    await env.library.save(copy)
    await writeSidecar(env.library, id, FEATURE_ID, LinkSchema, { teamsync: 1, copyOf: { relay: url, recordingId: manifest.id, shareId: manifest.shareId, owner: manifest.owner, title: manifest.title, copiedAt: env.now().toISOString() } })
    return { id, title: rec.title }
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}

// Someone leaves -----------------------------------------------------------------------------------------------------

export interface HandOver { moved: string[]; revoked: string[]; pending?: boolean; error?: string; skipped?: string }

async function transferOnRelay(env: Pick<TeamEnv, 'dataDir' | 'now' | 'fetch'>, from: string, to: string | undefined): Promise<{ moved: string[]; revoked: string[] }> {
  const { client } = await clientFor(env)
  return client.json('POST', '/relay-api/team/transfer', { from, ...(to ? { to } : {}), revoke: true })
}

/**
 * A member was deleted: their relay recordings move to the receiver (links unchanged) and their key is revoked, in one
 * call the relay does itself. Only the owner key may do this. If the relay cannot be reached it is remembered and retried
 * on the next sync (retryHandOvers), so a deletion never leaves the key alive.
 */
export async function handOver(env: Pick<TeamEnv, 'dataDir' | 'now' | 'fetch'>, from: string, to: string | undefined): Promise<HandOver> {
  const conn = await readConnection(env.dataDir)
  if (!conn) return { moved: [], revoked: [], skipped: 'this computer is not connected to a relay' }
  if (!conn.owner) return { moved: [], revoked: [], skipped: 'only the computer holding the relay\'s owner key can hand recordings over' }
  try {
    return await transferOnRelay(env, from, to)
  } catch (error) {
    if (error instanceof RelayHttpError && error.status < 500 && error.status !== 401) return { moved: [], revoked: [], error: error.message }
    const f = await readFollow(env.dataDir)
    await writeFollow(env.dataDir, { ...f, pendingTransfers: [...f.pendingTransfers.filter((p) => p.from !== from), { from, to: to ?? '' }] })
    return { moved: [], revoked: [], pending: true, error: (error as Error).message }
  }
}

/** Try the hand-overs the relay could not take earlier. Returns the people done. */
export async function retryHandOvers(env: Pick<TeamEnv, 'dataDir' | 'now' | 'fetch'>): Promise<string[]> {
  const f = await readFollow(env.dataDir)
  const done: string[] = []
  for (const p of f.pendingTransfers) {
    try {
      await transferOnRelay(env, p.from, p.to || undefined)
      done.push(p.from)
    } catch (error) {
      if (error instanceof RelayHttpError && error.status < 500 && error.status !== 401) done.push(p.from)
    }
  }
  if (done.length > 0) await writeFollow(env.dataDir, { ...(await readFollow(env.dataDir)), pendingTransfers: f.pendingTransfers.filter((p) => !done.includes(p.from)) })
  return done
}

// Folder-synced spaces -----------------------------------------------------------------------------------------------

/** Sync every followed synced space with its folder; one that fails does not stop the others. */
export async function syncFolders(store: LibraryStore): Promise<Record<string, FolderSync | { error: string }>> {
  const f = await readFollow(store.dataDir)
  const out: Record<string, FolderSync | { error: string }> = {}
  for (const space of (await store.org()).spaces) {
    if (space.kind !== 'synced' || space.archived || f.unfollowed.includes(space.id)) continue
    try {
      out[space.id] = await syncFolder(store, space)
    } catch (error) {
      out[space.id] = { error: (error as Error).message }
    }
  }
  return out
}

export interface TeamStatus {
  connected: boolean
  url?: string
  device: { id: string; name: string }
  followed: { id: string; name: string; kind: 'relay' | 'folder'; followed: boolean; visibility: 'open' | 'closed'; syncPath?: string; syncedAt?: string }[]
  lastIndex?: string
  lastError?: { at: string; message: string }
  pendingTransfers: string[]
  conflicts: Awaited<ReturnType<typeof listConflicts>>
}

/** Settings, Library: which team spaces this computer follows, the last sync of each, and the conflicts waiting. */
export async function teamStatus(env: TeamEnv, store: LibraryStore): Promise<TeamStatus> {
  const conn = await readConnection(env.dataDir)
  const f = await readFollow(env.dataDir)
  const cache = await readCache(env.dataDir)
  const followed = (id: string): boolean => !f.unfollowed.includes(id)
  const rows: TeamStatus['followed'] = []
  const folderIds = new Set<string>()
  for (const s of (await store.org()).spaces) {
    if (s.kind !== 'synced' || s.archived) continue
    folderIds.add(s.id)
    rows.push({ id: s.id, name: s.name, kind: 'folder', followed: followed(s.id), visibility: s.visibility, ...(s.syncPath ? { syncPath: s.syncPath } : {}), ...(s.syncedAt ? { syncedAt: s.syncedAt } : {}) })
  }
  if (conn) for (const s of cache?.spaces ?? []) if (!folderIds.has(s.id)) rows.push({ id: s.id, name: s.name, kind: 'relay', followed: followed(s.id), visibility: s.visibility, ...(f.lastIndex ? { syncedAt: f.lastIndex } : {}) })
  return {
    connected: Boolean(conn), ...(conn ? { url: conn.url } : {}), device: await deviceIdentity(env.dataDir), followed: rows,
    ...(f.lastIndex ? { lastIndex: f.lastIndex } : {}), ...(f.lastError ? { lastError: f.lastError } : {}),
    pendingTransfers: f.pendingTransfers.map((p) => p.from), conflicts: await listConflicts(store),
  }
}

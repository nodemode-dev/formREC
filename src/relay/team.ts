/**
 * Team spaces on the relay (R4-05, R4-08, R4-27): a creator's FormRec publishes a recording as itself (its enrolled key)
 * and places it in a team space; members' FormRecs list the spaces their key may see and pull a copy. All routes are
 * signed like the rest of /relay-api and checked against the one permission table (workspace/roles.ts):
 *   PUT    /relay-api/team/spaces                         { spaces } the owner's (or an admin's) space directory: id, name, open or closed, members, admins
 *   GET    /relay-api/team/index                          the spaces this key may see and the recordings placed in them
 *   PUT    /relay-api/team/recordings/:id/spaces          { spaces, mode: add | move | remove } where a published recording sits
 *   GET    /relay-api/team/recordings/:id                 the files of a recording this key may see, with their hashes
 *   GET    /relay-api/team/recordings/:id/files/:name     one of those files (unsealed), for "Save a copy"
 *   POST   /relay-api/team/transfer                       { from, to, revoke? } (owner key) a leaving person's recordings change hands, their keys are revoked
 * A closed space is seen only by its members, its admins, admin keys and the owner key; an open space by every enrolled
 * key. Sharing adds a recording to a space, moving makes that space its one home (Loom's rule, R4-08). Placements and
 * the directory live in <data>/teamsync/ on the relay.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { RecordingSchema } from '../model/recording.js'
import { sendFile, TYPES } from '../server/files.js'
import { sendJson } from '../server/http.js'
import { readFeatureJson, writeFeatureJson } from '../features/store.js'
import { ORG_ID } from '../features/library/model.js'
import { logActivity } from '../features/workspace/activity.js'
import { setRecordingOwner } from '../features/workspace/ownership.js'
import { can } from '../features/workspace/roles.js'
import { keyActor, keyRole, type RelayKey } from './auth.js'
import { readSigned, type ApiContext } from './api.js'
import { RECORDING_ID } from './allow.js'
import { RelayError } from './store.js'

const FEATURE = 'teamsync'
const SpaceSchema = z.object({
  id: z.string().regex(ORG_ID),
  name: z.string().min(1).max(120),
  visibility: z.enum(['open', 'closed']),
  members: z.array(z.string().max(254)).max(5000),
  admins: z.array(z.string().max(254)).max(1000),
})
export type TeamSpace = z.infer<typeof SpaceSchema>
const SpacesBody = z.object({ spaces: z.array(SpaceSchema).max(500) })
const PlacementsFile = z.object({ placements: z.record(z.string(), z.array(z.string()).max(100)).default({}) })
const PlaceBody = z.object({ spaces: z.array(z.string().regex(ORG_ID)).min(1).max(20), mode: z.enum(['add', 'move', 'remove']).default('add') })
const TransferBody = z.object({ from: z.string().trim().toLowerCase().min(3).max(254), to: z.string().trim().toLowerCase().min(1).max(254).optional(), revoke: z.boolean().default(true) })

/** Files a copy never takes: this relay's own bookkeeping and the share record (the copy gets its own). */
const NOT_COPIED = /^(share|workspace|engage)\.json$|^relay-manifest\.json$|^relay-tombstones\.json$|^share-events\.jsonl$/
const POSTERS = ['share-poster.jpg', 'edit-thumb.png', 'documents-poster.png']

const chains = new Map<string, Promise<unknown>>()
/** One change at a time per relay data folder. */
function serial<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  const run = (chains.get(dataDir) ?? Promise.resolve()).then(work)
  chains.set(dataDir, run.catch(() => undefined))
  return run
}

async function readSpaces(dataDir: string): Promise<TeamSpace[]> {
  return (await readFeatureJson(dataDir, FEATURE, 'spaces', z.object({ spaces: z.array(SpaceSchema) })).catch(() => undefined))?.spaces ?? []
}

async function readPlacements(dataDir: string): Promise<Record<string, string[]>> {
  return (await readFeatureJson(dataDir, FEATURE, 'placements', PlacementsFile).catch(() => undefined))?.placements ?? {}
}

/** Whether a key may see a space: the owner key, admin keys, every key for an open space, members and admins of a closed one. */
export function maySeeSpace(key: RelayKey, space: TeamSpace): boolean {
  if (key.owner || keyRole(key) === 'admin' || space.visibility === 'open') return true
  const email = key.email?.toLowerCase()
  return email !== undefined && [...space.members, ...space.admins].some((m) => m.toLowerCase() === email)
}

async function visibleSpaces(ctx: ApiContext, key: RelayKey): Promise<TeamSpace[]> {
  return (await readSpaces(ctx.dataDir)).filter((s) => maySeeSpace(key, s))
}

/** The spaces of a published recording this key may see (empty: it may not see the recording through the team). */
async function seenIn(ctx: ApiContext, key: RelayKey, id: string): Promise<string[]> {
  const placed = (await readPlacements(ctx.dataDir))[id] ?? []
  const seen = new Set((await visibleSpaces(ctx, key)).map((s) => s.id))
  return placed.filter((s) => seen.has(s))
}

function need(key: RelayKey, action: 'upload' | 'manage-spaces'): void {
  if (!can(keyRole(key), action)) throw new RelayError(403, `this key is a ${keyRole(key)} key and may not do this (${action})`)
}

async function index(ctx: ApiContext, key: RelayKey): Promise<unknown> {
  const spaces = await visibleSpaces(ctx, key)
  const ids = new Set(spaces.map((s) => s.id))
  const keys = await ctx.auth.keys()
  const items = []
  for (const [id, placed] of Object.entries(await readPlacements(ctx.dataDir))) {
    const mine = placed.filter((s) => ids.has(s))
    if (mine.length === 0) continue
    const manifest = await ctx.store.manifest(id)
    const rec = manifest ? await ctx.store.library.get(id).catch(() => undefined) : undefined
    if (!manifest || !rec) continue
    const by = keys.find((k) => k.keyId === manifest.publishedBy)
    items.push({
      id, shareId: manifest.shareId, title: rec.title, summary: rec.summary, durationMs: rec.durationMs,
      owner: rec.owner ?? (by?.owner ? 'owner' : by?.email ?? by?.name ?? 'owner'),
      updatedAt: manifest.publishedAt, spaces: mine, poster: POSTERS.find((n) => manifest.files[n]) ?? null, mine: manifest.publishedBy === key.keyId,
    })
  }
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return { spaces: spaces.map((s) => ({ id: s.id, name: s.name, visibility: s.visibility, members: s.members.length })), items }
}

async function place(ctx: ApiContext, req: IncomingMessage, key: RelayKey, id: string): Promise<unknown> {
  need(key, 'upload')
  const body = await readSigned(req, PlaceBody)
  const manifest = await ctx.store.manifest(id)
  if (!manifest) throw new RelayError(404, 'publish this recording to the relay first')
  if (!key.owner && keyRole(key) !== 'admin' && manifest.publishedBy !== key.keyId) throw new RelayError(403, 'another key published this recording')
  const have = await visibleSpaces(ctx, key)
  for (const s of body.spaces) if (!have.some((h) => h.id === s)) throw new RelayError(404, `no team space ${s} that this key may use`)
  if (body.mode === 'move' && body.spaces.length !== 1) throw new RelayError(400, 'a move names the one space that becomes its home')
  const spaces = await serial(ctx.dataDir, async () => {
    const all = await readPlacements(ctx.dataDir)
    const now = all[id] ?? []
    const next = body.mode === 'move' ? body.spaces : body.mode === 'add' ? [...new Set([...now, ...body.spaces])] : now.filter((s) => !body.spaces.includes(s))
    if (next.length > 0) all[id] = next
    else delete all[id]
    await writeFeatureJson(ctx.dataDir, FEATURE, 'placements', PlacementsFile, { placements: all })
    return next
  })
  await logActivity(ctx.dataDir, { actor: keyActor(key), action: `team-${body.mode}`, target: id, detail: body.spaces.join(', ') })
  return { id, spaces }
}

async function transfer(ctx: ApiContext, req: IncomingMessage, key: RelayKey): Promise<unknown> {
  if (!key.owner) throw new RelayError(403, 'only the owner key may do this')
  const body = await readSigned(req, TransferBody)
  const keys = await ctx.auth.keys()
  const gone = keys.filter((k) => !k.owner && k.email?.toLowerCase() === body.from)
  const target = body.to === undefined || body.to === 'owner' ? undefined : keys.find((k) => !k.owner && !k.revokedAt && k.email?.toLowerCase() === body.to)
  const heir = target ?? keys.find((k) => k.owner)!
  const moved: string[] = []
  // Without a receiver (the person's recordings were deleted) nothing changes hands; the keys are still revoked.
  for (const m of body.to === undefined ? [] : await ctx.store.list({ keyId: key.keyId, owner: true })) {
    if (!gone.some((k) => k.keyId === m.publishedBy)) continue
    await ctx.store.reassign(m.id, heir.keyId)
    await setRecordingOwner(ctx.store.library, m.id, body.to === 'owner' ? undefined : body.to)
    moved.push(m.id)
  }
  const revoked: string[] = []
  if (body.revoke) for (const k of gone.filter((g) => !g.revokedAt)) { await ctx.auth.revoke(k.keyId); revoked.push(k.keyId) }
  await logActivity(ctx.dataDir, { actor: keyActor(key), action: 'team-transfer', target: body.from, detail: `${moved.length} recordings to ${body.to}; ${revoked.length} keys revoked` })
  return { moved, revoked, to: body.to }
}

export async function handleTeam(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, key: RelayKey, parts: string[]): Promise<boolean> {
  const method = req.method ?? 'GET'
  const [, , a, b, c, d] = parts
  if (a === 'spaces' && !b && method === 'PUT') {
    need(key, 'manage-spaces')
    const { spaces } = await readSigned(req, SpacesBody, 4 * 1024 * 1024)
    await serial(ctx.dataDir, () => writeFeatureJson(ctx.dataDir, FEATURE, 'spaces', z.object({ spaces: z.array(SpaceSchema) }), { spaces }))
    sendJson(res, 200, { spaces: spaces.length })
    return true
  }
  if (a === 'index' && !b && method === 'GET') {
    sendJson(res, 200, await index(ctx, key))
    return true
  }
  if (a === 'transfer' && !b && method === 'POST') {
    sendJson(res, 200, await transfer(ctx, req, key))
    return true
  }
  if (a !== 'recordings' || !b) return false
  if (!RECORDING_ID.test(b)) throw new RelayError(404, 'no such recording')
  if (c === 'spaces' && !d && method === 'PUT') {
    sendJson(res, 200, await place(ctx, req, key, b))
    return true
  }
  if (method !== 'GET') return false
  if (!key.owner && (await seenIn(ctx, key, b)).length === 0) throw new RelayError(404, 'no such recording in a team space you can see')
  const manifest = await ctx.store.manifest(b)
  if (!manifest) throw new RelayError(404, 'not published')
  if (!c) {
    const rec = RecordingSchema.parse(JSON.parse(await readFile(path.join(ctx.store.library.folder(b), 'recording.json'), 'utf8')))
    const files = Object.fromEntries(Object.entries(manifest.files).filter(([n]) => !NOT_COPIED.test(n)))
    sendJson(res, 200, { id: b, shareId: manifest.shareId, title: rec.title, owner: rec.owner ?? null, publishedAt: manifest.publishedAt, files })
    return true
  }
  if (c === 'files' && d) {
    if (!manifest.files[d] || NOT_COPIED.test(d)) throw new RelayError(404, 'no such file')
    await sendFile(req, res, path.join(ctx.store.library.folder(b), d), TYPES[path.extname(d)] ?? 'application/octet-stream')
    return true
  }
  return false
}

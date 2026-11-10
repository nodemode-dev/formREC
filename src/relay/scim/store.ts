/**
 * What SCIM provisioning keeps on the relay (<data>/sso/scim.json, 0600): the users and groups an identity provider
 * pushed, each with a revision, and the one rule that turns them into workspace people.
 *  - A SCIM user is one workspace person, identified by userName (an email address). The person's role is the user's
 *    extension attribute `role` (admin, creator, viewer or default), else the highest role a group of theirs maps to
 *    (settings.groupRoles, by group display name), else the SCIM default role (viewer).
 *  - A SCIM group is one workspace group (workspace/people.ts Group); its members get its id in their `groups`.
 *  - Every change writes the relay's copy of the people (people.json, via "idp") in the same step, ends a deactivated
 *    person's sessions on the relay at once, and bumps `rev`. The owner's computer pulls what is newer than the
 *    revision it applied (GET /relay-api/workspace?scimSince=N, sync.ts) and acknowledges it on its next push
 *    (`scimAck`), which is how the owner's push can never undo a deprovision (api.ts mergePushed).
 */
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../../features/store.js'
import { revokeSessions } from '../../features/share/auth-store.js'
import { serial } from '../../features/sso/lock.js'
import { readSso, SSO_FEATURE, type ScimSettings } from '../../features/sso/model.js'
import { logActivity } from '../../features/workspace/activity.js'
import { idFor, readPeople, savePeople, type Group, type Person } from '../../features/workspace/people.js'
import { PersonRoleSchema, type PersonRole } from '../../features/workspace/roles.js'
import { RelayAuth } from '../auth.js'

export const MAX_USERS = 5000
export const MAX_GROUPS = 200

const Email = z.object({ value: z.string().max(254), type: z.string().max(30).optional(), primary: z.boolean().optional() })

export const ScimUserSchema = z.object({
  id: z.string(),
  externalId: z.string().max(200).optional(),
  userName: z.string().max(254),
  givenName: z.string().max(80).optional(),
  familyName: z.string().max(80).optional(),
  displayName: z.string().max(80).optional(),
  emails: z.array(Email).max(5).default([]),
  active: z.boolean().default(true),
  /** The extension attribute: the role the identity provider names (default means viewer). */
  role: PersonRoleSchema.optional(),
  created: z.string(),
  lastModified: z.string(),
  rev: z.number().int(),
  deleted: z.boolean().default(false),
})
export type ScimUser = z.infer<typeof ScimUserSchema>

export const ScimGroupSchema = z.object({
  id: z.string(),
  externalId: z.string().max(200).optional(),
  displayName: z.string().min(1).max(60),
  members: z.array(z.string()).max(MAX_USERS).default([]),
  workspaceId: z.string(),
  created: z.string(),
  lastModified: z.string(),
  rev: z.number().int(),
  deleted: z.boolean().default(false),
})
export type ScimGroup = z.infer<typeof ScimGroupSchema>

export const ScimFileSchema = z.object({
  version: z.literal(1).default(1),
  rev: z.number().int().default(0),
  users: z.array(ScimUserSchema).max(MAX_USERS + 1000).default([]),
  groups: z.array(ScimGroupSchema).max(MAX_GROUPS + 100).default([]),
})
export type ScimFile = z.infer<typeof ScimFileSchema>

export class ScimError extends Error {
  constructor(readonly status: number, readonly scimType: string | undefined, message: string) {
    super(message)
  }
}

export async function readScim(dataDir: string): Promise<ScimFile> {
  return (await readFeatureJson(dataDir, SSO_FEATURE, 'scim', ScimFileSchema)) ?? ScimFileSchema.parse({})
}

const RANK: Record<PersonRole, number> = { viewer: 0, creator: 1, admin: 2 }

export function liveGroupsOf(file: ScimFile, userId: string): ScimGroup[] {
  return file.groups.filter((g) => !g.deleted && g.members.includes(userId))
}

/** The role a SCIM user has: the extension attribute, else the highest mapped group role, else the default. */
export function effectiveRole(user: ScimUser, file: ScimFile, settings: ScimSettings): PersonRole {
  if (user.role) return user.role
  let best: PersonRole | undefined
  for (const g of liveGroupsOf(file, user.id)) {
    const role = settings.groupRoles[g.displayName.toLowerCase()]
    if (role && (best === undefined || RANK[role] > RANK[best])) best = role
  }
  return best ?? settings.defaultRole
}

export const personNameOf = (u: ScimUser): string =>
  (u.displayName?.trim() || [u.givenName, u.familyName].filter(Boolean).join(' ').trim() || u.userName.split('@')[0] || 'Member').slice(0, 80)

/** What the owner's computer needs to know about one SCIM user. */
export interface ScimPerson { email: string; name: string; role: PersonRole; active: boolean; groups: string[]; deleted: boolean; rev: number }

export function scimPerson(u: ScimUser, file: ScimFile, settings: ScimSettings): ScimPerson {
  return {
    email: u.userName.toLowerCase(),
    name: personNameOf(u),
    role: effectiveRole(u, file, settings),
    active: u.active && !u.deleted,
    groups: liveGroupsOf(file, u.id).map((g) => g.workspaceId),
    deleted: u.deleted,
    rev: u.rev,
  }
}

/** What changed since a revision (the pull): the users newer than it and every group. */
export async function scimDelta(dataDir: string, since: number): Promise<{ rev: number; users: ScimPerson[]; groups: { id: string; name: string; deleted: boolean; rev: number }[] }> {
  const [file, config] = await Promise.all([readScim(dataDir), readSso(dataDir)])
  return {
    rev: file.rev,
    users: file.users.filter((u) => u.rev > since).map((u) => scimPerson(u, file, config.scim)),
    groups: file.groups.map((g) => ({ id: g.workspaceId, name: g.displayName, deleted: g.deleted, rev: g.rev })),
  }
}

export async function scimCounts(dataDir: string): Promise<{ users: number; groups: number }> {
  const file = await readScim(dataDir)
  return { users: file.users.filter((u) => !u.deleted).length, groups: file.groups.filter((g) => !g.deleted).length }
}

export interface Change {
  file: ScimFile
  users?: Iterable<string>
  groups?: Iterable<string>
}

/**
 * Change the SCIM file and the relay's people in one step. `work` returns the new file and which users and groups it
 * touched; users that belong to a touched group are touched too (their role may follow the group).
 */
export async function mutate<T>(dataDir: string, now: Date, work: (file: ScimFile, settings: ScimSettings) => { change: Change; result: T }): Promise<T> {
  return serial(dataDir, async () => {
    const [before, config] = await Promise.all([readScim(dataDir), readSso(dataDir)])
    const { change, result } = work(before, config.scim)
    const touchedUsers = new Set(change.users ?? [])
    const touchedGroups = new Set(change.groups ?? [])
    for (const g of before.groups.concat(change.file.groups)) if (touchedGroups.has(g.id)) for (const m of g.members) touchedUsers.add(m)
    const at = now.toISOString()
    const rev = before.rev + 1
    const stamp = <R extends { id: string; rev: number; lastModified: string }>(list: R[], touched: Set<string>): R[] => list.map((x) => (touched.has(x.id) ? { ...x, rev, lastModified: at } : x))
    const next: ScimFile = { ...change.file, rev, users: stamp(change.file.users, touchedUsers), groups: stamp(change.file.groups, touchedGroups) }
    await writeFeatureJson(dataDir, SSO_FEATURE, 'scim', ScimFileSchema, next)
    await applyToPeople(dataDir, next, config.scim, touchedUsers, touchedGroups, before, now)
    return result
  })
}

async function applyToPeople(dataDir: string, file: ScimFile, settings: ScimSettings, users: Set<string>, groups: Set<string>, before: ScimFile, now: Date): Promise<void> {
  const current = await readPeople(dataDir)
  let people = [...current.people]
  const known = new Set(file.groups.map((g) => g.workspaceId))
  const ended: string[] = []
  for (const u of file.users.filter((x) => users.has(x.id))) {
    const p = scimPerson(u, file, settings)
    const had = people.find((x) => x.email === p.email)
    const wasActive = had?.active ?? false
    if (had) {
      const next: Person = {
        ...had, name: p.name, role: p.role, active: p.active,
        groups: [...had.groups.filter((g) => !known.has(g)), ...p.groups].slice(0, 20),
        deactivatedAt: p.active ? undefined : had.deactivatedAt ?? now.toISOString(),
      }
      people = people.map((x) => (x.email === p.email ? next : x))
    } else {
      const taken = new Set(people.map((x) => x.id))
      people.push({ id: idFor(p.name, taken), name: p.name, email: p.email, groups: p.groups.slice(0, 20), active: p.active, addedAt: now.toISOString(), role: p.role, via: 'idp', ...(p.active ? {} : { deactivatedAt: now.toISOString() }) })
    }
    if (!p.active) {
      if (wasActive || before.users.find((x) => x.id === u.id)?.active) ended.push(p.email)
      await revokeSessions(dataDir, { email: p.email })
    }
  }
  let list: Group[] = [...current.groups]
  for (const g of file.groups.filter((x) => groups.has(x.id))) {
    list = list.filter((x) => x.id !== g.workspaceId)
    if (g.deleted) people = people.map((x) => (x.groups.includes(g.workspaceId) ? { ...x, groups: x.groups.filter((id) => id !== g.workspaceId) } : x))
    else list.push({ id: g.workspaceId, name: g.displayName })
  }
  await savePeople(dataDir, { ...current, people, groups: list })
  if (ended.length > 0) {
    // Their enrolled computers (relay keys made for their email) stop working too.
    const auth = new RelayAuth(dataDir, () => now)
    for (const key of await auth.keys()) if (key.email && !key.owner && !key.revokedAt && ended.includes(key.email)) await auth.revoke(key.keyId).catch(() => undefined)
  }
  for (const email of ended) await logActivity(dataDir, { actor: 'scim', action: 'person-deprovisioned', target: email, detail: 'sessions and keys ended' }, now)
  for (const u of file.users.filter((x) => users.has(x.id) && x.rev === file.rev)) {
    const was = before.users.find((x) => x.id === u.id)
    if (!was) await logActivity(dataDir, { actor: 'scim', action: 'person-provisioned', target: u.userName, detail: effectiveRole(u, file, settings) }, now)
  }
}

export function newGroupWorkspaceId(file: ScimFile, existing: readonly Group[], name: string): string {
  return idFor(name, new Set([...file.groups.map((g) => g.workspaceId), ...existing.map((g) => g.id)]))
}

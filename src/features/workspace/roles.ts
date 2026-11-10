/**
 * Roles and seats (R4-23): the owner (the person at this computer), admins, creators and viewers. Loom has Admin,
 * Creator and Creator Lite; FormRec keeps those three for the people it knows and the owner above them. The one table
 * of what each role may do is ACTIONS; every place FormRec acts for a person other than the owner asks `can()`:
 * the share servers (LAN, tunnel, relay) and the relay's enrolled keys.
 *
 * The IdP attribute values an identity provider sends (default, creator, viewer, admin) map onto the roles in
 * `roleFromAttribute`: the attribute "default" is Loom's default seat, which FormRec treats as a viewer (the seat that
 * costs nothing and can do nothing by mistake); a person is raised on purpose.
 */
import { z } from 'zod'

export const ROLES = ['owner', 'admin', 'creator', 'viewer'] as const
export type Role = (typeof ROLES)[number]
/** The roles a person (not the owner) can hold. */
export const PERSON_ROLES = ['admin', 'creator', 'viewer'] as const
export type PersonRole = (typeof PERSON_ROLES)[number]
export const RoleSchema = z.enum(ROLES)
export const PersonRoleSchema = z.enum(PERSON_ROLES)

export const ACTIONS = [
  'watch', 'comment', 'upload', 'share', 'manage-people', 'manage-policy', 'manage-branding', 'manage-spaces', 'see-all-recordings',
  'see-activity', 'delete-workspace',
] as const
export type Action = (typeof ACTIONS)[number]

const VIEWER: readonly Action[] = ['watch', 'comment']
const CREATOR: readonly Action[] = [...VIEWER, 'upload', 'share']
const ADMIN: readonly Action[] = [...CREATOR, 'manage-people', 'manage-policy', 'manage-branding', 'manage-spaces', 'see-all-recordings', 'see-activity']

/** What each role may do; the owner may do everything. */
export const PERMISSIONS: Record<Role, readonly Action[]> = {
  viewer: VIEWER,
  creator: CREATOR,
  admin: ADMIN,
  owner: [...ADMIN, 'delete-workspace'],
}

/** Whether a role may do an action. A missing role (someone the workspace does not know) may only watch. */
export function can(role: Role | undefined, action: Action): boolean {
  if (!role) return action === 'watch'
  return PERMISSIONS[role].includes(action)
}

/** The seats a role takes: creators and admins are paid seats in Loom; viewers are free. */
export function takesSeat(role: Role): boolean {
  return role === 'creator' || role === 'admin'
}

/** An IdP attribute value (case and spacing ignored) as a role; undefined for a value FormRec does not know. */
export function roleFromAttribute(value: string | undefined | null): PersonRole | undefined {
  switch ((value ?? '').trim().toLowerCase()) {
    case 'admin': return 'admin'
    case 'creator': return 'creator'
    case 'viewer':
    case 'default': return 'viewer'
    default: return undefined
  }
}

export interface Seats {
  /** Active people per role, the owner counted as one admin-level seat holder under "owner". */
  counts: Record<Role, number>
  /** Seats in use: the owner, admins and creators. */
  used: number
  /** The limit the owner set, or null for none. */
  limit: number | null
  /** 'ok', 'near' (at 90 percent), 'full' (at the limit) or 'over'. */
  state: 'ok' | 'near' | 'full' | 'over'
}

/** Count active people per role against the optional seat limit (it warns; it never removes anyone). */
export function seatsOf(people: readonly { role: Role; active: boolean }[], limit: number | null): Seats {
  const counts: Record<Role, number> = { owner: 1, admin: 0, creator: 0, viewer: 0 }
  for (const p of people) if (p.active) counts[p.role] += 1
  const used = counts.owner + counts.admin + counts.creator
  let state: Seats['state'] = 'ok'
  if (limit !== null) state = used > limit ? 'over' : used === limit ? 'full' : used >= Math.ceil(limit * 0.9) ? 'near' : 'ok'
  return { counts, used, limit, state }
}

/**
 * Taking SCIM provisioning home (R4-42, R4-35). The relay's SCIM server (src/relay/scim) keeps what the identity
 * provider pushed and turns it into people on the relay at once (a deactivated person's sessions end there); this
 * computer stays the source of truth, so it applies the same changes to its own people through the pull that
 * pullWorkspace (sync.ts) already makes: GET /relay-api/workspace?scimSince=<revision applied>. What it applied is
 * remembered as `scimRev` and sent back with the next push (`scimAck`), after which the owner's push and the relay's
 * copy agree, and until then the relay keeps the identity provider's version (api.ts mergePushed). The identity
 * provider is the authority for the people it provisions: role, active and groups follow it.
 */
import { z } from 'zod'
import { logActivity } from '../workspace/activity.js'
import { idFor, readPeople, savePeople, type Group, type Person } from '../workspace/people.js'
import { PersonRoleSchema } from '../workspace/roles.js'
import type { Connection } from './state.js'

export const ScimDeltaSchema = z.object({
  rev: z.number().int().min(0),
  users: z.array(z.object({ email: z.string(), name: z.string(), role: PersonRoleSchema, active: z.boolean(), groups: z.array(z.string()), deleted: z.boolean(), rev: z.number().int() })).default([]),
  groups: z.array(z.object({ id: z.string(), name: z.string(), deleted: z.boolean(), rev: z.number().int() })).default([]),
})
export type ScimDelta = z.infer<typeof ScimDeltaSchema>

const MAX_GROUPS = 200

export async function applyScim(env: { dataDir: string; now: () => Date }, raw: unknown, conn: Connection): Promise<Connection> {
  const parsed = ScimDeltaSchema.safeParse(raw)
  if (!parsed.success || parsed.data.rev <= conn.scimRev) return conn
  const delta = parsed.data
  const now = env.now()
  const current = await readPeople(env.dataDir)
  const gone = new Set(delta.groups.filter((g) => g.deleted).map((g) => g.id))
  const scimIds = new Set(delta.groups.map((g) => g.id))
  let groups: Group[] = current.groups.filter((g) => !gone.has(g.id))
  for (const g of delta.groups.filter((x) => !x.deleted)) {
    const name = g.name.slice(0, 60)
    if (groups.some((x) => x.id === g.id)) groups = groups.map((x) => (x.id === g.id ? { ...x, name } : x))
    else if (groups.length < MAX_GROUPS) groups.push({ id: g.id, name })
  }
  const known = new Set(groups.map((g) => g.id))
  let people: Person[] = current.people.map((p) => (p.groups.some((id) => gone.has(id)) ? { ...p, groups: p.groups.filter((id) => !gone.has(id)) } : p))
  const logs: { action: string; target: string; detail: string }[] = []
  for (const u of delta.users) {
    const active = u.active && !u.deleted
    const member = u.groups.filter((id) => known.has(id))
    const had = people.find((p) => p.email === u.email)
    if (had) {
      if (had.active && !active) logs.push({ action: 'person-deprovisioned', target: u.email, detail: 'by the identity provider' })
      const next: Person = { ...had, name: u.name, role: u.role, active, groups: [...had.groups.filter((id) => !scimIds.has(id)), ...member].slice(0, 20), deactivatedAt: active ? undefined : had.deactivatedAt ?? now.toISOString() }
      people = people.map((p) => (p.email === u.email ? next : p))
    } else {
      const taken = new Set(people.map((p) => p.id))
      people.push({ id: idFor(u.name, taken), name: u.name, email: u.email, groups: member.slice(0, 20), active, addedAt: now.toISOString(), role: u.role, via: 'idp', ...(active ? {} : { deactivatedAt: now.toISOString() }) })
      logs.push({ action: 'person-provisioned', target: u.email, detail: `${u.role} by the identity provider` })
    }
  }
  await savePeople(env.dataDir, { ...current, people, groups })
  for (const l of logs) await logActivity(env.dataDir, { actor: 'system', ...l }, now)
  return { ...conn, scimRev: delta.rev }
}

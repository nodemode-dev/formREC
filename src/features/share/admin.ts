/**
 * The workspace's admin API on every share server (R4-23, R4-39): admins, signed in through viewer sign-in, manage
 * people, policy, branding and recordings from the LAN listener or the tunnel. Every route asks the one permission
 * table (workspace/roles.ts `can`) for the signed-in person's role, and the activity log records the admin's email.
 *   GET   /s-api/admin/me                           { email, role, can }
 *   GET   /s-api/admin/people                       people, groups, seats, invitations, join requests   (manage-people)
 *   PATCH /s-api/admin/people/:id                   { role?, active? }                                   (manage-people)
 *   POST  /s-api/admin/requests/:id/approve|deny    a domain-join request ({ role? } on approve)         (manage-people)
 *   GET|PATCH /s-api/admin/policy                   the workspace policy                                 (manage-policy)
 *   PATCH /s-api/admin/branding                     the workspace branding                               (manage-branding)
 *   GET   /s-api/admin/recordings?owner=&access=    every recording with its owner and access level      (see-all-recordings)
 *   PATCH /s-api/admin/recordings/:id               { owner?, access? }                                  (see-all-recordings)
 *   GET   /s-api/admin/activity?actor=&since=&until=&format=csv   the activity log, one person or a date range  (see-activity)
 * On a relay the workspace is the owner's pushed copy (deps.readOnlyWorkspace): the reads work, the writes answer 409.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { ACCESS_LEVELS, adminChange, adminRecordings } from '../workspace/admin.js'
import { activityCsv, logActivity, readActivity } from '../workspace/activity.js'
import { approveRequest, denyRequest, listInvitations } from '../workspace/invitations.js'
import { PeopleError, PersonPatchSchema, readPeople, roleOf, updatePerson } from '../workspace/people.js'
import { BrandingPatchSchema, PolicyPatchSchema, policy, setBranding, setPolicy } from '../workspace/policy.js'
import { ACTIONS, can, PersonRoleSchema, seatsOf, type Action, type Role } from '../workspace/roles.js'
import type { ListenerDeps } from './listener.js'
import { viewerFrom } from './viewer-auth.js'

interface Actor { email: string; role: Role }

async function actorFor(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, action: Action | undefined): Promise<Actor | undefined> {
  const signed = await viewerFrom(deps, req)
  if (!signed) { sendJson(res, 401, { error: 'sign in as an admin first', signIn: true }); return undefined }
  const role = await roleOf(deps.dataDir, signed.email)
  if (!role) { sendJson(res, 403, { error: 'you are not a person of this workspace' }); return undefined }
  if (action && !can(role, action)) { sendJson(res, 403, { error: `a ${role} may not do this (${action})` }); return undefined }
  return { email: signed.email, role }
}

function readOnly(deps: ListenerDeps, res: ServerResponse): boolean {
  if (!deps.readOnlyWorkspace) return false
  sendJson(res, 409, { error: 'this server holds a copy of the workspace; change it on the owner\'s computer or its LAN address' })
  return true
}

/** /s-api/admin/... */
export async function handleAdmin(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, method: string): Promise<void> {
  const [, , kind, id, sub] = parts
  try {
    if (kind === 'me' && !id && method === 'GET') {
      const a = await actorFor(deps, req, res, undefined)
      if (a) sendJson(res, 200, { email: a.email, role: a.role, can: ACTIONS.filter((x) => can(a.role, x)) })
      return
    }
    if (kind === 'people') return await people(deps, req, res, id, method)
    if (kind === 'requests' && id && (sub === 'approve' || sub === 'deny') && method === 'POST') return await requests(deps, req, res, id, sub)
    if (kind === 'policy' && !id) return await policies(deps, req, res, method)
    if (kind === 'branding' && !id && method === 'PATCH') {
      const a = await actorFor(deps, req, res, 'manage-branding')
      if (!a || readOnly(deps, res)) return
      const b = await setBranding(deps.dataDir, BrandingPatchSchema.parse(await readJsonBody(req, 64 * 1024)))
      await logActivity(deps.dataDir, { actor: a.email, action: 'branding-changed' }, deps.now())
      return sendJson(res, 200, b)
    }
    if (kind === 'recordings') return await recordings(deps, req, res, url, id, method)
    if (kind === 'activity' && !id && method === 'GET') {
      const a = await actorFor(deps, req, res, 'see-activity')
      if (!a) return
      const get = (k: string): string | undefined => url.searchParams.get(k) || undefined
      const { entries } = await readActivity(deps.dataDir, { actor: get('actor'), action: get('action'), since: get('since'), until: get('until'), limit: 10_000 })
      if (get('format') === 'csv') {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="formrec-activity.csv"', 'Cache-Control': 'no-store' }).end(activityCsv(entries))
        return
      }
      return sendJson(res, 200, { entries, total: entries.length })
    }
    return sendJson(res, 404, { error: 'not found' })
  } catch (error) {
    const status = error instanceof PeopleError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500
    sendJson(res, status, { error: status >= 500 ? 'something went wrong' : (error as Error).message })
  }
}

async function people(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, id: string | undefined, method: string): Promise<void> {
  if (!id && method === 'GET') {
    const a = await actorFor(deps, req, res, 'manage-people')
    if (!a) return
    const data = await readPeople(deps.dataDir)
    const now = deps.now()
    return sendJson(res, 200, { people: data.people, groups: data.groups, seats: seatsOf(data.people, data.seatLimit), invitations: await listInvitations(deps.dataDir, now), requests: data.requests })
  }
  if (id && method === 'PATCH') {
    const a = await actorFor(deps, req, res, 'manage-people')
    if (!a || readOnly(deps, res)) return
    const patch = PersonPatchSchema.pick({ role: true, active: true }).parse(await readJsonBody(req, 4096))
    const before = (await readPeople(deps.dataDir)).people.find((p) => p.id === id)
    if (before && before.email === a.email && patch.active === false) throw new PeopleError(409, 'you cannot deactivate yourself')
    const p = await updatePerson(deps.dataDir, id, patch, deps.now())
    await logActivity(deps.dataDir, { actor: a.email, action: patch.role ? 'role-changed' : p.active ? 'person-changed' : 'person-deactivated', target: p.email, detail: patch.role }, deps.now())
    return sendJson(res, 200, p)
  }
  return sendJson(res, 404, { error: 'not found' })
}

async function requests(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, id: string, action: 'approve' | 'deny'): Promise<void> {
  const a = await actorFor(deps, req, res, 'manage-people')
  if (!a || readOnly(deps, res)) return
  if (action === 'deny') { await denyRequest(deps.dataDir, id, a.email, deps.now()); return sendJson(res, 200, { ok: true }) }
  const body = z.object({ role: PersonRoleSchema.optional() }).strict().parse(await readJsonBody(req, 1024))
  return sendJson(res, 200, await approveRequest(deps.dataDir, id, body.role ?? 'creator', a.email, deps.now()))
}

async function policies(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
  const a = await actorFor(deps, req, res, 'manage-policy')
  if (!a) return
  if (method === 'GET') return sendJson(res, 200, await policy(deps.dataDir))
  if (method !== 'PATCH' || readOnly(deps, res)) return
  const result = await setPolicy(deps.dataDir, PolicyPatchSchema.parse(await readJsonBody(req, 64 * 1024)))
  if (result.changed.length) await logActivity(deps.dataDir, { actor: a.email, action: 'policy-changed', target: 'policy', detail: result.changed.join(', ') }, deps.now())
  return sendJson(res, 200, result.policy)
}

async function recordings(deps: ListenerDeps, req: IncomingMessage, res: ServerResponse, url: URL, id: string | undefined, method: string): Promise<void> {
  const a = await actorFor(deps, req, res, 'see-all-recordings')
  if (!a) return
  if (!id && method === 'GET') {
    const access = url.searchParams.get('access') ?? undefined
    const owner = url.searchParams.get('owner') ?? undefined
    const filter = z.object({ access: z.enum(ACCESS_LEVELS).optional(), owner: z.string().max(254).optional() }).parse({ access, owner })
    return sendJson(res, 200, { recordings: await adminRecordings(deps.library, filter) })
  }
  if (id && method === 'PATCH') {
    if (readOnly(deps, res)) return
    const change = z.object({ owner: z.string().max(254).optional(), access: z.enum(ACCESS_LEVELS).optional() }).strict().parse(await readJsonBody(req, 4096))
    return sendJson(res, 200, await adminChange(deps.library, deps.dataDir, id, change, a.email, deps.now()))
  }
  return sendJson(res, 404, { error: 'not found' })
}

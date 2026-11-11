/**
 * The workspace feature: library profiles, the people this library knows, policies, branding, the activity log,
 * insights, retention and the privacy statement. Loom's workspace administration made local; see
 * docs/parity/workspace.md.
 *
 * Routes (all behind the run's token, JSON unless noted):
 *   GET    /api/workspace/profiles                 the profiles, which is active (opens next) and which is read now
 *   POST   /api/workspace/profiles                 { name, dir? } add one (a new or existing folder)
 *   PATCH  /api/workspace/profiles/:id             { name }
 *   DELETE /api/workspace/profiles/:id             take it off the list (its folder stays)
 *   POST   /api/workspace/profiles/:id/switch      make it active; live under formrec serve: { profile, restart: false, live: true, url } (409 while a take records), else { profile, restart }
 *   POST   /api/workspace/transfer                 { ids, to } move recordings to another profile
 *   GET    /api/workspace/people                   people (with roles), groups, seats, invitations, join requests
 *   POST   /api/workspace/people                   { name, email, groups?, role? }
 *   POST   /api/workspace/people/import            { format: csv|vcard, text }
 *   PATCH  /api/workspace/people/:id               { name?, groups?, active?, role? }
 *   DELETE /api/workspace/people/:id?confirm=EMAIL[&content=delete | &to=<email|owner>]   deactivated people only; their
 *                                                  recordings go to `to` (default the owner) or to the Trash
 *   PUT    /api/workspace/seats                    { limit: number | null } the seat limit (warns, never removes)
 *   GET|POST /api/workspace/invitations            { email, role, spaces?, send? }: a link <origin>/s-api/invite/<token>, emailed
 *   DELETE /api/workspace/invitations/:id          revoke
 *   POST   /api/workspace/requests/:id/approve|deny   a domain-join request (approve: { role? })
 *   GET    /api/workspace/spaces                   the spaces with their members (All company holds every active person)
 *   GET    /api/workspace/admin/recordings?owner=&access=   every recording with its owner and access level
 *   PATCH  /api/workspace/admin/recordings/:id     { owner?, access? }
 *   POST   /api/workspace/delete                   { confirm: <workspace name>, recordings? } clear people, spaces and policies
 *   POST   /api/workspace/groups                   { name };  DELETE /api/workspace/groups/:id
 *   GET|PATCH /api/workspace/account               display name and email;  PUT|GET|DELETE /api/workspace/account/avatar
 *   GET|PATCH /api/workspace/policy                the policy (src/features/workspace/policy.ts)
 *   GET|PATCH /api/workspace/recordings/:id/settings  one recording's video settings (video-settings.ts)
 *   GET|PATCH /api/workspace/branding              PUT|GET|DELETE /api/workspace/branding/logo (PNG or JPEG body)
 *   GET    /api/workspace/activity?action=&actor=&since=&until=&limit=   newest first; actor (or person) is one email, owner,
 *                                                  agent or relay:<key>; dates may be a day (2026-11-05);  GET /api/workspace/activity.csv (same filters)
 *   GET    /api/workspace/insights                 counts, storage per profile, largest, per month; and usage
 *   GET    /api/workspace/retention?dry=1          what a sweep would do;  POST /api/workspace/retention/sweep
 *   GET    /api/workspace/trash                    POST /api/workspace/trash/:id/restore
 *   POST   /api/workspace/archive/:id              { archived }
 *   GET    /api/workspace/privacy                  the data folder's mode and any loose file
 */
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { z } from 'zod'
import { sendJson } from '../../server/http.js'
import { readJsonBody } from '../../server/files.js'
import { loadToken } from '../../server/token.js'
import { BadId, Library } from '../../store/library.js'
import type { Feature, FeatureContext, FeatureRoutes } from '../types.js'
import { BrandingPatchSchema, branding, policy, PolicyPatchSchema, setBranding, setPolicy } from './policy.js'
import { addProfile, findProfile, forgetProfile, moveRecordings, ProfileError, profilesView, readProfiles, renameProfile, switchProfile } from './profiles.js'
import {
  AccountPatchSchema, addGroup, addPeople, imagePath, NewPersonSchema, parseContacts, PeopleError, PersonPatchSchema,
  readAccount, readPeople, removeGroup, removeImage, saveImage, savePeople, setAccount, setAvatar, updatePerson,
} from './people.js'
import { approveRequest, createInvitation, denyRequest, InviteInputSchema, listInvitations, mailInvitation, revokeInvitation } from './invitations.js'
import { deleteWorkspace, removePerson, workspaceName } from './leaving.js'
import { ACCESS_LEVELS, adminChange, adminRecordings } from './admin.js'
import { PersonRoleSchema, seatsOf } from './roles.js'
import { spacesView } from './visibility.js'
import { publicOrigins } from '../share/origin.js'
import { runtimeFor } from '../share/runtime.js'
import { activityCsv, logActivity, readActivity } from './activity.js'
import { insights, privacyCheck, usage } from './insights.js'
import { DAY_MS, listTrash, planSweep, restoreRecording, setArchived, sweep } from './retention.js'
import { registerTools } from './mcp.js'
import { applyDefaults, setVideoSettings, videoSettings } from './video-settings.js'
import { LibraryError } from '../library/store.js'

export { policy, branding, PolicySchema, BrandingSchema, mayCreateLink, clampExpiry, passcodeAllowed, gatedEmailAllowed } from './policy.js'
export { logActivity } from './activity.js'
export { recordingDefault, recordingDefaults, recordingNoiseFilter, setVideoSettings, stitchAllowed, videoSettings, VIDEO_KEYS, VIDEO_LABELS } from './video-settings.js'
export { knownEmail, groupsOf, readAccount, imagePath, roleOf } from './people.js'
export { can, roleFromAttribute, seatsOf, ROLES } from './roles.js'
export { maySeeRecording, readVisibility } from './visibility.js'
export { activeDataDir } from './profiles.js'

const IMAGE_MAX = 2 * 1024 * 1024

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new PeopleError(413, 'the image is larger than 2 MB')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

function statusOf(error: unknown): number {
  if (error instanceof ProfileError || error instanceof PeopleError || error instanceof LibraryError) return error.status
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof BadId) return 400
  if (/^no (trashed )?recording/.test((error as Error).message)) return 404
  if (/already has/.test((error as Error).message)) return 409
  return 500
}

async function sendImage(res: ServerResponse, file: string | undefined): Promise<void> {
  if (!file) { res.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return }
  const bytes = await readFile(file)
  res.writeHead(200, { 'Content-Type': file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(bytes)
}

function routes(ctx: FeatureContext): FeatureRoutes {
  const data = ctx.dataDir
  const log = (action: string, target?: string, detail?: string): Promise<unknown> => logActivity(data, { actor: 'owner', action, target, detail }, ctx.now())
  return async (req, res, parts, url) => {
    if (parts[1] !== 'workspace') return false
    const [, , kind, id, sub] = parts
    const method = req.method ?? 'GET'
    const body = async (): Promise<unknown> => readJsonBody(req, 4 * 1024 * 1024)
    try {
      if (kind === 'profiles') {
        if (!id && method === 'GET') return done(res, await profilesView(data))
        if (!id && method === 'POST') {
          const input = z.object({ name: z.string(), dir: z.string().optional() }).strict().parse(await body())
          const p = await addProfile(data, input, ctx.now())
          await log('profile-added', p.id, p.dir)
          return done(res, p, 201)
        }
        if (id && !sub && method === 'PATCH') {
          const p = await renameProfile(data, id, z.object({ name: z.string() }).strict().parse(await body()).name)
          await log('profile-renamed', p.id, p.name)
          return done(res, p)
        }
        if (id && !sub && method === 'DELETE') { await forgetProfile(data, id); await log('profile-removed', id); return done(res, { ok: true }) }
        if (id && sub === 'switch' && method === 'POST') {
          const host = ctx.host
          const target = host ? await findProfile(data, id) : undefined
          const leaving = host !== undefined && target !== undefined && path.resolve(target.dir) !== path.resolve(data)
          if (leaving) {
            const why = await host.blocker?.()
            if (why) throw new ProfileError(409, why)
          }
          // The other folder's token first: a folder that cannot be read fails here, before it is remembered as active.
          const nextToken = leaving ? await loadToken(target.dir) : undefined
          const result = await switchProfile(data, id)
          await log('profile-switched', id, result.profile.dir)
          if (!host) return done(res, result)
          if (!leaving || nextToken === undefined) return done(res, { profile: result.profile, restart: false, live: false })
          // Live: the answer carries the new page address; this app closes after the answer is on its way, and the
          // page moves to the address once the new app answers there (web/src/workspace-live.ts).
          const url = `http://127.0.0.1:${ctx.port() ?? 0}/?token=${nextToken}`
          res.once('finish', () => setImmediate(() => {
            host.switchTo(result.profile.dir).catch(async (error: unknown) => {
              process.stderr.write(`formrec: the switch to ${id} failed: ${(error as Error).message}\n`)
              // The host put this folder back (src/serve.ts), so it is the active one again for the next start too.
              const back = (await readProfiles(data).catch(() => undefined))?.list.profiles.find((p) => path.resolve(p.dir) === path.resolve(data))
              if (back) await switchProfile(data, back.id).catch(() => undefined)
            })
          }))
          return done(res, { profile: result.profile, restart: false, live: true, url })
        }
      }
      if (kind === 'transfer' && !id && method === 'POST') {
        const input = z.object({ ids: z.array(z.string()).min(1).max(500), to: z.string() }).strict().parse(await body())
        const result = await moveRecordings(data, input.ids, input.to)
        for (const moved of result.moved) {
          try { ctx.events.emit('removed', moved) } catch { /* ignored */ }
          await log('moved', moved, `to profile ${result.to.id}`)
          await logActivity(result.to.dir, { actor: 'owner', action: 'imported', target: moved, detail: 'moved from another profile' }, ctx.now())
        }
        return done(res, result)
      }
      if (kind === 'invitations') {
        if (!id && method === 'GET') return done(res, { invitations: await listInvitations(data, ctx.now()) })
        if (!id && method === 'POST') {
          const { send, ...input } = InviteInputSchema.extend({ send: z.boolean().default(true) }).parse(await body())
          const made = await createInvitation(data, input, 'owner', ctx.now())
          const origins = await publicOrigins(ctx.library, await runtimeFor(ctx).listenerInfo())
          const links = origins.map((o) => `${o}/s-api/invite/${made.token}`)
          const link = links[0] ?? `/s-api/invite/${made.token}`
          const account = await readAccount(data)
          const mail = send ? await mailInvitation(data, made.invitation, link, account.name || 'Someone') : { sent: false, link, problem: 'Not sent: you chose to copy the link.' }
          await log('invitation-sent', made.invitation.email, mail.sent ? `emailed (${mail.via})` : 'link only')
          return done(res, { invitation: made.invitation, link, links, mail, ...(links.length === 0 ? { note: 'No public address yet: turn on the share listener, the tunnel or a relay, then send the path after it.' } : {}) }, 201)
        }
        if (id && method === 'DELETE') return done(res, await revokeInvitation(data, id, 'owner', ctx.now()))
      }
      if (kind === 'requests' && id && (sub === 'approve' || sub === 'deny') && method === 'POST') {
        if (sub === 'deny') { await denyRequest(data, id, 'owner', ctx.now()); return done(res, { ok: true }) }
        const asked = z.object({ role: PersonRoleSchema.optional() }).strict().parse(await body())
        return done(res, await approveRequest(data, id, asked.role ?? 'creator', 'owner', ctx.now()))
      }
      if (kind === 'seats' && !id && method === 'PUT') {
        const input = z.object({ limit: z.number().int().min(1).max(100_000).nullable() }).strict().parse(await body())
        const current = await readPeople(data)
        await savePeople(data, { ...current, seatLimit: input.limit })
        await log('seat-limit-changed', undefined, input.limit === null ? 'no limit' : String(input.limit))
        return done(res, seatsOf(current.people, input.limit))
      }
      if (kind === 'spaces' && !id && method === 'GET') return done(res, { spaces: await spacesView(data) })
      if (kind === 'admin' && id === 'recordings') {
        if (!sub && method === 'GET') {
          const access = url.searchParams.get('access') ?? undefined
          return done(res, { recordings: await adminRecordings(ctx.library, { owner: url.searchParams.get('owner') ?? undefined, ...(access ? { access: z.enum(ACCESS_LEVELS).parse(access) } : {}) }) })
        }
        if (sub && method === 'PATCH') {
          const change = z.object({ owner: z.string().max(254).optional(), access: z.enum(ACCESS_LEVELS).optional() }).strict().parse(await body())
          return done(res, await adminChange(ctx.library, data, sub, change, 'owner', ctx.now()))
        }
      }
      if (kind === 'delete' && !id && method === 'POST') {
        const input = z.object({ confirm: z.string(), recordings: z.boolean().default(false) }).strict().parse(await body())
        return done(res, await deleteWorkspace({ library: ctx.library, dataDir: data, now: ctx.now }, input.confirm, input.recordings))
      }
      if (kind === 'people') {
        if (!id && method === 'GET') {
          const people = await readPeople(data)
          const { invitations: _hashes, ...shown } = people
          return done(res, { ...shown, seats: seatsOf(people.people, people.seatLimit), invitations: await listInvitations(data, ctx.now()), workspace: await workspaceName(data) })
        }
        if (!id && method === 'POST') {
          const result = await addPeople(data, [NewPersonSchema.parse(await body())], ctx.now())
          if (result.added.length === 0) throw new PeopleError(409, 'someone with that email is already here')
          await log('person-added', result.added[0]!.email)
          return done(res, result.added[0], 201)
        }
        if (id === 'import' && method === 'POST') {
          const input = z.object({ format: z.enum(['csv', 'vcard']), text: z.string().max(4 * 1024 * 1024) }).strict().parse(await body())
          const parsed = parseContacts(input.text, input.format)
          const result = await addPeople(data, parsed.contacts, ctx.now())
          await log('people-imported', undefined, `${result.added.length} added, ${result.skipped.length} already known, ${parsed.rejected} without an email`)
          return done(res, { added: result.added.length, skipped: result.skipped.length, rejected: parsed.rejected })
        }
        if (id && method === 'PATCH') {
          const patch = PersonPatchSchema.parse(await body())
          const p = await updatePerson(data, id, patch, ctx.now())
          await log(patch.role ? 'role-changed' : p.active ? 'person-changed' : 'person-deactivated', p.email, patch.role)
          return done(res, p)
        }
        if (id && method === 'DELETE') {
          // What happens to their recordings: ?content=delete, or ?content=transfer&to=<email|owner> (default: to the owner).
          const content = url.searchParams.get('content') === 'delete' ? { action: 'delete' as const } : { action: 'transfer' as const, to: url.searchParams.get('to') ?? 'owner' }
          return done(res, { ok: true, ...(await removePerson({ library: ctx.library, dataDir: data, now: ctx.now }, id, url.searchParams.get('confirm') ?? '', content)) })
        }
      }
      if (kind === 'groups') {
        if (!id && method === 'POST') {
          const g = await addGroup(data, z.object({ name: z.string() }).strict().parse(await body()).name)
          await log('group-added', g.id)
          return done(res, g, 201)
        }
        if (id && method === 'DELETE') { await removeGroup(data, id); await log('group-removed', id); return done(res, { ok: true }) }
      }
      if (kind === 'account') {
        if (!id && method === 'GET') return done(res, await readAccount(data))
        if (!id && method === 'PATCH') {
          const a = await setAccount(data, AccountPatchSchema.parse(await body()))
          await log('account-changed')
          return done(res, a)
        }
        if (id === 'avatar') return await image(req, res, 'avatar', method)
      }
      if (kind === 'policy' && !id) {
        if (method === 'GET') return done(res, await policy(data))
        if (method === 'PATCH') {
          const result = await setPolicy(data, PolicyPatchSchema.parse(await body()))
          if (result.changed.length) await log('policy-changed', 'policy', result.changed.join(', '))
          return done(res, result.policy)
        }
      }
      if (kind === 'recordings' && id && sub === 'settings') {
        ctx.library.folder(id)
        if (!(await ctx.library.exists(id))) throw new PeopleError(404, `no recording ${id}`)
        if (method === 'GET') return done(res, await videoSettings(ctx.library, id))
        if (method === 'PATCH') {
          const patch = PolicyPatchSchema.shape.recordingDefaults.unwrap().parse(await body())
          const value = await setVideoSettings(ctx.library, id, patch)
          await log('video-settings-changed', id, Object.keys(patch).join(', '))
          return done(res, value)
        }
      }
      if (kind === 'branding') {
        if (!id && method === 'GET') return done(res, await branding(data))
        if (!id && method === 'PATCH') {
          const b = await setBranding(data, BrandingPatchSchema.parse(await body()))
          await log('branding-changed')
          return done(res, b)
        }
        if (id === 'logo') return await image(req, res, 'logo', method)
      }
      if (kind === 'activity' && !id && method === 'GET') {
        return done(res, await readActivity(data, query(url)))
      }
      if (kind === 'activity.csv' && !id && method === 'GET') {
        const { entries } = await readActivity(data, { ...query(url), limit: 10_000 })
        await log('exported', 'activity log', `${entries.length} entries as CSV`)
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="formrec-activity.csv"', 'Cache-Control': 'no-store' }).end(activityCsv(entries))
        return true
      }
      if (kind === 'insights' && !id && method === 'GET') {
        return done(res, { ...(await insights(ctx.library, data, ctx.now())), usage: await usage(ctx.library, data) })
      }
      if (kind === 'retention') {
        if (!id && method === 'GET') return done(res, { plan: await planSweep(ctx.library, data, ctx.now()) })
        if (id === 'sweep' && method === 'POST') return done(res, { done: await sweep(ctx.library, data, ctx.now()) })
      }
      if (kind === 'trash') {
        // The library's one Trash; the library store logs the restore.
        if (!id && method === 'GET') return done(res, { items: await listTrash(ctx.library, data) })
        if (id && sub === 'restore' && method === 'POST') {
          const rec = await restoreRecording(ctx.library, data, id)
          return done(res, { id: rec.id })
        }
      }
      if (kind === 'archive' && id && method === 'POST') {
        const archived = z.object({ archived: z.boolean() }).strict().parse(await body()).archived
        return done(res, await setArchived(ctx.library, id, archived, ctx.now()))
      }
      if (kind === 'privacy' && !id && method === 'GET') return done(res, await privacyCheck(data))
      sendJson(res, 404, { error: 'not found' })
      return true
    } catch (error) {
      sendJson(res, statusOf(error), { error: (error as Error).message })
      return true
    }
  }

  async function image(req: IncomingMessage, res: ServerResponse, name: 'avatar' | 'logo', method: string): Promise<boolean> {
    const kindOf = async (): Promise<'png' | 'jpg' | null> => (name === 'logo' ? (await branding(data)).logo : (await readAccount(data)).avatar)
    if (method === 'GET') { await sendImage(res, await imagePath(data, name, await kindOf())); return true }
    if (method === 'PUT') {
      const kind = await saveImage(data, name, await readRaw(req, IMAGE_MAX))
      if (name === 'logo') await setBranding(data, { logo: kind })
      else await setAvatar(data, kind)
      await log(name === 'logo' ? 'branding-changed' : 'account-changed', name)
      return done(res, { kind })
    }
    if (method === 'DELETE') {
      await removeImage(data, name)
      if (name === 'logo') await setBranding(data, { logo: null })
      else await setAvatar(data, null)
      await log(name === 'logo' ? 'branding-changed' : 'account-changed', name, 'removed')
      return done(res, { ok: true })
    }
    sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
}

function query(url: URL): { action?: string; actor?: string; since?: string; until?: string; limit?: number } {
  const get = (k: string): string | undefined => url.searchParams.get(k) || undefined
  const limit = Number(get('limit') ?? 500)
  return { action: get('action'), actor: get('actor') ?? get('person'), since: get('since'), until: get('until'), limit: Number.isFinite(limit) ? limit : 500 }
}

function done(res: ServerResponse, value: unknown, status = 200): true {
  sendJson(res, status, value)
  return true
}

let timer: NodeJS.Timeout | undefined
let first: NodeJS.Timeout | undefined

/** The daily retention sweep: once shortly after start, then every day, on the app's clock. */
export function scheduleSweeps(library: Library, dataDir: string, now: () => Date, timers = { setTimeout, setInterval }): { first: NodeJS.Timeout; daily: NodeJS.Timeout } {
  const run = (): void => { void sweep(library, dataDir, now()).catch(() => undefined) }
  const a = timers.setTimeout(run, 5_000)
  const b = timers.setInterval(run, DAY_MS)
  a.unref?.()
  b.unref?.()
  return { first: a, daily: b }
}

export const feature: Feature = {
  id: 'workspace',
  routes,
  async start(ctx) {
    ctx.events.on('saved', (rec) => {
      void applyDefaults(ctx.library, rec.id).catch(() => undefined)
      void logActivity(ctx.dataDir, { actor: rec.source === 'agent' ? 'agent' : 'owner', action: 'saved', target: rec.id, detail: rec.title.slice(0, 200) }, ctx.now())
    })
    ctx.events.on('removed', (id) => { void logActivity(ctx.dataDir, { actor: 'owner', action: 'removed', target: id }, ctx.now()) })
    const t = scheduleSweeps(ctx.library, ctx.dataDir, ctx.now)
    first = t.first
    timer = t.daily
  },
  async stop() {
    if (first) clearTimeout(first)
    if (timer) clearInterval(timer)
    first = undefined
    timer = undefined
  },
  mcp: registerTools,
}

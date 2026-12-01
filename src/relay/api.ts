/**
 * The relay's API for FormRec installs, in front of the share routes. Every route but health and enroll is signed
 * (sign.ts, auth.ts):
 *   GET    /relay-api/health                           { ok }
 *   POST   /relay-api/enroll                           { code, publicKey, name } -> { keyId, relayId }
 *   GET    /relay-api/info                             relay id, whether media is sealed, size caps
 *   GET    /relay-api/keys                             (owner) the enrolled keys
 *   DELETE /relay-api/keys/:keyId                      (owner) revoke
 *   GET    /relay-api/recordings                       what this key published
 *   GET    /relay-api/recordings/:id                   the relay's hashes, so unchanged files are skipped
 *   PUT    /relay-api/recordings/:id/files/:name[?offset=N]   a file (or its next chunk) into staging
 *   POST   /relay-api/recordings/:id/publish           { files: [{ name, sha256 }] } -> committed
 *   DELETE /relay-api/recordings/:id                   unpublish
 *   GET    /relay-api/recordings/:id/files/:name       a recorded reply, or a request's answer (video.webm)
 *   GET    /relay-api/recordings/:id/codes             one-time codes viewers are waiting for
 *   POST   /relay-api/recordings/:id/engage            { comments, reactions, follows, deleted } merged by id
 *   PUT    /relay-api/workspace                        { policy, branding, people, visibility, logo, auth, mail } (owner or an admin key)
 *   GET    /relay-api/workspace[?scimSince=N]          { people, requests, invitations, scim, sso } what the relay's people did since the push, the SCIM changes after revision N and the SSO state without secrets (owner or an admin key)
 *   *      /relay-api/sso/...                          (owner) domains, SSO connections and the SCIM token (sso-api.ts); the SCIM server itself is /scim/v2 (scim/server.ts)
 *   POST   /relay-api/enrollments                      { role?, email? } (owner) a code that enrolls a key with that role
 *   /relay-api/team/...                                team spaces: the space directory, the index a member pulls, placing a recording in
 *                                                      a space (add or move), copying files, and the transfer when someone leaves (team.ts)
 * Keys have roles (auth.ts keyRole, workspace/roles.ts): a viewer key only reads, a creator key publishes and
 * unpublishes, an admin key also pushes the workspace, the owner key does everything. What a key does is logged in the
 * relay's activity log under its person's email, else "relay:<key name>".
 *   PUT    /relay-api/requests                         { items } the owner's video requests (owner)
 *   PUT    /relay-api/apps/:id                         { config } an integration app's fields (owner)
 *   PUT    /relay-api/sdk/apps                         { apps } the recorder SDK apps, replacing the list (owner)
 *   GET    /relay-api/sdk/apps                         the recorder SDK apps the relay has (owner)
 *   GET    /relay-api/changes?since=<cursor>           what happened on the relay, in order
 *   GET|PUT /relay-api/bridge                          (owner) the owner's bridge switch { enabled, ownerEmail } and whether the computer is polling
 *   POST   /relay-api/bridge/poll                      (owner) the computer's long poll for forwarded MCP calls
 *   POST   /relay-api/bridge/reply                     (owner) the computer's answer to one forwarded call
 *   GET    /relay-api/grants                           (owner) the agents connected through OAuth
 *   DELETE /relay-api/grants/:id                       (owner) revoke one
 * and /apps/<id>/... to the integration apps. Other features add routes with addRelayRoute (viewer sign-in, SSO,
 * SCIM and team library sync come later and plug in there).
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { z } from 'zod'
import { saveAppConfig } from '../apps/context.js'
import { APP_IDS, type AppContext, type AppId } from '../apps/types.js'
import { sendFile } from '../server/files.js'
import { sendJson } from '../server/http.js'
import { CommentSchema, ReactionSchema, RequestSchema } from '../features/engage/model.js'
import type { EngageStore } from '../features/engage/store.js'
import type { Access } from '../features/share/access.js'
import { imageKind, PeopleSchema, readPeople, saveImage, removeImage, type Group, type People, type Person } from '../features/workspace/people.js'
import { serial } from '../features/sso/lock.js'
import { readSso, SsoError, summarize } from '../features/sso/model.js'
import { confirmEmailLink, handleSso, SsoApiError, type SsoApiDeps } from './sso-api.js'
import { readScim, scimCounts, scimDelta } from './scim/store.js'
import { BrandingSchema, PolicySchema } from '../features/workspace/policy.js'
import { AuthSettingsSchema, writeAuthSettings } from '../features/share/auth-store.js'
import { logActivity } from '../features/workspace/activity.js'
import { setRecordingOwner } from '../features/workspace/ownership.js'
import { can, type Action } from '../features/workspace/roles.js'
import { saveVisibilitySnapshot, VisibilitySchema } from '../features/workspace/visibility.js'
import { writeFeatureJson } from '../features/store.js'
import { MailSettingsSchema, writeMailSettings } from '../mail/settings.js'
import { AuthError, keyActor, keyRole, RelayAuth, type RelayKey } from './auth.js'
import { RECORDING_ID, SHA256 } from './allow.js'
import type { Capture } from './changes.js'
import type { Tombstone } from './merge.js'
import type { Remote } from './remote.js'
import { RelayError, type RelayStore } from './store.js'
import { H_SHA } from './sign.js'
import { handleTeam } from './team.js'
import { AppsFileSchema } from './recsdk/model.js'
import type { RecSdk } from './recsdk/server.js'

/** A route another feature adds under /relay-api (the next wave: viewer sign-in, SSO, SCIM, team library sync). */
export interface RelayRoute {
  id: string
  /** Whether the route needs a signed request from an enrolled key (default true). */
  signed?: boolean
  handle(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, key: RelayKey | undefined): Promise<boolean>
}

const routes: RelayRoute[] = []

export function addRelayRoute(route: RelayRoute): void {
  if (!routes.some((r) => r.id === route.id)) routes.push(route)
}

export interface ApiContext {
  dataDir: string
  auth: RelayAuth
  store: RelayStore
  capture: Capture
  engage: EngageStore
  access: Access
  sealed: boolean
  clientIp(req: IncomingMessage): string
  apps: readonly { id: AppId; handle?: (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, ctx: AppContext) => Promise<boolean> }[]
  appContext: AppContext
  sdk: RecSdk
  announceShared(recordingId: string): void
  /** Remote agents (remote.ts): the bridge's poll, reply and switch, and the connected agents (owner key). */
  remote: Remote
  /** Domain verification and SSO connections (sso-api.ts): the DNS resolver, the mail sender and the fetch toward providers. */
  sso: SsoApiDeps
}

const JSON_LIMIT = 8 * 1024 * 1024

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += (part as Buffer).length
    if (size > limit) throw new RelayError(413, 'the request body is too large')
    chunks.push(part as Buffer)
  }
  return Buffer.concat(chunks)
}

/** A signed JSON body: its hash must be the one the signature covered. */
export async function readSigned<T>(req: IncomingMessage, schema: z.ZodType<T>, limit = JSON_LIMIT, signed = true): Promise<T> {
  const body = await readBody(req, limit)
  if (signed && createHash('sha256').update(body).digest('hex') !== req.headers[H_SHA]) throw new RelayError(400, 'the body does not match X-FormRec-Sha256')
  let json: unknown
  try {
    json = JSON.parse(body.length ? body.toString('utf8') : '{}')
  } catch {
    throw new RelayError(400, 'the body is not JSON')
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new RelayError(400, parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return parsed.data
}

const EnrollBody = z.object({ code: z.string().min(8).max(40), publicKey: z.string().min(40).max(200), name: z.string().max(80).default('FormREC') })
const PublishBody = z.object({ files: z.array(z.object({ name: z.string().max(100), sha256: z.string().regex(SHA256) })).max(100) })
const Tomb = z.object({ kind: z.enum(['comment', 'reaction', 'follow']), id: z.string().max(80), at: z.string().max(40) })
const EngageBody = z.object({
  comments: z.array(CommentSchema).max(2000).default([]),
  reactions: z.array(ReactionSchema).max(5000).default([]),
  follows: z.array(z.object({ personId: z.string().max(41), since: z.string().max(40) })).max(500).default([]),
  deleted: z.array(Tomb).max(5000).default([]),
})
const WorkspaceBody = z.object({
  policy: PolicySchema,
  branding: BrandingSchema,
  people: PeopleSchema,
  /** Closed spaces and where recordings sit (workspace/visibility.ts), so the relay enforces the same rules. */
  visibility: VisibilitySchema.optional(),
  /** The relay-made people and requests the owner already pulled, by email (see mergePushed). */
  ack: z.array(z.string().max(254)).max(5000).default([]),
  /** The logo's bytes, base64 (PNG or JPEG, at most 512 KB), or null for none. */
  logo: z.string().max(800_000).nullable().default(null),
  /** The viewer sign-in settings with the providers' secrets (share/auth.json); absent from an older install: keep. */
  auth: AuthSettingsSchema.optional(),
  /** The mail settings the relay sends from (mail/settings.json); null when the owner has none set up; absent: keep. */
  mail: MailSettingsSchema.nullable().optional(),
  /** The SCIM revision the owner's computer has applied: what is newer is the identity provider's, and this push does not undo it. */
  scimAck: z.number().int().min(0).default(0),
})
const EnrollmentBody = z.object({ role: z.enum(['admin', 'creator', 'viewer']).optional(), email: z.string().trim().toLowerCase().email().max(254).optional() })
const RequestsBody = z.object({ items: z.array(RequestSchema).max(500) })
const AppBody = z.object({ config: z.record(z.string().max(60), z.string().max(8000)) })

function fail(res: ServerResponse, error: unknown): void {
  const status = error instanceof AuthError || error instanceof RelayError ? error.status : error instanceof z.ZodError ? 400 : 500
  if (res.headersSent) return void res.destroy()
  const extra = error instanceof RelayError && error.detail ? (error.detail as object) : {}
  sendJson(res, status, { error: status >= 500 ? 'something went wrong on the relay' : (error as Error).message, ...extra })
}

function ownerOnly(key: RelayKey): void {
  if (!key.owner) throw new RelayError(403, 'only the owner key may do this')
}

/** The one permission table (workspace/roles.ts) for what a key may do. */
function need(key: RelayKey, action: Action): void {
  if (!can(keyRole(key), action)) throw new RelayError(403, `this key is a ${keyRole(key)} key and may not do this (${action})`)
}

/**
 * The owner's push replaces the relay's people, but what the relay did itself since the last push must survive it:
 * people who accepted an invitation or joined through a domain here, invitations used here, and pending requests.
 * `ack` is what the owner already pulled (GET /relay-api/workspace): those are the owner's now, so a person the owner
 * has since deleted is not brought back. People who joined through single sign-on (via "idp") are kept like the others.
 * `scim` is what the identity provider changed after the revision the owner has applied: those people (role, active,
 * groups) and groups are the relay's version, whatever the push says, so a deprovision is never undone by a push that
 * was made before the owner's computer heard of it.
 */
export function mergePushed(incoming: People, relay: People, ack: readonly string[] = [], scim?: { people: Person[]; groups: Group[]; goneGroups: string[] }): People {
  const emails = new Set(incoming.people.map((p) => p.email))
  const seen = new Set(ack)
  const usedHere = new Map(relay.invitations.filter((i) => i.usedAt).map((i) => [i.id, i.usedAt!]))
  const merged = [...incoming.people, ...relay.people.filter((p) => !emails.has(p.email) && !seen.has(p.email) && (p.via === 'invited' || p.via === 'domain' || p.via === 'idp'))]
  const held = new Map((scim?.people ?? []).map((p) => [p.email, p]))
  const people = merged.map((p) => held.get(p.email) ?? p).concat((scim?.people ?? []).filter((p) => !merged.some((m) => m.email === p.email)))
  const gone = new Set(scim?.goneGroups ?? [])
  const heldGroups = new Map((scim?.groups ?? []).map((g) => [g.id, g]))
  const groups = incoming.groups.filter((g) => !gone.has(g.id)).map((g) => heldGroups.get(g.id) ?? g).concat((scim?.groups ?? []).filter((g) => !incoming.groups.some((x) => x.id === g.id)))
  const known = new Set(people.map((p) => p.email))
  return {
    ...incoming,
    people,
    groups,
    invitations: incoming.invitations.map((i) => (usedHere.has(i.id) && !i.usedAt ? { ...i, usedAt: usedHere.get(i.id) } : i)),
    requests: [...incoming.requests, ...relay.requests.filter((r) => !known.has(r.email) && !seen.has(r.email) && !incoming.requests.some((q) => q.email === r.email))],
  }
}

export function relayApi(ctx: ApiContext): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  return async (req, res, url) => {
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] === 'apps' && parts.length >= 2) return mountApp(ctx, req, res, parts, url)
    if (parts[0] !== 'relay-api') return false
    try {
      await route(ctx, req, res, parts, url)
    } catch (error) {
      fail(res, error)
    }
    return true
  }
}

async function mountApp(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<boolean> {
  const app = ctx.apps.find((a) => a.id === parts[1])
  if (!app?.handle) {
    sendJson(res, 404, { error: 'not found' })
    return true
  }
  try {
    if (!(await app.handle(req, res, parts.slice(2), url, ctx.appContext))) sendJson(res, 404, { error: 'not found' })
  } catch (error) {
    fail(res, error)
  }
  return true
}

async function route(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
  const method = req.method ?? 'GET'
  const [, a, b, c, d] = parts
  if (a === 'health' && parts.length === 2 && method === 'GET') return sendJson(res, 200, { ok: true })
  if (a === 'enroll' && parts.length === 2 && method === 'POST') {
    if (!ctx.access.allow(`enroll:${ctx.clientIp(req)}`, 10)) throw new RelayError(429, 'too many tries; wait a minute')
    const body = await readSigned(req, EnrollBody, 8192, false)
    const { keyId, relayId, owner } = await ctx.auth.enroll(body.code, body.publicKey, body.name)
    return sendJson(res, 200, { keyId, relayId, owner })
  }
  if (a === 'sso' && b === 'verify-email' && c && parts.length === 4 && method === 'GET') {
    if (!ctx.access.allow(`sso-verify:${ctx.clientIp(req)}`, 20)) throw new RelayError(429, 'too many tries; wait a minute')
    return confirmEmailLink(ctx.sso, res, c)
  }
  for (const r of routes) if (r.signed === false && (await r.handle(req, res, parts, url, undefined))) return
  const key = await ctx.auth.authenticate(method, `${url.pathname}${url.search}`, req.headers)
  for (const r of routes) if (r.signed !== false && (await r.handle(req, res, parts, url, key))) return
  if (a === 'info' && method === 'GET') return sendJson(res, 200, { relayId: await ctx.auth.relayId(), sealed: ctx.sealed, owner: key.owner, keyId: key.keyId, chunkBytes: 16 * 1024 * 1024 })
  if (a === 'keys') {
    ownerOnly(key)
    if (method === 'GET' && !b) return sendJson(res, 200, { keys: (await ctx.auth.keys()).map(({ publicKey: _p, ...k }) => k) })
    if (method === 'DELETE' && b) {
      await ctx.auth.revoke(b)
      return sendJson(res, 200, { revoked: b })
    }
  }
  if (a === 'changes' && method === 'GET') {
    const since = url.searchParams.get('since') ?? ''
    const limit = Number(url.searchParams.get('limit')) || 500
    // The owner hears everything; another key hears about the recordings it published.
    const walking = /^r(\d{1,12})\.(\d{1,9})$/.exec(since)
    const page = walking ? undefined : await ctx.capture.journal.since(since, limit, key.keyId)
    if (page && !('behind' in page) && key.owner) return sendJson(res, 200, page)
    const visible = await ctx.store.list(key)
    const mine = new Set(visible.map((m) => m.id))
    if (page && !('behind' in page)) return sendJson(res, 200, { ...page, changes: page.changes.filter((c) => mine.has(c.recordingId)) })
    // The cursor fell behind what the journal still keeps (or a snapshot is being walked): the full pull, from the relay's own records.
    const entries = visible.map((m) => ({ id: m.id, ...(m.publishedBy.startsWith('sdk:') && key.owner ? { sdkApp: m.publishedBy.slice(4) } : {}) })).sort((a, b) => a.id.localeCompare(b.id))
    const head = walking ? Number(walking[1]) : (page as { head: number }).head
    return sendJson(res, 200, await ctx.capture.snapshotPage(entries, head, walking ? Number(walking[2]) : 0, limit))
  }
  if ((a === 'bridge' || a === 'grants') && (await ctx.remote.api(req, res, key, parts, (schema) => readSigned(req, schema)))) return
  if (a === 'sso') {
    ownerOnly(key)
    try {
      if (await handleSso(ctx.sso, (schema) => readSigned(req, schema, 64 * 1024), req, res, parts)) return
    } catch (error) {
      if (error instanceof SsoError || error instanceof SsoApiError) throw new RelayError(error.status, error.message)
      throw error
    }
  }
  if (a === 'workspace' && method === 'PUT') return workspace(ctx, req, res, key)
  if (a === 'workspace' && method === 'GET') {
    need(key, 'manage-people')
    const have = await readPeople(ctx.dataDir)
    const since = Number(url.searchParams.get('scimSince') ?? 0)
    const sso = summarize(await readSso(ctx.dataDir), await scimCounts(ctx.dataDir), ctx.sso.now())
    return sendJson(res, 200, {
      people: have.people.filter((p) => p.via === 'invited' || p.via === 'domain' || p.via === 'idp'),
      requests: have.requests,
      invitations: have.invitations.filter((i) => i.usedAt),
      scim: await scimDelta(ctx.dataDir, Number.isSafeInteger(since) && since > 0 ? since : 0),
      sso,
    })
  }
  if (a === 'enrollments' && method === 'POST') {
    ownerOnly(key)
    const body = await readSigned(req, EnrollmentBody, 4096)
    const made = await ctx.auth.newEnrollment(body)
    await logActivity(ctx.dataDir, { actor: keyActor(key), action: 'enrollment-made', detail: `${body.role ?? 'creator'}${body.email ? ` for ${body.email}` : ''}` })
    return sendJson(res, 200, made)
  }
  if (a === 'requests' && method === 'PUT') {
    ownerOnly(key)
    const { items } = await readSigned(req, RequestsBody)
    await ctx.engage.updateRequests((have) => {
      const mine = new Map(items.map((i) => [i.id, i]))
      const kept = have.filter((r) => r.status === 'fulfilled' && !mine.has(r.id))
      return [...kept, ...items.map((i) => (have.find((h) => h.id === i.id)?.status === 'fulfilled' ? have.find((h) => h.id === i.id)! : i))]
    })
    return sendJson(res, 200, { items: items.length })
  }
  if (a === 'apps' && b && method === 'PUT') {
    ownerOnly(key)
    if (!APP_IDS.includes(b as AppId)) throw new RelayError(404, 'no such app')
    await saveAppConfig(ctx.dataDir, b as AppId, (await readSigned(req, AppBody)).config)
    return sendJson(res, 200, { saved: b })
  }
  if (a === 'sdk' && b === 'apps' && !c) {
    ownerOnly(key)
    if (method === 'GET') return sendJson(res, 200, { apps: await ctx.sdk.apps() })
    if (method === 'PUT') {
      const { apps } = await readSigned(req, AppsFileSchema)
      await ctx.sdk.setApps(apps)
      return sendJson(res, 200, { apps: apps.length })
    }
  }
  if (a === 'team' && (await handleTeam(ctx, req, res, key, parts))) return
  if (a === 'recordings') return recordings(ctx, req, res, key, method, b, c, d, url)
  return sendJson(res, 404, { error: 'not found' })
}

async function workspace(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, key: RelayKey): Promise<void> {
  need(key, 'manage-policy')
  const body = await readSigned(req, WorkspaceBody, 2 * 1024 * 1024)
  let branding = body.branding
  if (body.logo === null) {
    await removeImage(ctx.dataDir, 'logo')
    branding = { ...branding, logo: null }
  } else {
    const bytes = Buffer.from(body.logo, 'base64')
    if (bytes.length > 512 * 1024) throw new RelayError(413, 'the logo is larger than 512 KB')
    if (!imageKind(bytes)) throw new RelayError(415, 'the logo must be a PNG or JPEG')
    branding = { ...branding, logo: await saveImage(ctx.dataDir, 'logo', bytes) }
  }
  await writeFeatureJson(ctx.dataDir, 'workspace', 'policy', PolicySchema, body.policy)
  await writeFeatureJson(ctx.dataDir, 'workspace', 'branding', BrandingSchema, branding)
  // People are written under the same lock as sign-in provisioning and SCIM, so none of them overwrites another.
  await serial(ctx.dataDir, async () => {
    const [relayPeople, scim] = await Promise.all([readPeople(ctx.dataDir), readScim(ctx.dataDir)])
    const newer = (rev: number): boolean => rev > body.scimAck
    const emails = new Set(scim.users.filter((u) => newer(u.rev)).map((u) => u.userName))
    const groups = new Set(scim.groups.filter((g) => newer(g.rev) && !g.deleted).map((g) => g.workspaceId))
    const pending = {
      people: relayPeople.people.filter((p) => emails.has(p.email)),
      groups: relayPeople.groups.filter((g) => groups.has(g.id)),
      goneGroups: scim.groups.filter((g) => newer(g.rev) && g.deleted).map((g) => g.workspaceId),
    }
    await writeFeatureJson(ctx.dataDir, 'workspace', 'people', PeopleSchema, mergePushed(body.people, relayPeople, body.ack, pending))
  })
  if (body.visibility) await saveVisibilitySnapshot(ctx.dataDir, body.visibility)
  // Viewer sign-in lives here as it does on the owner's computer: the settings (secrets included, in a 0600 file) are
  // the owner's, the sessions and email links are the relay's own, and email links go out through the mail pushed here.
  if (body.auth) await writeAuthSettings(ctx.dataDir, body.auth)
  if (body.mail) await writeMailSettings(ctx.dataDir, body.mail)
  else if (body.mail === null) await writeMailSettings(ctx.dataDir, MailSettingsSchema.parse({}))
  await logActivity(ctx.dataDir, { actor: keyActor(key), action: 'workspace-pushed', detail: `${body.people.people.length} people` })
  sendJson(res, 200, { saved: true })
}

async function recordings(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, key: RelayKey, method: string, id: string | undefined, sub: string | undefined, name: string | undefined, url: URL): Promise<void> {
  if (!id) {
    if (method !== 'GET') throw new RelayError(405, 'method not allowed')
    return sendJson(res, 200, { recordings: (await ctx.store.list(key)).map((m) => ({ id: m.id, shareId: m.shareId, publishedAt: m.publishedAt, publishedBy: m.publishedBy })) })
  }
  if (!RECORDING_ID.test(id)) throw new RelayError(404, 'no such recording')
  const publisher = { keyId: key.keyId, owner: key.owner }
  if (!sub) {
    if (method === 'GET') {
      const m = await ctx.store.manifest(id)
      if (!m) throw new RelayError(404, 'not published')
      if (!key.owner && m.publishedBy !== key.keyId) throw new RelayError(403, 'another key published this recording')
      return sendJson(res, 200, m)
    }
    if (method === 'DELETE') {
      need(key, 'upload')
      const removed = await ctx.store.remove(id, publisher)
      if (removed) await logActivity(ctx.dataDir, { actor: keyActor(key), action: 'unpublished', target: id })
      return sendJson(res, removed ? 200 : 404, { removed })
    }
  }
  if (sub === 'files' && name && method === 'PUT') {
    need(key, 'upload')
    const sha = String(req.headers[H_SHA] ?? '')
    if (!SHA256.test(sha)) throw new RelayError(400, 'X-FormRec-Sha256 is required')
    const offset = Number(url.searchParams.get('offset') ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RelayError(400, 'offset must be a whole number of bytes')
    return sendJson(res, 200, await ctx.store.stage(id, name, offset, req, sha, publisher))
  }
  if (sub === 'files' && name && method === 'GET') return download(ctx, req, res, key, id, name)
  if (sub === 'publish' && method === 'POST') {
    need(key, 'upload')
    const { files } = await readSigned(req, PublishBody)
    const out = await ctx.store.commit(id, files, publisher)
    // A creator's recording belongs to that creator: the relay's admin view and a later transfer start from here.
    if (!key.owner && key.email) await setRecordingOwner(ctx.store.library, id, key.email).catch(() => undefined)
    await logActivity(ctx.dataDir, { actor: keyActor(key), action: out.created ? 'published' : 'republished', target: id })
    if (out.created) ctx.announceShared(id)
    return sendJson(res, 200, out)
  }
  const m = await ctx.store.manifest(id)
  if (sub === 'codes' && method === 'GET') {
    if (!m) throw new RelayError(404, 'not published')
    return sendJson(res, 200, { codes: ctx.access.pending(m.shareId) })
  }
  if (sub === 'engage' && method === 'POST') {
    if (!m) throw new RelayError(404, 'not published')
    if (!key.owner && m.publishedBy !== key.keyId) throw new RelayError(403, 'another key published this recording')
    const body = await readSigned(req, EngageBody)
    const tombs: Tombstone[] = body.deleted
    for (const c of body.comments) if (c.reply) await ctx.store.adoptReply(id, c.reply.file)
    await ctx.capture.mergeFromOwner(id, { comments: body.comments, reactions: body.reactions, follows: body.follows }, tombs)
    return sendJson(res, 200, { merged: body.comments.length + body.reactions.length + body.follows.length, deleted: tombs.length })
  }
  throw new RelayError(404, 'not found')
}

/** A recorded reply of a published recording, or the video a request's answer made (owner only). */
async function download(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, key: RelayKey, id: string, name: string): Promise<void> {
  const m = await ctx.store.manifest(id)
  if (!key.owner && m?.publishedBy !== key.keyId) throw new RelayError(403, 'another key published this recording')
  const dir = ctx.store.library.folder(id)
  if (/^engage-reply-[a-z0-9]{6,24}\.webm$/.test(name)) return sendFile(req, res, path.join(dir, name), 'video/webm')
  if (name === 'video.webm' && (await ctx.engage.requests()).some((r) => r.recordingId === id)) return sendFile(req, res, path.join(dir, name), 'video/webm')
  // A recording made through the recorder SDK on the relay: the owner's computer fetches its picture when it adopts it.
  if (key.owner && m?.publishedBy.startsWith('sdk:') && /^video\.(webm|mp4)$/.test(name)) return sendFile(req, res, path.join(dir, name), name.endsWith('mp4') ? 'video/mp4' : 'video/webm')
  throw new RelayError(404, 'not found')
}

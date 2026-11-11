/**
 * The relay's SCIM 2.0 server (RFC 7643 and RFC 7644) at <relay>/scim/v2, for an identity provider (Okta, Microsoft
 * Entra, Google Workspace, OneLogin...) that provisions people into the workspace:
 *   GET    /ServiceProviderConfig, /ResourceTypes[/id], /Schemas[/id]       discovery
 *   GET    /Users?filter=&startIndex=&count=     list, filtered (userName eq "a@b.c"), paged (1-based, at most 200 a page)
 *   POST   /Users                                create (201 and Location; 409 uniqueness for a userName in use)
 *   GET|PUT|PATCH|DELETE /Users/:id              read, replace, patch (add, replace, remove, including active), deprovision
 *   GET    /Groups?filter=...   POST /Groups   GET|PUT|PATCH|DELETE /Groups/:id   members added and removed
 * Every request carries `Authorization: Bearer <token>`; the token is made by the owner (src/relay/sso-api.ts), shown
 * once, and kept only as a SHA-256 hash. Bodies and answers are application/scim+json; errors are the RFC 7644
 * section 3.12 shape. Users are workspace people (store.ts): userName is the email, on a verified domain; `active:false`
 * or DELETE deactivates the person and ends their sessions on the relay before the answer is sent. Attributes this server
 * does not use (phone numbers, addresses, enterprise extension) are accepted and ignored.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Access } from '../../features/share/access.js'
import { serial } from '../../features/sso/lock.js'
import { readSso, writeSso } from '../../features/sso/model.js'
import { readPeople } from '../../features/workspace/people.js'
import { roleFromAttribute, type PersonRole } from '../../features/workspace/roles.js'
import { MAX_RESULTS, resourceTypes, schemas, serviceProviderConfig, URN_ERROR, URN_EXT, URN_GROUP, URN_LIST, URN_PATCH, URN_USER } from './discovery.js'
import { filterWith, type Getter, type Value } from './filter.js'
import { liveGroupsOf, MAX_GROUPS, MAX_USERS, mutate, newGroupWorkspaceId, readScim, ScimError, type ScimFile, type ScimGroup, type ScimUser } from './store.js'

export interface ScimDeps {
  dataDir: string
  /** The relay's public origin. */
  origin: () => string
  access: Access
  clientIp(req: IncomingMessage): string
  now: () => Date
}

const BODY_LIMIT = 1024 * 1024
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/
const USER_ATTRS = new Set(['id', 'externalid', 'username', 'displayname', 'name.givenname', 'name.familyname', 'name.formatted', 'active', 'emails', 'emails.value', 'emails.type', 'emails.primary', 'role', 'meta.lastmodified', 'meta.created'])
const GROUP_ATTRS = new Set(['id', 'externalid', 'displayname', 'members', 'members.value', 'meta.lastmodified', 'meta.created'])
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/scim+json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

function sendError(res: ServerResponse, error: unknown): void {
  const e = error instanceof ScimError ? error : new ScimError(500, undefined, 'something went wrong on the relay')
  if (res.headersSent) return void res.destroy()
  send(res, e.status, { schemas: [URN_ERROR], status: String(e.status), ...(e.scimType ? { scimType: e.scimType } : {}), detail: e.message })
}

async function readJson(req: IncomingMessage): Promise<Obj> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += (part as Buffer).length
    if (size > BODY_LIMIT) throw new ScimError(413, 'tooMany', 'the request body is too large')
    chunks.push(part as Buffer)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (!isObj(value)) throw new Error('not an object')
    return value
  } catch {
    throw new ScimError(400, 'invalidSyntax', 'the body is not a JSON object')
  }
}

const invalid = (detail: string): ScimError => new ScimError(400, 'invalidValue', detail)

function str(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string') throw invalid(`${what} must be a string`)
  if (value.length > max) throw invalid(`${what} is too long`)
  return value
}

function bool(value: unknown, what: string): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true'
  throw invalid(`${what} must be true or false`)
}

/** The role an extension value names; "default" means the settings decide (undefined). */
function roleOf(value: unknown): PersonRole | undefined {
  const v = str(value, 'role', 20).trim().toLowerCase()
  if (v === 'default' || v === '') return undefined
  const role = roleFromAttribute(v)
  if (!role) throw invalid('role must be default, viewer, creator or admin')
  return role
}

// Resources ---------------------------------------------------------------------------------------------------------

function userResource(u: ScimUser, file: ScimFile, base: string): Obj {
  const name = [u.givenName, u.familyName].filter(Boolean).join(' ')
  return {
    schemas: [URN_USER, ...(u.role ? [URN_EXT] : [])],
    id: u.id,
    ...(u.externalId ? { externalId: u.externalId } : {}),
    userName: u.userName,
    ...(u.givenName || u.familyName ? { name: { ...(u.givenName ? { givenName: u.givenName } : {}), ...(u.familyName ? { familyName: u.familyName } : {}), formatted: name } } : {}),
    ...(u.displayName ? { displayName: u.displayName } : {}),
    emails: u.emails.length > 0 ? u.emails : [{ value: u.userName, type: 'work', primary: true }],
    active: u.active,
    groups: liveGroupsOf(file, u.id).map((g) => ({ value: g.id, display: g.displayName, $ref: `${base}/Groups/${g.id}`, type: 'direct' })),
    ...(u.role ? { [URN_EXT]: { role: u.role } } : {}),
    meta: { resourceType: 'User', created: u.created, lastModified: u.lastModified, location: `${base}/Users/${u.id}` },
  }
}

function groupResource(g: ScimGroup, file: ScimFile, base: string): Obj {
  const names = new Map(file.users.map((u) => [u.id, u.userName]))
  return {
    schemas: [URN_GROUP],
    id: g.id,
    ...(g.externalId ? { externalId: g.externalId } : {}),
    displayName: g.displayName,
    members: g.members.filter((m) => names.has(m) && !file.users.find((u) => u.id === m)?.deleted).map((m) => ({ value: m, display: names.get(m), $ref: `${base}/Users/${m}`, type: 'User' })),
    meta: { resourceType: 'Group', created: g.created, lastModified: g.lastModified, location: `${base}/Groups/${g.id}` },
  }
}

const userGetter = (u: ScimUser): Getter => (attr) => {
  const map: Record<string, Value[] | undefined> = {
    id: [u.id], externalid: u.externalId ? [u.externalId] : [], username: [u.userName], displayname: u.displayName ? [u.displayName] : [],
    'name.givenname': u.givenName ? [u.givenName] : [], 'name.familyname': u.familyName ? [u.familyName] : [], 'name.formatted': [[u.givenName, u.familyName].filter(Boolean).join(' ')],
    active: [u.active], emails: u.emails.map((e) => e.value), 'emails.value': u.emails.length ? u.emails.map((e) => e.value) : [u.userName],
    'emails.type': u.emails.flatMap((e) => (e.type ? [e.type] : [])), 'emails.primary': u.emails.flatMap((e) => (e.primary === undefined ? [] : [e.primary])),
    role: u.role ? [u.role] : [], 'meta.lastmodified': [u.lastModified], 'meta.created': [u.created],
  }
  return map[attr]
}

const groupGetter = (g: ScimGroup): Getter => (attr) => {
  const map: Record<string, Value[] | undefined> = {
    id: [g.id], externalid: g.externalId ? [g.externalId] : [], displayname: [g.displayName], members: g.members, 'members.value': g.members,
    'meta.lastmodified': [g.lastModified], 'meta.created': [g.created],
  }
  return map[attr]
}

// Bodies ------------------------------------------------------------------------------------------------------------

interface UserFields { userName: string; externalId?: string; givenName?: string; familyName?: string; displayName?: string; emails: ScimUser['emails']; active: boolean; role?: PersonRole }

function parseEmails(value: unknown): ScimUser['emails'] {
  if (!Array.isArray(value)) throw invalid('emails must be a list')
  return value.slice(0, 5).map((e) => {
    if (!isObj(e)) throw invalid('an email must be an object with a value')
    return { value: str(e['value'], 'emails.value', 254), ...(typeof e['type'] === 'string' ? { type: e['type'].slice(0, 30) } : {}), ...(e['primary'] !== undefined ? { primary: bool(e['primary'], 'emails.primary') } : {}) }
  })
}

function userFields(body: Obj): UserFields {
  const userName = str(body['userName'], 'userName', 254).trim().toLowerCase()
  if (!EMAIL.test(userName)) throw invalid('userName must be an email address; it identifies the person in the workspace')
  const name = isObj(body['name']) ? body['name'] : {}
  const ext = isObj(body[URN_EXT]) ? body[URN_EXT] : {}
  const role = ext['role'] === undefined ? undefined : roleOf(ext['role'])
  return {
    userName,
    ...(body['externalId'] !== undefined ? { externalId: str(body['externalId'], 'externalId', 200) } : {}),
    ...(name['givenName'] !== undefined ? { givenName: str(name['givenName'], 'name.givenName', 80) } : {}),
    ...(name['familyName'] !== undefined ? { familyName: str(name['familyName'], 'name.familyName', 80) } : {}),
    ...(body['displayName'] !== undefined ? { displayName: str(body['displayName'], 'displayName', 80) } : {}),
    emails: body['emails'] === undefined ? [] : parseEmails(body['emails']),
    active: body['active'] === undefined ? true : bool(body['active'], 'active'),
    ...(role ? { role } : {}),
  }
}

// PATCH (RFC 7644 section 3.5.2) -----------------------------------------------------------------------------------

interface Op { op: 'add' | 'replace' | 'remove'; path?: string; value?: unknown }

function parseOps(body: Obj): Op[] {
  const schemasIn = body['schemas']
  if (!Array.isArray(schemasIn) || !schemasIn.some((s) => typeof s === 'string' && s.toLowerCase() === URN_PATCH.toLowerCase())) throw new ScimError(400, 'invalidSyntax', `schemas must include ${URN_PATCH}`)
  const ops = body['Operations']
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 100) throw new ScimError(400, 'invalidSyntax', 'Operations must be a list of 1 to 100 operations')
  return ops.map((o) => {
    if (!isObj(o)) throw new ScimError(400, 'invalidSyntax', 'an operation must be an object')
    const op = typeof o['op'] === 'string' ? o['op'].toLowerCase() : ''
    if (op !== 'add' && op !== 'replace' && op !== 'remove') throw new ScimError(400, 'invalidSyntax', 'op must be add, remove or replace')
    if (o['path'] !== undefined && typeof o['path'] !== 'string') throw new ScimError(400, 'invalidPath', 'path must be a string')
    if (op === 'remove' && !o['path']) throw new ScimError(400, 'noTarget', 'remove needs a path')
    if (op !== 'remove' && o['value'] === undefined) throw invalid('add and replace need a value')
    return { op, ...(o['path'] ? { path: o['path'] as string } : {}), ...(o['value'] !== undefined ? { value: o['value'] } : {}) }
  })
}

/** "emails[type eq \"work\"].value" -> { attr: "emails", filter: "type eq \"work\"", sub: "value" }. */
function splitPath(path: string): { attr: string; filter?: string; sub?: string } {
  let p = path.trim()
  for (const urn of [URN_USER, URN_GROUP]) if (p.toLowerCase().startsWith(`${urn.toLowerCase()}:`)) p = p.slice(urn.length + 1)
  if (p.toLowerCase().startsWith(`${URN_EXT.toLowerCase()}:`)) p = `ext.${p.slice(URN_EXT.length + 1)}`
  const m = /^([A-Za-z0-9_.:$-]+)(?:\[(.+)\])?(?:\.([A-Za-z0-9_$-]+))?$/.exec(p)
  if (!m) throw new ScimError(400, 'invalidPath', `"${path.slice(0, 60)}" is not a valid path`)
  return { attr: m[1]!.toLowerCase(), ...(m[2] ? { filter: m[2] } : {}), ...(m[3] ? { sub: m[3].toLowerCase() } : {}) }
}

function patchUser(user: ScimUser, ops: Op[]): ScimUser {
  let u: ScimUser = { ...user }
  const set = (attr: string, value: unknown, op: Op['op'], filter?: string, sub?: string): void => {
    const full = sub ? `${attr}.${sub}` : attr
    switch (full) {
      case 'active': if (op === 'remove') throw new ScimError(400, 'mutability', 'active cannot be removed; set it to false'); u = { ...u, active: bool(value, 'active') }; return
      case 'username': if (String(value ?? '').trim().toLowerCase() !== u.userName) throw new ScimError(400, 'mutability', 'userName cannot change; deprovision the user and create them again'); return
      case 'externalid': u = { ...u, externalId: op === 'remove' ? undefined : str(value, 'externalId', 200) }; return
      case 'displayname': u = { ...u, displayName: op === 'remove' ? undefined : str(value, 'displayName', 80) }; return
      case 'name.givenname': u = { ...u, givenName: op === 'remove' ? undefined : str(value, 'name.givenName', 80) }; return
      case 'name.familyname': u = { ...u, familyName: op === 'remove' ? undefined : str(value, 'name.familyName', 80) }; return
      case 'ext.role': case 'role': u = { ...u, role: op === 'remove' || value === undefined ? undefined : roleOf(value) }; return
      case 'groups': throw new ScimError(400, 'mutability', 'groups is read-only; change membership on the Group')
      case 'id': case 'meta': throw new ScimError(400, 'mutability', `${full} is read-only`)
      case 'emails': u = { ...u, emails: op === 'remove' ? [] : op === 'add' ? [...u.emails, ...parseEmails(value)].slice(0, 5) : parseEmails(value) }; return
      case 'emails.value': case 'emails.type': case 'emails.primary': {
        const test = filter ? filterWith(filter, new Set(['type', 'primary', 'value'])) : undefined
        const field = full.split('.')[1]!
        const emails = u.emails.map((e) => {
          const get: Getter = (a) => (a === 'type' ? (e.type ? [e.type] : []) : a === 'primary' ? (e.primary === undefined ? [] : [e.primary]) : [e.value])
          if (test && !test(get)) return e
          if (op === 'remove') return field === 'value' ? e : { ...e, [field]: undefined }
          return { ...e, [field]: field === 'primary' ? bool(value, 'emails.primary') : str(value, `emails.${field}`, 254) }
        })
        const touched = emails.some((e, i) => e !== u.emails[i])
        if (!touched && filter && op !== 'remove') throw new ScimError(400, 'noTarget', 'no email matches that path')
        u = { ...u, emails: !touched && !filter && op === 'add' ? [{ value: str(value, 'emails.value', 254) }] : emails }
        return
      }
      default: return
    }
  }
  for (const o of ops) {
    if (o.path) {
      const { attr, filter, sub } = splitPath(o.path)
      if (attr === 'name' && !sub) {
        if (o.op === 'remove') u = { ...u, givenName: undefined, familyName: undefined }
        else if (isObj(o.value)) for (const [k, v] of Object.entries(o.value)) set('name', v, o.op, undefined, k.toLowerCase())
        continue
      }
      set(attr, o.value, o.op, filter, sub)
    } else {
      if (!isObj(o.value)) throw invalid('a value without a path must be an object of attributes')
      for (const [k, v] of Object.entries(o.value)) {
        if (k.toLowerCase() === URN_EXT.toLowerCase()) {
          if (isObj(v) && v['role'] !== undefined) set('ext', v['role'], o.op, undefined, 'role')
        } else if (isObj(v)) for (const [k2, v2] of Object.entries(v)) set(k.toLowerCase(), v2, o.op, undefined, k2.toLowerCase())
        else {
          const { attr, filter, sub } = splitPath(k)
          set(attr, v, o.op, filter, sub)
        }
      }
    }
  }
  return u
}

function memberIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalid('members must be a list of { value: <user id> }')
  return value.map((m) => {
    if (!isObj(m)) throw invalid('a member must be an object with a value')
    return str(m['value'], 'members.value', 80)
  })
}

function patchGroup(group: ScimGroup, ops: Op[]): ScimGroup {
  let g: ScimGroup = { ...group }
  for (const o of ops) {
    const apply = (attr: string, value: unknown, filter?: string): void => {
      if (attr === 'displayname') {
        if (o.op === 'remove') throw new ScimError(400, 'mutability', 'displayName is required')
        g = { ...g, displayName: str(value, 'displayName', 60) }
      } else if (attr === 'externalid') g = { ...g, externalId: o.op === 'remove' ? undefined : str(value, 'externalId', 200) }
      else if (attr === 'members') {
        if (o.op === 'remove') {
          if (filter) {
            const test = filterWith(filter, new Set(['value']))!
            g = { ...g, members: g.members.filter((m) => !test(() => [m])) }
          } else if (value !== undefined) {
            const drop = new Set(memberIds(value))
            g = { ...g, members: g.members.filter((m) => !drop.has(m)) }
          } else g = { ...g, members: [] }
        } else if (o.op === 'add') g = { ...g, members: [...new Set([...g.members, ...memberIds(value)])] }
        else g = { ...g, members: [...new Set(memberIds(value))] }
      } else if (attr === 'id' || attr === 'meta') throw new ScimError(400, 'mutability', `${attr} is read-only`)
    }
    if (o.path) {
      const { attr, filter } = splitPath(o.path)
      apply(attr, o.value, filter)
    } else {
      if (!isObj(o.value)) throw invalid('a value without a path must be an object of attributes')
      for (const [k, v] of Object.entries(o.value)) apply(k.toLowerCase(), v)
    }
  }
  return g
}

// The server --------------------------------------------------------------------------------------------------------

export class ScimServer {
  constructor(private readonly deps: ScimDeps) {}

  private base(): string {
    return `${this.deps.origin()}/scim/v2`
  }

  /** Answers /scim/v2/...; false for any other path. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== '/scim/v2' && !url.pathname.startsWith('/scim/v2/')) return false
    try {
      await this.authenticate(req)
      const parts = url.pathname.split('/').filter(Boolean).slice(2)
      await this.route(req, res, parts, url)
    } catch (error) {
      sendError(res, error)
    }
    return true
  }

  private async authenticate(req: IncomingMessage): Promise<void> {
    const ip = this.deps.clientIp(req)
    const bearer = /^Bearer\s+(\S{20,200})$/i.exec(String(req.headers.authorization ?? ''))
    const config = await readSso(this.deps.dataDir)
    const want = config.scim.tokenHash
    const given = bearer ? createHash('sha256').update(bearer[1]!).digest() : undefined
    const ok = Boolean(want && given && timingSafeEqual(given, Buffer.from(want, 'hex')))
    if (!ok) {
      if (!this.deps.access.allow(`scim-bad:${ip}`, 20)) throw new ScimError(429, 'tooMany', 'too many tries; wait a minute')
      throw new ScimError(401, undefined, want ? 'the bearer token is not valid' : 'SCIM is not turned on for this workspace')
    }
    const last = config.scim.lastUsedAt ? Date.parse(config.scim.lastUsedAt) : 0
    if (this.deps.now().getTime() - last > 5 * 60_000) {
      await serial(this.deps.dataDir, async () => {
        const fresh = await readSso(this.deps.dataDir)
        await writeSso(this.deps.dataDir, { ...fresh, scim: { ...fresh.scim, lastUsedAt: this.deps.now().toISOString() } })
      })
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    const [kind, id, extra] = parts
    const base = this.base()
    if (extra !== undefined || parts.length > 2) throw new ScimError(404, undefined, 'no such resource')
    if (kind === 'ServiceProviderConfig' && !id && method === 'GET') return send(res, 200, serviceProviderConfig(base))
    if (kind === 'ResourceTypes' && method === 'GET') {
      const all = resourceTypes(base)
      const one = id ? all.find((r) => r['id'] === id) : undefined
      if (id && !one) throw new ScimError(404, undefined, 'no such resource type')
      return send(res, 200, one ?? this.list(all, 1, all.length, all.length))
    }
    if (kind === 'Schemas' && method === 'GET') {
      const all = schemas(base)
      const one = id ? all.find((s) => s['id'] === id) : undefined
      if (id && !one) throw new ScimError(404, undefined, 'no such schema')
      return send(res, 200, one ?? this.list(all, 1, all.length, all.length))
    }
    if (kind === 'Users') return this.users(req, res, id, url, method)
    if (kind === 'Groups') return this.groups(req, res, id, url, method)
    throw new ScimError(404, undefined, 'no such SCIM endpoint')
  }

  private list(items: unknown[], start: number, count: number, total: number): Obj {
    return { schemas: [URN_LIST], totalResults: total, startIndex: start, itemsPerPage: items.length, Resources: items.slice(0, count) }
  }

  private page<T>(all: T[], url: URL, test: ((x: T) => boolean) | undefined): { rows: T[]; start: number; total: number } {
    const startRaw = Number(url.searchParams.get('startIndex') ?? 1)
    const countRaw = url.searchParams.get('count')
    const start = Number.isFinite(startRaw) ? Math.max(1, Math.floor(startRaw)) : 1
    const asked = countRaw === null ? MAX_RESULTS : Number(countRaw)
    const count = Number.isFinite(asked) ? Math.min(MAX_RESULTS, Math.max(0, Math.floor(asked))) : MAX_RESULTS
    const hits = test ? all.filter(test) : all
    return { rows: hits.slice(start - 1, start - 1 + count), start, total: hits.length }
  }

  private async users(req: IncomingMessage, res: ServerResponse, id: string | undefined, url: URL, method: string): Promise<void> {
    const base = this.base()
    const now = this.deps.now()
    const file = await readScim(this.deps.dataDir)
    const live = file.users.filter((u) => !u.deleted)
    const find = (): ScimUser => {
      const u = live.find((x) => x.id === id)
      if (!u) throw new ScimError(404, undefined, `no user ${String(id).slice(0, 60)}`)
      return u
    }
    if (!id && method === 'GET') {
      const test = filterWith(url.searchParams.get('filter'), USER_ATTRS)
      const { rows, start, total } = this.page(live, url, test ? (u) => test(userGetter(u)) : undefined)
      return send(res, 200, { schemas: [URN_LIST], totalResults: total, startIndex: start, itemsPerPage: rows.length, Resources: rows.map((u) => userResource(u, file, base)) })
    }
    if (!id && method === 'POST') {
      const fields = userFields(await readJson(req))
      await this.checkDomain(fields.userName)
      const made = await mutate(this.deps.dataDir, now, (f) => {
        if (f.users.some((u) => !u.deleted && u.userName === fields.userName)) throw new ScimError(409, 'uniqueness', `a user named ${fields.userName} already exists`)
        if (f.users.filter((u) => !u.deleted).length >= MAX_USERS) throw new ScimError(400, 'tooMany', `this workspace holds at most ${MAX_USERS} people`)
        const user: ScimUser = { ...fields, id: randomUUID(), created: now.toISOString(), lastModified: now.toISOString(), rev: 0, deleted: false }
        // A user deleted earlier and created again is a new resource: the old tombstone makes way for it.
        return { change: { file: { ...f, users: [...f.users.filter((u) => u.userName !== fields.userName), user] }, users: [user.id] }, result: user.id }
      })
      const after = await readScim(this.deps.dataDir)
      return send(res, 201, userResource(after.users.find((u) => u.id === made)!, after, base), { Location: `${base}/Users/${made}` })
    }
    if (!id) throw new ScimError(405, undefined, 'method not allowed')
    if (method === 'GET') return send(res, 200, userResource(find(), file, base))
    if (method === 'DELETE') {
      find()
      await mutate(this.deps.dataDir, now, (f) => ({ change: { file: { ...f, users: f.users.map((u) => (u.id === id ? { ...u, active: false, deleted: true } : u)) }, users: [id] }, result: undefined }))
      return send(res, 204)
    }
    if (method === 'PUT' || method === 'PATCH') {
      const current = find()
      const body = await readJson(req)
      const next = method === 'PUT' ? this.replaceUser(current, userFields(body)) : patchUser(current, parseOps(body))
      await this.checkDomain(next.userName)
      const out = await mutate(this.deps.dataDir, now, (f) => {
        if (f.users.some((u) => u.id !== id && !u.deleted && u.userName === next.userName)) throw new ScimError(409, 'uniqueness', `a user named ${next.userName} already exists`)
        return { change: { file: { ...f, users: f.users.map((u) => (u.id === id ? next : u)) }, users: [id] }, result: id }
      })
      const after = await readScim(this.deps.dataDir)
      return send(res, 200, userResource(after.users.find((u) => u.id === out)!, after, base))
    }
    throw new ScimError(405, undefined, 'method not allowed')
  }

  private replaceUser(current: ScimUser, f: UserFields): ScimUser {
    if (f.userName !== current.userName) throw new ScimError(400, 'mutability', 'userName cannot change; deprovision the user and create them again')
    return { id: current.id, created: current.created, lastModified: current.lastModified, rev: current.rev, deleted: false, ...f }
  }

  /** A user's address must be on a domain the owner verified: otherwise anyone with the token could mint any address. */
  private async checkDomain(email: string): Promise<void> {
    const domain = email.split('@')[1] ?? ''
    const verified = (await readSso(this.deps.dataDir)).domains.some((d) => d.status === 'verified' && d.domain === domain)
    if (!verified) throw invalid(`${domain} is not a verified domain of this workspace; verify it in Settings, SSO and provisioning first`)
  }

  private async groups(req: IncomingMessage, res: ServerResponse, id: string | undefined, url: URL, method: string): Promise<void> {
    const base = this.base()
    const now = this.deps.now()
    const file = await readScim(this.deps.dataDir)
    const live = file.groups.filter((g) => !g.deleted)
    const find = (): ScimGroup => {
      const g = live.find((x) => x.id === id)
      if (!g) throw new ScimError(404, undefined, `no group ${String(id).slice(0, 60)}`)
      return g
    }
    const known = new Set(file.users.filter((u) => !u.deleted).map((u) => u.id))
    const checkMembers = (members: string[]): void => {
      const missing = members.find((m) => !known.has(m))
      if (missing) throw invalid(`member ${missing.slice(0, 60)} is not a user of this workspace`)
    }
    if (!id && method === 'GET') {
      const test = filterWith(url.searchParams.get('filter'), GROUP_ATTRS)
      const { rows, start, total } = this.page(live, url, test ? (g) => test(groupGetter(g)) : undefined)
      return send(res, 200, { schemas: [URN_LIST], totalResults: total, startIndex: start, itemsPerPage: rows.length, Resources: rows.map((g) => groupResource(g, file, base)) })
    }
    if (!id && method === 'POST') {
      const body = await readJson(req)
      const displayName = str(body['displayName'], 'displayName', 60).trim()
      if (!displayName) throw invalid('displayName is required')
      const members = body['members'] === undefined ? [] : [...new Set(memberIds(body['members']))]
      checkMembers(members)
      const externalId = body['externalId'] === undefined ? undefined : str(body['externalId'], 'externalId', 200)
      const workspaceGroups = (await readPeople(this.deps.dataDir)).groups
      const made = await mutate(this.deps.dataDir, now, (f) => {
        if (f.groups.some((g) => !g.deleted && g.displayName.toLowerCase() === displayName.toLowerCase())) throw new ScimError(409, 'uniqueness', `a group named ${displayName} already exists`)
        if (f.groups.filter((g) => !g.deleted).length >= MAX_GROUPS) throw new ScimError(400, 'tooMany', `this workspace holds at most ${MAX_GROUPS} groups`)
        const group: ScimGroup = { id: randomUUID(), ...(externalId ? { externalId } : {}), displayName, members, workspaceId: newGroupWorkspaceId(f, workspaceGroups, displayName), created: now.toISOString(), lastModified: now.toISOString(), rev: 0, deleted: false }
        return { change: { file: { ...f, groups: [...f.groups, group] }, groups: [group.id] }, result: group.id }
      })
      const after = await readScim(this.deps.dataDir)
      return send(res, 201, groupResource(after.groups.find((g) => g.id === made)!, after, base), { Location: `${base}/Groups/${made}` })
    }
    if (!id) throw new ScimError(405, undefined, 'method not allowed')
    if (method === 'GET') return send(res, 200, groupResource(find(), file, base))
    if (method === 'DELETE') {
      find()
      await mutate(this.deps.dataDir, now, (f) => ({ change: { file: { ...f, groups: f.groups.map((g) => (g.id === id ? { ...g, deleted: true, members: [] } : g)) }, groups: [id], users: f.groups.find((g) => g.id === id)?.members ?? [] }, result: undefined }))
      return send(res, 204)
    }
    if (method === 'PUT' || method === 'PATCH') {
      const current = find()
      const body = await readJson(req)
      let next: ScimGroup
      if (method === 'PUT') {
        const displayName = str(body['displayName'], 'displayName', 60).trim()
        if (!displayName) throw invalid('displayName is required')
        next = { ...current, displayName, members: body['members'] === undefined ? [] : [...new Set(memberIds(body['members']))], externalId: body['externalId'] === undefined ? undefined : str(body['externalId'], 'externalId', 200) }
      } else next = patchGroup(current, parseOps(body))
      checkMembers(next.members)
      await mutate(this.deps.dataDir, now, (f) => {
        if (f.groups.some((g) => g.id !== id && !g.deleted && g.displayName.toLowerCase() === next.displayName.toLowerCase())) throw new ScimError(409, 'uniqueness', `a group named ${next.displayName} already exists`)
        return { change: { file: { ...f, groups: f.groups.map((g) => (g.id === id ? next : g)) }, groups: [id], users: [...current.members, ...next.members] }, result: undefined }
      })
      const after = await readScim(this.deps.dataDir)
      return send(res, 200, groupResource(after.groups.find((g) => g.id === id)!, after, base))
    }
    throw new ScimError(405, undefined, 'method not allowed')
  }
}

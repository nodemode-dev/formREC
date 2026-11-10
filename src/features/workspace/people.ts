/**
 * The people this library knows: the owner's account (the name, email and avatar used on comments and shares), the
 * people and contacts (added, imported from a CSV or vCard file, invited, or let in by a domain), each with a role
 * (roles.ts: admin, creator, viewer; the owner is the person at this computer and is not in the list), groups of
 * them, the optional seat limit, the pending invitations (invitations.ts) and the pending domain-join requests.
 * A person can be deactivated (kept, but no longer let through gated shares or any role) and then deleted
 * (leaving.ts handles their recordings).
 *
 * Stored in <data>/workspace/people.json and account.json; the avatar and logo as avatar.png|jpg, logo.png|jpg.
 * people.json is version 2; a version 1 file (no roles) is read with every person a viewer and saved as version 2.
 */
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { featureDir, readFeatureJson, writeFeatureJson } from '../store.js'
import { FEATURE_ID } from './policy.js'
import { PersonRoleSchema, type Role } from './roles.js'

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/
const Email = z.string().trim().toLowerCase().email().max(254)
const SPACE_ID = /^[a-z0-9][a-z0-9-]{0,40}$/

export const PersonSchema = z.object({
  id: z.string().regex(ID),
  name: z.string().trim().min(1).max(80),
  email: Email,
  groups: z.array(z.string().regex(ID)).max(20).default([]),
  active: z.boolean().default(true),
  addedAt: z.string(),
  /** What the person may do (roles.ts); contacts from before roles existed are viewers. */
  role: PersonRoleSchema.default('viewer'),
  /** How they came: added, imported, invited, domain, idp. */
  via: z.enum(['added', 'imported', 'invited', 'domain', 'idp']).default('added'),
  deactivatedAt: z.string().optional(),
})
export type Person = z.infer<typeof PersonSchema>

export const GroupSchema = z.object({ id: z.string().regex(ID), name: z.string().trim().min(1).max(60) })
export type Group = z.infer<typeof GroupSchema>

/** An invitation to join with a role (invitations.ts). Only the token's hash is stored. */
export const InvitationSchema = z.object({
  id: z.string().regex(ID),
  email: Email,
  role: PersonRoleSchema,
  spaces: z.array(z.string().regex(SPACE_ID)).max(50).default([]),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().optional(),
  revokedAt: z.string().optional(),
  /** Who sent it: 'owner' or an admin's email. */
  by: z.string().max(254).default('owner'),
})
export type Invitation = z.infer<typeof InvitationSchema>

/** Someone on an approved domain who asked to join and waits for an admin (domain join, R4-24). */
export const JoinRequestSchema = z.object({
  id: z.string().regex(ID),
  email: Email,
  name: z.string().trim().min(1).max(80),
  requestedAt: z.string(),
})
export type JoinRequest = z.infer<typeof JoinRequestSchema>

export const PeopleSchema = z.object({
  version: z.literal(2).default(2),
  people: z.array(PersonSchema).max(5000).default([]),
  groups: z.array(GroupSchema).max(200).default([]),
  /** Seats (admins and creators, with the owner) the workspace is meant to have; null: no limit. It warns, never removes. */
  seatLimit: z.number().int().min(1).max(100_000).nullable().default(null),
  invitations: z.array(InvitationSchema).max(5000).default([]),
  requests: z.array(JoinRequestSchema).max(1000).default([]),
})
export type People = z.infer<typeof PeopleSchema>

export const AccountSchema = z.object({
  name: z.string().trim().max(80).default(''),
  email: z.union([Email, z.literal('')]).default(''),
  avatar: z.enum(['png', 'jpg']).nullable().default(null),
})
export type Account = z.infer<typeof AccountSchema>

export class PeopleError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const emptyPeople = (): People => PeopleSchema.parse({})

/** The people file, migrated: a file from before roles (no version) is saved again as version 2 on its first read. */
export async function readPeople(dataDir: string): Promise<People> {
  const found = await readFeatureJson(dataDir, FEATURE_ID, 'people', PeopleSchema)
  if (!found) return emptyPeople()
  const raw = await readFeatureJson(dataDir, FEATURE_ID, 'people', z.object({ version: z.number().optional() }).passthrough()).catch(() => undefined)
  if (raw && raw.version !== 2) await savePeople(dataDir, found).catch(() => undefined)
  return found
}

/** Save the whole people file (the callers below change a copy and save it; invitations.ts does the same). */
export async function savePeople(dataDir: string, value: People): Promise<People> {
  return writeFeatureJson(dataDir, FEATURE_ID, 'people', PeopleSchema, value)
}

export { idFor }

function idFor(name: string, taken: Set<string>): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'person'
  let id = base
  while (taken.has(id)) id = `${base}-${randomBytes(2).toString('hex')}`
  return id
}

/** Whether email belongs to an active person this library knows (what gated shares ask). */
export async function knownEmail(dataDir: string): Promise<(email: string) => boolean> {
  const { people } = await readPeople(dataDir)
  const set = new Set(people.filter((p) => p.active).map((p) => p.email))
  return (email) => set.has(email.trim().toLowerCase())
}

/** The groups an email's person is in (for the network-link rule). */
export async function groupsOf(dataDir: string, email: string): Promise<string[]> {
  const { people } = await readPeople(dataDir)
  return people.find((p) => p.active && p.email === email.trim().toLowerCase())?.groups ?? []
}

/**
 * The role an email holds here: 'owner' for the account's email, the person's role while active, undefined for
 * someone the workspace does not know or has deactivated.
 */
export async function roleOf(dataDir: string, email: string): Promise<Role | undefined> {
  const e = email.trim().toLowerCase()
  const account = await readAccount(dataDir)
  if (account.email && account.email.toLowerCase() === e) return 'owner'
  const { people } = await readPeople(dataDir)
  const found = people.find((p) => p.email === e && p.active)
  return found?.role
}

export const NewPersonSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: Email,
  groups: z.array(z.string().regex(ID)).max(20).optional(),
  role: PersonRoleSchema.optional(),
  via: PersonSchema.shape.via.optional(),
}).strict()

export async function addPeople(dataDir: string, input: z.infer<typeof NewPersonSchema>[], now = new Date()): Promise<{ added: Person[]; skipped: string[] }> {
  const current = await readPeople(dataDir)
  const taken = new Set(current.people.map((p) => p.id))
  const emails = new Set(current.people.map((p) => p.email))
  const groups = new Set(current.groups.map((g) => g.id))
  const added: Person[] = []
  const skipped: string[] = []
  for (const raw of input) {
    const one = NewPersonSchema.parse(raw)
    if (emails.has(one.email)) { skipped.push(one.email); continue }
    const id = idFor(one.name, taken)
    taken.add(id)
    emails.add(one.email)
    added.push(PersonSchema.parse({
      id, name: one.name, email: one.email, groups: (one.groups ?? []).filter((g) => groups.has(g)), addedAt: now.toISOString(),
      role: one.role ?? 'viewer', via: one.via ?? 'added',
    }))
  }
  if (current.people.length + added.length > 5000) throw new PeopleError(413, 'a library knows at most 5000 people')
  await savePeople(dataDir, { ...current, people: [...current.people, ...added] })
  return { added, skipped }
}

export const PersonPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  groups: z.array(z.string().regex(ID)).max(20).optional(),
  active: z.boolean().optional(),
  role: PersonRoleSchema.optional(),
}).strict()

export async function updatePerson(dataDir: string, id: string, patch: z.infer<typeof PersonPatchSchema>, now = new Date()): Promise<Person> {
  const change = PersonPatchSchema.parse(patch)
  const current = await readPeople(dataDir)
  const found = current.people.find((p) => p.id === id)
  if (!found) throw new PeopleError(404, `no person ${id}`)
  const groups = new Set(current.groups.map((g) => g.id))
  const deactivatedAt = change.active === undefined ? found.deactivatedAt : change.active ? undefined : found.deactivatedAt ?? now.toISOString()
  const next = PersonSchema.parse({ ...found, ...change, deactivatedAt, groups: (change.groups ?? found.groups).filter((g) => groups.has(g)) })
  await savePeople(dataDir, { ...current, people: current.people.map((p) => (p.id === id ? next : p)) })
  return next
}

/** Delete a person for good: they must be deactivated first, and the caller types their email to confirm (as Loom asks). */
export async function deletePerson(dataDir: string, id: string, confirmEmail: string): Promise<Person> {
  const current = await readPeople(dataDir)
  const found = current.people.find((p) => p.id === id)
  if (!found) throw new PeopleError(404, `no person ${id}`)
  if (found.active) throw new PeopleError(409, 'deactivate this person first')
  if (confirmEmail.trim().toLowerCase() !== found.email) throw new PeopleError(400, 'type the person\'s email to confirm')
  await savePeople(dataDir, { ...current, people: current.people.filter((p) => p.id !== id) })
  return found
}

export async function addGroup(dataDir: string, name: string): Promise<Group> {
  const current = await readPeople(dataDir)
  const group = GroupSchema.parse({ id: idFor(name, new Set(current.groups.map((g) => g.id))), name })
  await savePeople(dataDir, { ...current, groups: [...current.groups, group] })
  return group
}

export async function removeGroup(dataDir: string, id: string): Promise<void> {
  const current = await readPeople(dataDir)
  if (!current.groups.some((g) => g.id === id)) throw new PeopleError(404, `no group ${id}`)
  await savePeople(dataDir, {
    ...current,
    groups: current.groups.filter((g) => g.id !== id),
    people: current.people.map((p) => ({ ...p, groups: p.groups.filter((g) => g !== id) })),
  })
}

/** One CSV line split on commas, with "quoted, fields" and "" escapes. */
function csvFields(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ }
      else if (c === '"') quoted = false
      else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',' || c === ';') { out.push(cur.trim()); cur = '' }
    else cur += c
  }
  out.push(cur.trim())
  return out
}

/**
 * Contacts from a CSV export (Google, Outlook, Slack: a header row naming name or first/last name and email columns)
 * or a vCard file (FN and EMAIL). Rows without a valid email are reported, not imported.
 */
export function parseContacts(text: string, format: 'csv' | 'vcard'): { contacts: { name: string; email: string }[]; rejected: number } {
  const contacts: { name: string; email: string }[] = []
  let rejected = 0
  const push = (name: string, email: string): void => {
    const ok = Email.safeParse(email)
    if (!ok.success) { rejected++; return }
    contacts.push({ name: (name.trim() || ok.data.split('@')[0]!).slice(0, 80), email: ok.data })
  }
  if (format === 'vcard') {
    // Unfold continuation lines first (RFC 6350: a line starting with a space continues the previous one).
    const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
    let name = ''
    let email = ''
    for (const line of lines) {
      const upper = line.toUpperCase()
      if (upper.startsWith('BEGIN:VCARD')) { name = ''; email = '' }
      else if (/^FN[;:]/i.test(line)) name = line.slice(line.indexOf(':') + 1)
      else if (/^(ITEM\d+\.)?EMAIL[;:]/i.test(line) && !email) email = line.slice(line.indexOf(':') + 1)
      else if (upper.startsWith('END:VCARD')) push(name.replace(/\\,/g, ','), email)
    }
    return { contacts, rejected }
  }
  const rows = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (rows.length === 0) return { contacts, rejected }
  const head = csvFields(rows[0]!).map((h) => h.toLowerCase())
  const col = (...names: string[]): number => head.findIndex((h) => names.some((n) => h === n || h.includes(n)))
  const emailCol = col('e-mail address', 'email', 'e-mail', 'mail')
  const nameCol = head.findIndex((h) => h === 'name' || h === 'full name' || h === 'display name')
  const firstCol = col('first name', 'given name')
  const lastCol = col('last name', 'family name')
  if (emailCol < 0) return { contacts, rejected: rows.length - 1 }
  for (const row of rows.slice(1)) {
    const f = csvFields(row)
    const name = nameCol >= 0 ? f[nameCol] ?? '' : [firstCol >= 0 ? f[firstCol] : '', lastCol >= 0 ? f[lastCol] : ''].filter(Boolean).join(' ')
    push(name, f[emailCol] ?? '')
  }
  return { contacts, rejected }
}

export async function readAccount(dataDir: string): Promise<Account> {
  return (await readFeatureJson(dataDir, FEATURE_ID, 'account', AccountSchema).catch(() => undefined)) ?? AccountSchema.parse({})
}

export const AccountPatchSchema = AccountSchema.omit({ avatar: true }).partial().strict()

export async function setAccount(dataDir: string, patch: z.infer<typeof AccountPatchSchema>): Promise<Account> {
  const change = AccountPatchSchema.parse(patch)
  return writeFeatureJson(dataDir, FEATURE_ID, 'account', AccountSchema, AccountSchema.parse({ ...(await readAccount(dataDir)), ...change }))
}

export async function setAvatar(dataDir: string, avatar: 'png' | 'jpg' | null): Promise<Account> {
  return writeFeatureJson(dataDir, FEATURE_ID, 'account', AccountSchema, { ...(await readAccount(dataDir)), avatar })
}

/** PNG or JPEG by its first bytes; anything else is refused. */
export function imageKind(bytes: Uint8Array): 'png' | 'jpg' | undefined {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  return undefined
}

/** Save an image under a fixed name (avatar or logo), replacing the other extension. Returns its kind. */
export async function saveImage(dataDir: string, name: 'avatar' | 'logo', bytes: Uint8Array): Promise<'png' | 'jpg'> {
  const kind = imageKind(bytes)
  if (!kind) throw new PeopleError(415, 'send a PNG or JPEG image')
  const dir = await featureDir(dataDir, FEATURE_ID)
  const tmp = path.join(dir, `${name}.${randomBytes(4).toString('hex')}.tmp`)
  await writeFile(tmp, bytes, { mode: 0o600 })
  await rm(path.join(dir, `${name}.${kind === 'png' ? 'jpg' : 'png'}`), { force: true })
  await rename(tmp, path.join(dir, `${name}.${kind}`))
  return kind
}

export async function removeImage(dataDir: string, name: 'avatar' | 'logo'): Promise<void> {
  const dir = await featureDir(dataDir, FEATURE_ID)
  await rm(path.join(dir, `${name}.png`), { force: true })
  await rm(path.join(dir, `${name}.jpg`), { force: true })
}

/** The path of the saved image (fixed names only), for the share listener and the loopback route. */
export async function imagePath(dataDir: string, name: 'avatar' | 'logo', kind: 'png' | 'jpg' | null): Promise<string | undefined> {
  if (!kind) return undefined
  const file = path.join(await featureDir(dataDir, FEATURE_ID), `${name}.${kind}`)
  return readFile(file).then(() => file, () => undefined)
}

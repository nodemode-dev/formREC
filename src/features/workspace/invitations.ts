/**
 * Invitations and domain join (R4-23, R4-24).
 *
 * An invitation names an email, a role and optional spaces. Its token is random, only the SHA-256 of it is stored
 * (in people.json, so the relay gets it with the workspace snapshot), it lives 7 days, can be revoked, and works once.
 * The link is <origin>/s-api/invite/<token>, answered by the share request handler (share/invite.ts) on the LAN
 * listener, the tunnel and the relay. Accepting needs the invitee signed in as the invited email when the server has a
 * sign-in method; when it has none, the emailed link alone is the proof (the same trust the one-time codes have).
 *
 * Domain join: the workspace's allowed domains and `domainJoin` mode. A signed-in viewer whose email is on an allowed
 * domain asks to join: 'instant' makes them a creator at once, 'approval' puts a request in front of an admin
 * (approveRequest / denyRequest). 'off' refuses.
 */
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { LibraryStore } from '../library/store.js'
import { logActivity } from './activity.js'
import { addPeople, idFor, PeopleError, readPeople, savePeople, type Invitation, type Person } from './people.js'
import { FEATURE_ID, policy } from './policy.js'
import { PersonRoleSchema, type PersonRole } from './roles.js'
import { saveVisibilitySnapshot, VisibilitySchema } from './visibility.js'
import { readFeatureJson } from '../store.js'

export const INVITE_DAYS = 7
const DAY = 86_400_000
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export const InviteInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: PersonRoleSchema.default('viewer'),
  spaces: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/)).max(50).default([]),
}).strict()
export type InviteInput = z.input<typeof InviteInputSchema>

/** What a client is shown of an invitation: never the hash. */
export type InvitationView = Omit<Invitation, 'tokenHash'> & { state: 'open' | 'used' | 'revoked' | 'expired' }

export function stateOf(i: Invitation, now: Date): InvitationView['state'] {
  if (i.usedAt) return 'used'
  if (i.revokedAt) return 'revoked'
  return Date.parse(i.expiresAt) <= now.getTime() ? 'expired' : 'open'
}

export function viewOf(i: Invitation, now: Date): InvitationView {
  const { tokenHash: _hash, ...rest } = i
  return { ...rest, state: stateOf(i, now) }
}

/** Make an invitation. The token is returned once and never stored. An open one for the same email is replaced (revoked). */
export async function createInvitation(dataDir: string, input: InviteInput, by = 'owner', now = new Date()): Promise<{ invitation: InvitationView; token: string }> {
  const one = InviteInputSchema.parse(input)
  const current = await readPeople(dataDir)
  if (current.people.some((p) => p.email === one.email && p.active)) throw new PeopleError(409, 'that person is already here')
  const token = randomBytes(24).toString('base64url')
  const taken = new Set(current.invitations.map((i) => i.id))
  const invitation: Invitation = {
    id: idFor(`invite-${one.email.split('@')[0]}`, taken), email: one.email, role: one.role, spaces: one.spaces, tokenHash: hashToken(token),
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + INVITE_DAYS * DAY).toISOString(), by,
  }
  const others = current.invitations.map((i) => (i.email === one.email && stateOf(i, now) === 'open' ? { ...i, revokedAt: now.toISOString() } : i))
  await savePeople(dataDir, { ...current, invitations: [...others, invitation].slice(-5000) })
  await logActivity(dataDir, { actor: by, action: 'person-invited', target: one.email, detail: `${one.role}${one.spaces.length ? `, spaces ${one.spaces.join(' ')}` : ''}` }, now)
  return { invitation: viewOf(invitation, now), token }
}

export async function listInvitations(dataDir: string, now = new Date()): Promise<InvitationView[]> {
  return (await readPeople(dataDir)).invitations.map((i) => viewOf(i, now)).reverse()
}

export async function revokeInvitation(dataDir: string, id: string, by = 'owner', now = new Date()): Promise<InvitationView> {
  const current = await readPeople(dataDir)
  const found = current.invitations.find((i) => i.id === id)
  if (!found) throw new PeopleError(404, `no invitation ${id}`)
  if (found.usedAt) throw new PeopleError(409, 'that invitation was already used')
  const next = { ...found, revokedAt: found.revokedAt ?? now.toISOString() }
  await savePeople(dataDir, { ...current, invitations: current.invitations.map((i) => (i.id === id ? next : i)) })
  await logActivity(dataDir, { actor: by, action: 'invitation-revoked', target: found.email }, now)
  return viewOf(next, now)
}

export interface InviteMailResult {
  sent: boolean
  via?: string
  /** Why it was not sent (mail is not set up, or the send failed); the link can still be copied. */
  problem?: string
  link: string
}

/** Email the invitation. Never throws: without mail the answer says so clearly and carries the link to copy. */
export async function mailInvitation(dataDir: string, invitation: Pick<Invitation, 'email' | 'role' | 'expiresAt'>, link: string, inviter: string): Promise<InviteMailResult> {
  try {
    const mail = await import('../../mail/index.js')
    const status = await mail.mailStatus(dataDir)
    if (!status.configured) {
      return { sent: false, link, problem: `Email is not set up${status.problem ? ` (${status.problem})` : ''}. Set it up in Settings, Email, or copy the link and send it yourself.` }
    }
    const when = invitation.expiresAt.slice(0, 10)
    const sent = await mail.sendMail(dataDir, {
      to: [invitation.email],
      subject: `${inviter} invited you to FormRec`,
      text: `${inviter} invited you to join their FormRec workspace as a ${invitation.role}.\n\nOpen this link to accept (it works once, until ${when}):\n\n${link}\n\nIf you did not expect this, ignore this message.\n`,
      html: `<p>${escapeHtml(inviter)} invited you to join their FormRec workspace as a ${invitation.role}.</p><p><a href="${escapeHtml(link)}">Accept the invitation</a> (it works once, until ${when}).</p><p>If you did not expect this, ignore this message.</p>`,
    })
    return { sent: true, via: sent.via, link }
  } catch (error) {
    return { sent: false, link, problem: `The email could not be sent: ${(error as Error).message}. Copy the link and send it yourself.` }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
}

export type InviteLookup = { ok: true; invitation: Invitation } | { ok: false; status: number; reason: 'unknown' | 'used' | 'revoked' | 'expired' }

/** The invitation a token opens, and whether it still can be accepted. */
export async function lookupInvitation(dataDir: string, token: string, now = new Date()): Promise<InviteLookup> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return { ok: false, status: 404, reason: 'unknown' }
  const hash = hashToken(token)
  const found = (await readPeople(dataDir)).invitations.find((i) => i.tokenHash === hash)
  if (!found) return { ok: false, status: 404, reason: 'unknown' }
  const state = stateOf(found, now)
  if (state === 'open') return { ok: true, invitation: found }
  return { ok: false, status: 410, reason: state }
}

export interface AcceptEnv {
  dataDir: string
  library?: Library
  now?: Date
  /** Whether this server has a sign-in method (email link or OpenID Connect); without one the link alone is the proof. */
  signInConfigured: boolean
}

export type Accepted =
  | { ok: true; person: Person; spaces: string[] }
  | { ok: false; status: number; reason: 'unknown' | 'used' | 'revoked' | 'expired' | 'sign-in' | 'wrong-email' }

/**
 * Accept an invitation. With a sign-in method on the server the signed-in email must be the invited one (a different
 * signed-in email is refused and the invitation stays open); without one the link is the proof. Single use: the
 * invitation is marked used in the same write that adds the person.
 */
export function acceptInvitation(env: AcceptEnv, token: string, signedIn: { email: string; name: string } | undefined): Promise<Accepted> {
  const next = (chains.get(env.dataDir) ?? Promise.resolve()).then(() => accept(env, token, signedIn))
  chains.set(env.dataDir, next.catch(() => undefined))
  return next
}

const chains = new Map<string, Promise<unknown>>()

async function accept(env: AcceptEnv, token: string, signedIn: { email: string; name: string } | undefined): Promise<Accepted> {
  const now = env.now ?? new Date()
  const looked = await lookupInvitation(env.dataDir, token, now)
  if (!looked.ok) return looked
  const inv = looked.invitation
  if (env.signInConfigured) {
    if (!signedIn) return { ok: false, status: 401, reason: 'sign-in' }
    if (signedIn.email.trim().toLowerCase() !== inv.email) return { ok: false, status: 403, reason: 'wrong-email' }
  }
  const current = await readPeople(env.dataDir)
  // Claim it first, so two requests cannot both pass: the loser reads it as used.
  const fresh = current.invitations.find((i) => i.id === inv.id)
  if (!fresh || fresh.usedAt || fresh.revokedAt) return { ok: false, status: 410, reason: 'used' }
  const name = (signedIn?.name || inv.email.split('@')[0] || 'Member').slice(0, 80)
  const existing = current.people.find((p) => p.email === inv.email)
  let person: Person
  let people = current.people
  if (existing) {
    person = { ...existing, active: true, role: inv.role, deactivatedAt: undefined, via: 'invited' }
    people = people.map((p) => (p.email === inv.email ? person : p))
  } else {
    const taken = new Set(people.map((p) => p.id))
    person = { id: idFor(name, taken), name, email: inv.email, groups: [], active: true, addedAt: now.toISOString(), role: inv.role, via: 'invited' }
    people = [...people, person]
  }
  await savePeople(env.dataDir, { ...current, people, invitations: current.invitations.map((i) => (i.id === inv.id ? { ...i, usedAt: now.toISOString() } : i)) })
  const spaces = await joinSpaces(env, inv.email, inv.spaces)
  await logActivity(env.dataDir, { actor: inv.email, action: 'invitation-accepted', target: inv.email, detail: `${inv.role}${spaces.length ? `, spaces ${spaces.join(' ')}` : ''}` }, now)
  return { ok: true, person, spaces }
}

/** Put an email into spaces: the library's spaces on the owner's computer; the pushed copy where there is one (a relay). */
export async function joinSpaces(env: Pick<AcceptEnv, 'dataDir' | 'library'>, email: string, spaces: readonly string[]): Promise<string[]> {
  if (spaces.length === 0) return []
  const pushed = await readFeatureJson(env.dataDir, FEATURE_ID, 'visibility', VisibilitySchema).catch(() => undefined)
  if (pushed) {
    const closed = { ...pushed.closed }
    const joined: string[] = []
    for (const s of spaces) if (closed[s]) { closed[s] = [...new Set([...closed[s]!, email])]; joined.push(s) }
    await saveVisibilitySnapshot(env.dataDir, { ...pushed, closed })
    return joined
  }
  if (!env.library) return []
  return new LibraryStore(env.library, env.dataDir).addMember(email, spaces)
}

// Domain join ------------------------------------------------------------------------------------------------------

export type JoinResult =
  | { status: 'joined'; person: Person }
  | { status: 'pending' }
  | { status: 'already'; person: Person }
  | { status: 'refused'; reason: string }

/** A signed-in viewer asks to join the workspace through an approved domain. */
export async function requestJoin(env: { dataDir: string; now?: Date }, who: { email: string; name: string }): Promise<JoinResult> {
  const now = env.now ?? new Date()
  const email = who.email.trim().toLowerCase()
  const rules = await policy(env.dataDir)
  const current = await readPeople(env.dataDir)
  const have = current.people.find((p) => p.email === email)
  if (have?.active) return { status: 'already', person: have }
  if (rules.domainJoin === 'off') return { status: 'refused', reason: 'this workspace does not let people join by domain' }
  if (!rules.allowedDomains.includes(email.split('@')[1] ?? '')) return { status: 'refused', reason: 'your email domain is not approved for this workspace' }
  if (rules.domainJoin === 'approval') {
    if (current.requests.some((r) => r.email === email)) return { status: 'pending' }
    const taken = new Set(current.requests.map((r) => r.id))
    const request = { id: idFor(`join-${email.split('@')[0]}`, taken), email, name: (who.name || email.split('@')[0]!).slice(0, 80), requestedAt: now.toISOString() }
    await savePeople(env.dataDir, { ...current, requests: [...current.requests, request].slice(-1000) })
    await logActivity(env.dataDir, { actor: email, action: 'join-requested', target: email }, now)
    return { status: 'pending' }
  }
  const { added } = await addPeople(env.dataDir, [{ name: (who.name || email.split('@')[0]!).slice(0, 80), email, role: 'creator', via: 'domain' }], now)
  let person = added[0]
  if (!person) {
    const reactivated = { ...have!, active: true, role: 'creator' as PersonRole, via: 'domain' as const, deactivatedAt: undefined }
    await savePeople(env.dataDir, { ...current, people: current.people.map((p) => (p.email === email ? reactivated : p)) })
    person = reactivated
  }
  await logActivity(env.dataDir, { actor: email, action: 'joined-by-domain', target: email, detail: 'creator, instant access' }, now)
  return { status: 'joined', person }
}

/** An admin lets a pending request in, with a role (creator by default). */
export async function approveRequest(dataDir: string, id: string, role: PersonRole = 'creator', by = 'owner', now = new Date()): Promise<Person> {
  const current = await readPeople(dataDir)
  const req = current.requests.find((r) => r.id === id)
  if (!req) throw new PeopleError(404, `no request ${id}`)
  await savePeople(dataDir, { ...current, requests: current.requests.filter((r) => r.id !== id) })
  const { added } = await addPeople(dataDir, [{ name: req.name, email: req.email, role, via: 'domain' }], now)
  let person = added[0]
  if (!person) {
    const again = await readPeople(dataDir)
    const have = again.people.find((p) => p.email === req.email)!
    person = { ...have, active: true, role, via: 'domain', deactivatedAt: undefined }
    await savePeople(dataDir, { ...again, people: again.people.map((p) => (p.email === req.email ? person! : p)) })
  }
  await logActivity(dataDir, { actor: by, action: 'join-approved', target: req.email, detail: role }, now)
  return person
}

export async function denyRequest(dataDir: string, id: string, by = 'owner', now = new Date()): Promise<void> {
  const current = await readPeople(dataDir)
  const req = current.requests.find((r) => r.id === id)
  if (!req) throw new PeopleError(404, `no request ${id}`)
  await savePeople(dataDir, { ...current, requests: current.requests.filter((r) => r.id !== id) })
  await logActivity(dataDir, { actor: by, action: 'join-denied', target: req.email }, now)
}

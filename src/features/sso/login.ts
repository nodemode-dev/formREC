/**
 * SSO at sign-in (R4-42, R4-24 Domain Capture), called by share/viewer-auth.ts on whichever server answers sign-in:
 *   ssoProviderFor   the connection a /s-api/auth/oidc/sso-xxxxxxxx/... or /s-api/auth/saml/sso-xxxxxxxx/... path names,
 *                    only for a verified domain; a domain's connection is OpenID Connect or SAML 2.0 (`kind`)
 *   ssoForEmail      the connection that serves an address (for "sign in with SSO" on the page)
 *   enforcedFor      whether an address must use SSO (Enforce SSO): email links and other providers are refused for it
 *   completeSso      a person came back from the domain's IdP (an ID token's claims or a SAML assertion's attributes):
 *                    just-in-time provisioning with the role from the owner's claim or attribute (default, creator,
 *                    viewer, admin) or the domain's default role; a deactivated person stays out; without Domain
 *                    Capture only people the workspace already knows get in. One function for both kinds, so they
 *                    cannot drift.
 *   endOtherSessions after Enforce SSO is turned on, sessions of that domain made any other way end
 * Provisioned people are workspace people (via "idp") on the relay's copy and reach the owner's computer by the pull
 * (src/features/relay/sync.ts), so the computer stays the source of truth.
 */
import type { Provider } from '../share/auth-store.js'
import { listSessions, revokeSessions } from '../share/auth-store.js'
import { logActivity } from '../workspace/activity.js'
import { idFor, readPeople, savePeople, type Person } from '../workspace/people.js'
import { roleFromAttribute, type PersonRole } from '../workspace/roles.js'
import { domainOf, providerIdFor, readSso, writeSso, type DomainEntry, type DomainSaml, type DomainSso } from './model.js'
import { serial } from './lock.js'

/** A verified domain's connection, whichever kind; what both kinds share is `policy`. */
export interface SsoConnection {
  kind: 'oidc' | 'saml'
  /** sso-xxxxxxxx: the id in the sign-in paths and in a session's `provider`. */
  id: string
  name: string
  /** The ID token claim or the SAML attribute that names the role. */
  roleSource: string
  defaultRole: PersonRole
  capture: boolean
  enforce: boolean
  domain: DomainEntry
  /** OpenID Connect: the provider as oidc.ts takes it. */
  provider?: Provider
  /** SAML 2.0: the connection. */
  saml?: DomainSaml
}

function connectionOf(d: DomainEntry): SsoConnection | undefined {
  if (d.status !== 'verified') return undefined
  const id = providerIdFor(d.domain)
  if (d.saml) return { kind: 'saml', id, name: d.saml.name, roleSource: d.saml.roleAttribute, defaultRole: d.saml.defaultRole, capture: d.saml.capture, enforce: d.saml.enforce, domain: d, saml: d.saml }
  const sso = d.sso
  if (!sso) return undefined
  return {
    kind: 'oidc', id, name: sso.name, roleSource: sso.roleClaim, defaultRole: sso.defaultRole, capture: sso.capture, enforce: sso.enforce, domain: d,
    provider: { id, kind: sso.kind, name: sso.name, issuer: sso.issuer, clientId: sso.clientId, clientSecret: sso.clientSecret, scopes: sso.scopes },
  }
}

export async function ssoProviderFor(dataDir: string, id: string): Promise<SsoConnection | undefined> {
  if (!/^sso-[0-9a-f]{8}$/.test(id)) return undefined
  return (await readSso(dataDir)).domains.map(connectionOf).find((c) => c && c.id === id)
}

export async function ssoForEmail(dataDir: string, email: string): Promise<SsoConnection | undefined> {
  const domain = domainOf(email)
  const found = (await readSso(dataDir)).domains.find((d) => d.domain === domain)
  return found ? connectionOf(found) : undefined
}

export async function enforcedFor(dataDir: string, email: string): Promise<SsoConnection | undefined> {
  const c = await ssoForEmail(dataDir, email)
  return c?.enforce ? c : undefined
}

const RANK: Record<PersonRole, number> = { viewer: 0, creator: 1, admin: 2 }

/** The role an ID token's claim names: a string or a list; the highest recognised one. Undefined when none is. */
export function roleFromClaim(claims: Record<string, unknown> | undefined, claim: string): PersonRole | undefined {
  if (!claim || !claims) return undefined
  const raw = claims[claim]
  const values = Array.isArray(raw) ? raw : [raw]
  let best: PersonRole | undefined
  for (const v of values) {
    const role = typeof v === 'string' ? roleFromAttribute(v) : undefined
    if (role && (best === undefined || RANK[role] > RANK[best])) best = role
  }
  return best
}

export type SsoOutcome =
  | { ok: true; person: Person; created: boolean }
  | { ok: false; reason: 'wrong-domain' | 'deactivated' | 'not-member' }

/** The domain with the time of this sign-in on whichever connection it has (Enforce SSO needs one). */
const stamped = (d: DomainEntry, now: Date): DomainEntry => ({
  ...d,
  ...(d.sso ? { sso: { ...d.sso, lastSignInAt: now.toISOString() } } : {}),
  ...(d.saml ? { saml: { ...d.saml, lastSignInAt: now.toISOString() } } : {}),
})

/** The person who came back from the domain's IdP (the ID token is already verified by oidc.ts, the assertion by saml.ts). */
export async function completeSso(dataDir: string, conn: SsoConnection, who: { email: string; name: string; claims?: Record<string, unknown> }, now: Date): Promise<SsoOutcome> {
  const email = who.email.trim().toLowerCase()
  if (domainOf(email) !== conn.domain.domain) return { ok: false, reason: 'wrong-domain' }
  const claimed = roleFromClaim(who.claims, conn.roleSource)
  return serial(dataDir, async (): Promise<SsoOutcome> => {
    const current = await readPeople(dataDir)
    const have = current.people.find((p) => p.email === email)
    let outcome: SsoOutcome
    if (have) {
      if (!have.active) return { ok: false, reason: 'deactivated' }
      // The IdP decides the role of the people it brought in; people the owner added keep the role the owner gave.
      const person: Person = have.via === 'idp' && claimed ? { ...have, role: claimed } : have
      if (person !== have) await savePeople(dataDir, { ...current, people: current.people.map((p) => (p.email === email ? person : p)) })
      outcome = { ok: true, person, created: false }
    } else {
      if (!conn.capture) return { ok: false, reason: 'not-member' }
      const taken = new Set(current.people.map((p) => p.id))
      const role = claimed ?? conn.defaultRole
      const person: Person = { id: idFor(who.name || email.split('@')[0]!, taken), name: (who.name || email.split('@')[0]!).slice(0, 80), email, groups: [], active: true, addedAt: now.toISOString(), role, via: 'idp' }
      await savePeople(dataDir, { ...current, people: [...current.people, person] })
      await logActivity(dataDir, { actor: email, action: 'joined-by-sso', target: email, detail: `${role}, ${conn.domain.domain}` }, now)
      outcome = { ok: true, person, created: true }
    }
    const config = await readSso(dataDir)
    await writeSso(dataDir, { ...config, domains: config.domains.map((d) => (d.domain === conn.domain.domain ? stamped(d, now) : d)) })
    return outcome
  })
}

/** End the sessions of a domain's addresses that were not made by its SSO connection; how many ended. */
export async function endOtherSessions(dataDir: string, domain: string, now: Date): Promise<number> {
  const keep = providerIdFor(domain)
  let n = 0
  for (const s of await listSessions(dataDir, now)) {
    if (domainOf(s.email) === domain && s.provider !== keep) n += await revokeSessions(dataDir, { ref: s.ref })
  }
  return n
}

/**
 * The owner's side of SSO and SCIM on the relay (R4-42, R4-35, R4-24). Every route is signed and owner-only except the
 * link in the domain-verification email:
 *   GET    /relay-api/sso                                   { domains, scim, relay }: the state without secrets, with each pending domain's challenge
 *   POST   /relay-api/sso/domains                           { domain } claim a domain; answers its challenge (a DNS TXT record, or an email)
 *   POST   /relay-api/sso/domains/:domain/verify            { method: "dns" } check the record now; { method: "email", address: "admin" } mail a link
 *   DELETE /relay-api/sso/domains/:domain                   forget the domain and its SSO connection
 *   PUT    /relay-api/sso/domains/:domain/sso               the OpenID Connect connection of a verified domain (an empty clientSecret keeps the stored one)
 *   PUT    /relay-api/sso/domains/:domain/saml              the SAML 2.0 connection instead (a domain has one): the provider by metadataUrl or metadataXml,
 *                                                           or idpEntityId, ssoUrl, sloUrl and certificates; emailAttribute, roleAttribute, defaultRole, capture, enforce,
 *                                                           idpInitiated (sign-in started at the identity provider; off unless true). Saving makes the key pair the
 *                                                           connection signs its logout messages with (kept sealed; its certificate is in the SP metadata)
 *   DELETE /relay-api/sso/domains/:domain/sso (or /saml)    remove the connection, whichever kind
 *   PUT    /relay-api/sso/scim                              { defaultRole, groupRoles } how SCIM-provisioned people get their role
 *   POST   /relay-api/sso/scim/token                        make or rotate the SCIM bearer token; answered once, kept only as a hash
 *   DELETE /relay-api/sso/scim/token                        turn SCIM off
 *   GET    /relay-api/sso/verify-email/:token               (unsigned) the link in the email: verifies the domain, once
 * Enforce SSO can be turned on only after someone has signed in through the connection, so the team cannot be locked out
 * by a wrong client id; turning it on ends the domain's other sessions.
 */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sendJson } from '../server/http.js'
import { discover, OidcError, type Fetch } from '../features/share/oidc.js'
import { logActivity } from '../features/workspace/activity.js'
import { PersonRoleSchema } from '../features/workspace/roles.js'
import { serial } from '../features/sso/lock.js'
import { endOtherSessions } from '../features/sso/login.js'
import { ClaimRole, DomainSamlSchema, DomainSsoSchema, normalizeDomain, providerIdFor, readSso, sha, SsoError, summarize, writeSso, type DomainEntry, type DomainSaml, type SsoConfig } from '../features/sso/model.js'
import { dropSpKey, ensureSpKey } from '../features/sso/saml-keys.js'
import { certificateInfo, fetchIdpMetadata, parseIdpMetadata, SamlError, spUrls, type IdpMetadata } from '../features/sso/saml.js'
import { challengeFor, claimDomain, confirmDomainEmail, sendDomainEmail, verifyByDns, type VerifyDeps } from '../features/sso/verify.js'
import { scimCounts } from './scim/store.js'

export interface SsoApiDeps extends VerifyDeps {
  fetch: Fetch
}

export class SsoApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const ClaimBody = z.object({ domain: z.string().max(253) })
const VerifyBody = z.discriminatedUnion('method', [z.object({ method: z.literal('dns') }), z.object({ method: z.literal('email'), address: z.string().max(40) })])
const ConnectionBody = DomainSsoSchema.omit({ lastSignInAt: true })
/** A SAML connection: the identity provider by its metadata (address or XML) or typed in, and how people are let in. */
const SamlBody = z.object({
  metadataUrl: z.string().url().max(1000).optional(),
  metadataXml: z.string().max(48_000).optional(),
  idpEntityId: z.string().trim().min(1).max(500).optional(),
  ssoUrl: z.string().max(1000).optional(),
  /** The provider's single logout address, when the provider is typed in rather than read from metadata. */
  sloUrl: z.string().max(1000).optional(),
  certificates: z.array(z.string().max(8000)).max(6).optional(),
  name: z.string().trim().min(1).max(60),
  emailAttribute: ClaimRole.default(''),
  roleAttribute: ClaimRole.default(''),
  defaultRole: PersonRoleSchema.default('viewer'),
  capture: z.boolean().default(true),
  enforce: z.boolean().default(false),
  /** Accept sign-in started at the identity provider (an app tile). Off unless the owner turns it on. */
  idpInitiated: z.boolean().default(false),
})
const ScimBody = z.object({ defaultRole: PersonRoleSchema.default('viewer'), groupRoles: z.record(z.string().trim().min(1).max(120), PersonRoleSchema).default({}) })

export type ReadBody = <T>(schema: z.ZodType<T>) => Promise<T>

async function viewOf(deps: SsoApiDeps, config: SsoConfig): Promise<Record<string, unknown>> {
  const summary = summarize(config, await scimCounts(deps.dataDir), deps.now())
  const origin = deps.origin()
  return {
    relay: origin,
    domains: config.domains.map((d, i) => ({
      ...summary.domains[i]!,
      claimedAt: d.claimedAt,
      ...(d.verifiedBy ? { verifiedBy: d.verifiedBy } : {}),
      ...(d.status === 'pending' ? { challenge: challengeFor(d) } : {}),
      ...(d.sso ? { redirectUri: `${origin}/s-api/auth/oidc/${providerIdFor(d.domain)}/callback`, scopes: d.sso.scopes } : {}),
      // What the identity provider is given to set a SAML connection up; known before the connection is saved.
      ...(d.status === 'verified' ? { saml: { ...spUrls(origin, d.domain), ...(d.saml ? { certificates: d.saml.certificates.map(certificateInfo), emailAttribute: d.saml.emailAttribute } : {}) } } : {}),
    })),
    scim: { ...summary.scim, baseUrl: `${origin}/scim/v2` },
  }
}

function domainFrom(parts: string[]): string {
  try {
    return normalizeDomain(decodeURIComponent(parts[3] ?? ''))
  } catch (error) {
    throw error instanceof SsoError ? error : new SsoError(400, 'that is not a domain name')
  }
}

function entryOf(config: SsoConfig, domain: string): DomainEntry {
  const entry = config.domains.find((d) => d.domain === domain)
  if (!entry) throw new SsoError(404, 'that domain is not claimed')
  return entry
}

/** The signed, owner-only routes; false for a path that is not /relay-api/sso. */
export async function handleSso(deps: SsoApiDeps, read: ReadBody, req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
  if (parts[1] !== 'sso') return false
  const method = req.method ?? 'GET'
  const [, , kind, , sub] = parts
  if (!kind && method === 'GET') return sendJson(res, 200, await viewOf(deps, await readSso(deps.dataDir))), true
  if (kind === 'domains') {
    if (parts.length === 3 && method === 'POST') {
      const entry = await claimDomain(deps, (await read(ClaimBody)).domain)
      return sendJson(res, 200, { domain: entry.domain, status: entry.status, challenge: challengeFor(entry) }), true
    }
    const domain = domainFrom(parts)
    if (parts.length === 5 && sub === 'verify' && method === 'POST') {
      const body = await read(VerifyBody)
      if (body.method === 'dns') {
        const out = await verifyByDns(deps, domain)
        return sendJson(res, 200, { verified: out.verified, method: 'dns', ...(out.verified ? { verifiedAt: out.domain.verifiedAt } : { challenge: challengeFor(out.domain), note: 'The TXT record was not found yet. DNS can take a while to spread; try again in a few minutes.' }) }), true
      }
      const sent = await sendDomainEmail(deps, domain, body.address.trim().toLowerCase().replace(/@.*$/, ''))
      return sendJson(res, 200, { verified: false, method: 'email', sentTo: sent.sentTo }), true
    }
    if (parts.length === 4 && method === 'DELETE') {
      await serial(deps.dataDir, async () => {
        const config = await readSso(deps.dataDir)
        entryOf(config, domain)
        await writeSso(deps.dataDir, { ...config, domains: config.domains.filter((d) => d.domain !== domain), challenges: config.challenges.filter((c) => c.domain !== domain) })
      })
      await dropSpKey(deps.dataDir, domain)
      await logActivity(deps.dataDir, { actor: 'owner', action: 'domain-removed', target: domain }, deps.now())
      return sendJson(res, 200, { removed: domain }), true
    }
    if (parts.length === 5 && sub === 'sso' && method === 'PUT') {
      const body = await read(ConnectionBody)
      await saveConnection(deps, domain, body)
      return sendJson(res, 200, await viewOf(deps, await readSso(deps.dataDir))), true
    }
    if (parts.length === 5 && sub === 'saml' && method === 'PUT') {
      await saveSaml(deps, domain, await read(SamlBody))
      return sendJson(res, 200, await viewOf(deps, await readSso(deps.dataDir))), true
    }
    if (parts.length === 5 && (sub === 'sso' || sub === 'saml') && method === 'DELETE') {
      await serial(deps.dataDir, async () => {
        const config = await readSso(deps.dataDir)
        entryOf(config, domain)
        await writeSso(deps.dataDir, { ...config, domains: config.domains.map((d) => (d.domain === domain ? { ...d, sso: undefined, saml: undefined } : d)) })
      })
      await dropSpKey(deps.dataDir, domain)
      return sendJson(res, 200, await viewOf(deps, await readSso(deps.dataDir))), true
    }
  }
  if (kind === 'scim') {
    if (parts.length === 3 && method === 'PUT') {
      const body = await read(ScimBody)
      await serial(deps.dataDir, async () => {
        const config = await readSso(deps.dataDir)
        await writeSso(deps.dataDir, { ...config, scim: { ...config.scim, defaultRole: body.defaultRole, groupRoles: Object.fromEntries(Object.entries(body.groupRoles).map(([k, v]) => [k.toLowerCase(), v])) } })
      })
      await logActivity(deps.dataDir, { actor: 'owner', action: 'scim-settings-changed' }, deps.now())
      return sendJson(res, 200, await viewOf(deps, await readSso(deps.dataDir))), true
    }
    if (parts.length === 4 && parts[3] === 'token' && method === 'POST') {
      const token = `frscim_${randomBytes(32).toString('base64url')}`
      const at = deps.now().toISOString()
      let rotated = false
      await serial(deps.dataDir, async () => {
        const config = await readSso(deps.dataDir)
        rotated = Boolean(config.scim.tokenHash)
        await writeSso(deps.dataDir, { ...config, scim: { ...config.scim, tokenHash: sha(token), createdAt: config.scim.createdAt ?? at, rotatedAt: rotated ? at : undefined, lastUsedAt: undefined } })
      })
      await logActivity(deps.dataDir, { actor: 'owner', action: rotated ? 'scim-token-rotated' : 'scim-token-created' }, deps.now())
      return sendJson(res, 200, { token, createdAt: at, note: 'This is the only time the token is shown. The relay keeps only a hash.' }), true
    }
    if (parts.length === 4 && parts[3] === 'token' && method === 'DELETE') {
      await serial(deps.dataDir, async () => {
        const config = await readSso(deps.dataDir)
        await writeSso(deps.dataDir, { ...config, scim: { ...config.scim, tokenHash: undefined, createdAt: undefined, rotatedAt: undefined, lastUsedAt: undefined } })
      })
      await logActivity(deps.dataDir, { actor: 'owner', action: 'scim-token-removed' }, deps.now())
      return sendJson(res, 200, await viewOf(deps, await readSso(deps.dataDir))), true
    }
  }
  return false
}

async function saveConnection(deps: SsoApiDeps, domain: string, body: z.infer<typeof ConnectionBody>): Promise<void> {
  try {
    await discover(deps.fetch, body.issuer)
  } catch (error) {
    throw new SsoApiError(400, `the relay could not read the provider's settings at ${body.issuer}: ${error instanceof OidcError ? error.message : 'it did not answer'}`)
  }
  let turnedOn = false
  await serial(deps.dataDir, async () => {
    const config = await readSso(deps.dataDir)
    const entry = entryOf(config, domain)
    if (entry.status !== 'verified') throw new SsoApiError(409, 'verify the domain before setting up single sign-on for it')
    const old = entry.sso
    const sameApp = old !== undefined && old.issuer === body.issuer && old.clientId === body.clientId
    const sso = { ...body, clientSecret: body.clientSecret || (sameApp || old?.issuer === body.issuer ? old?.clientSecret : undefined) || '', ...(sameApp && old.lastSignInAt ? { lastSignInAt: old.lastSignInAt } : {}) }
    if (body.enforce && !sso.lastSignInAt) throw new SsoApiError(409, 'Enforce SSO needs one successful sign-in through this connection first. Turn it off, sign in with SSO from a share page, then turn it on.')
    turnedOn = body.enforce && !old?.enforce
    await writeSso(deps.dataDir, { ...config, domains: config.domains.map((d) => (d.domain === domain ? { ...d, sso, saml: undefined } : d)) })
  })
  await dropSpKey(deps.dataDir, domain)
  await logActivity(deps.dataDir, { actor: 'owner', action: 'sso-configured', target: domain, detail: `${body.kind}, ${body.issuer}${body.enforce ? ', enforced' : ''}` }, deps.now())
  if (turnedOn) await endOtherSessions(deps.dataDir, domain, deps.now())
}

/** The identity provider's side of a SAML connection: from its metadata (an https address or pasted XML), else as typed, else as saved. */
async function idpOf(deps: SsoApiDeps, body: z.infer<typeof SamlBody>, old: DomainSaml | undefined): Promise<IdpMetadata> {
  try {
    if (body.metadataUrl) return await fetchIdpMetadata(deps.fetch, body.metadataUrl)
    if (body.metadataXml) return await parseIdpMetadata(body.metadataXml)
  } catch (error) {
    if (error instanceof SamlError) throw new SsoApiError(400, `the identity provider's metadata was not accepted: ${error.message}`)
    throw error
  }
  if (body.idpEntityId && body.ssoUrl && body.certificates?.length) return { entityId: body.idpEntityId, ssoUrl: body.ssoUrl, ...(body.sloUrl ? { sloUrl: body.sloUrl } : {}), certificates: body.certificates }
  if (old) return { entityId: old.idpEntityId, ssoUrl: old.ssoUrl, ...(old.sloUrl ? { sloUrl: old.sloUrl } : {}), certificates: old.certificates }
  throw new SsoApiError(400, 'give the identity provider\'s metadata (an https address or the XML), or its entity id, sign-in address and signing certificate')
}

async function saveSaml(deps: SsoApiDeps, domain: string, body: z.infer<typeof SamlBody>): Promise<void> {
  let turnedOn = false
  let detail = ''
  // The metadata is fetched before the lock is taken: a slow provider must not hold up people signing in.
  const idp = await idpOf(deps, body, entryOf(await readSso(deps.dataDir), domain).saml)
  await serial(deps.dataDir, async () => {
    const config = await readSso(deps.dataDir)
    const entry = entryOf(config, domain)
    if (entry.status !== 'verified') throw new SsoApiError(409, 'verify the domain before setting up single sign-on for it')
    const old = entry.saml
    const parsed = DomainSamlSchema.omit({ lastSignInAt: true }).safeParse({ ...body, idpEntityId: idp.entityId, ssoUrl: idp.ssoUrl, sloUrl: idp.sloUrl, certificates: idp.certificates })
    if (!parsed.success) throw new SsoApiError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
    const sameIdp = old !== undefined && old.idpEntityId === parsed.data.idpEntityId
    const saml: DomainSaml = { ...parsed.data, ...(sameIdp && old.lastSignInAt ? { lastSignInAt: old.lastSignInAt } : {}) }
    if (saml.enforce && !saml.lastSignInAt) throw new SsoApiError(409, 'Enforce SSO needs one successful sign-in through this connection first. Turn it off, sign in with SSO from a share page, then turn it on.')
    turnedOn = saml.enforce && !old?.enforce
    detail = `saml, ${saml.idpEntityId}${saml.enforce ? ', enforced' : ''}${saml.idpInitiated ? ', idp-initiated' : ''}`
    await writeSso(deps.dataDir, { ...config, domains: config.domains.map((d) => (d.domain === domain ? { ...d, saml, sso: undefined } : d)) })
  })
  // The key the connection signs its logout messages with is made now, so the metadata the provider reads has its certificate.
  await ensureSpKey(deps.dataDir, domain, deps.now())
  await logActivity(deps.dataDir, { actor: 'owner', action: 'sso-configured', target: domain, detail }, deps.now())
  if (turnedOn) await endOtherSessions(deps.dataDir, domain, deps.now())
}

/** The link in the verification email. Unsigned: whoever holds the mailbox opens it. */
export async function confirmEmailLink(deps: SsoApiDeps, res: ServerResponse, token: string): Promise<void> {
  const done = await confirmDomainEmail(deps, token)
  const text = done ? `${done.domain} is verified for single sign-on on this FormRec relay. You can close this page.` : 'This link has been used or has expired. Ask the workspace owner to send a new one.'
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>FormRec domain verification</title></head><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.25rem">${done ? 'Domain verified' : 'Link not valid'}</h1><p>${text.replace(/[&<>]/g, '')}</p></body></html>`
  res.writeHead(done ? 200 : 410, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer' })
  res.end(html)
}

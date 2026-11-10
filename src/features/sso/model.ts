/**
 * SSO and provisioning for teams (R4-42, R4-35, R4-24 Domain Capture): what a relay keeps in <data>/sso/config.json
 * (0600, in a 0700 folder). Domains the owner claimed and proved (DNS TXT or an email to an address at the domain),
 * per verified domain one OpenID Connect connection (oidc.ts: Okta, Microsoft Entra, Google Workspace or any issuer
 * with discovery) with its role claim, default role, Domain Capture and Enforce SSO, and the SCIM settings (the bearer
 * token only as a SHA-256 hash). The SCIM users and groups are in scim.json (src/relay/scim). SAML is not implemented:
 * FormRec's SSO is OpenID Connect (docs/relay.md says so).
 * `publicState` is what the owner's screens and the MCP tools may see: never a client secret, never the token.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { PersonRoleSchema } from '../workspace/roles.js'
import { allowedUrl } from '../share/oidc.js'

export const SSO_FEATURE = 'sso'
/** The DNS record to publish: a TXT at _formrec-challenge.<domain> holding formrec-domain-verification=<token>. */
export const DNS_LABEL = '_formrec-challenge'
export const DNS_PREFIX = 'formrec-domain-verification='
/** Role mailboxes that may prove a domain by email (RFC 2142 names and the usual administrator ones). */
export const EMAIL_LOCALS = ['admin', 'administrator', 'hostmaster', 'postmaster', 'webmaster'] as const
export const EMAIL_CHALLENGE_MINUTES = 60 * 24

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
/** Domains of mail providers anyone can register on: no one can own them, so no one may claim them. */
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
  'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net', 'zoho.com', 'yandex.com', 'mail.com', 'fastmail.com', 'hey.com', 'qq.com', '163.com',
])

export function normalizeDomain(input: string): string {
  const d = input.trim().toLowerCase().replace(/\.$/, '')
  if (!DOMAIN.test(d)) throw new SsoError(400, 'that is not a domain name (for example acme.com)')
  if (PUBLIC_MAIL.has(d)) throw new SsoError(400, `${d} is a public mail provider; no one can own it`)
  return d
}

export class SsoError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export const ClaimRole = z.string().max(80).regex(/^[A-Za-z0-9_.:/-]*$/, 'letters, digits and _ . : / - only')

export const DomainSsoSchema = z.object({
  kind: z.enum(['google', 'microsoft', 'okta', 'oidc']).default('oidc'),
  name: z.string().trim().min(1).max(60),
  issuer: z.string().url().max(300).refine(allowedUrl, 'the issuer must be an https address'),
  clientId: z.string().min(1).max(300),
  /** Empty in a change keeps the stored secret (write-only, like the viewer sign-in providers). */
  clientSecret: z.string().max(500).default(''),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/).max(100)).max(10).default(['openid', 'email', 'profile']),
  /** The ID token claim that carries the role: default, creator, viewer or admin (Loom's loomMemberRole). Empty: none. */
  roleClaim: ClaimRole.default(''),
  defaultRole: PersonRoleSchema.default('viewer'),
  /** Domain Capture: a person who signs in through this domain's SSO joins the workspace on the spot. */
  capture: z.boolean().default(true),
  /** Enforce SSO: the relay refuses email-link and other sign-in for addresses at this domain. */
  enforce: z.boolean().default(false),
  /** The last time someone signed in through this connection (Enforce SSO needs one, so the owner cannot lock the team out). */
  lastSignInAt: z.string().optional(),
})
export type DomainSso = z.infer<typeof DomainSsoSchema>

export const DomainSchema = z.object({
  domain: z.string().max(253),
  /** The challenge token: public by design (it sits in a DNS record). */
  token: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
  claimedAt: z.string(),
  status: z.enum(['pending', 'verified']).default('pending'),
  method: z.enum(['dns', 'email']).optional(),
  verifiedAt: z.string().optional(),
  /** For an email proof: the address that confirmed. */
  verifiedBy: z.string().max(254).optional(),
  sso: DomainSsoSchema.optional(),
})
export type DomainEntry = z.infer<typeof DomainSchema>

export const ScimSettingsSchema = z.object({
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  createdAt: z.string().optional(),
  rotatedAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
  /** The role a provisioned person gets when neither the extension attribute nor a mapped group names one. */
  defaultRole: PersonRoleSchema.default('viewer'),
  /** Group display name (lower case) to role. */
  groupRoles: z.record(z.string().max(120), PersonRoleSchema).default({}),
})
export type ScimSettings = z.infer<typeof ScimSettingsSchema>

export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  domains: z.array(DomainSchema).max(50).default([]),
  challenges: z.array(z.object({ domain: z.string(), address: z.string().max(254), tokenHash: z.string().regex(/^[0-9a-f]{64}$/), expiresAt: z.string() })).max(200).default([]),
  scim: ScimSettingsSchema.default({ defaultRole: 'viewer', groupRoles: {} }),
})
export type SsoConfig = z.infer<typeof ConfigSchema>

export const sha = (value: string): string => createHash('sha256').update(value).digest('hex')

export async function readSso(dataDir: string): Promise<SsoConfig> {
  try {
    return (await readFeatureJson(dataDir, SSO_FEATURE, 'config', ConfigSchema)) ?? ConfigSchema.parse({})
  } catch {
    return ConfigSchema.parse({})
  }
}

export async function writeSso(dataDir: string, value: SsoConfig): Promise<SsoConfig> {
  return writeFeatureJson(dataDir, SSO_FEATURE, 'config', ConfigSchema, ConfigSchema.parse(value))
}

/** The id of a domain's sign-in connection in /s-api/auth/oidc/<id>/...: stable, short, never a user-chosen string. */
export const providerIdFor = (domain: string): string => `sso-${sha(domain).slice(0, 8)}`

export const domainOf = (email: string): string => (email.split('@')[1] ?? '').trim().toLowerCase()

export const DomainSsoSummary = z.object({
  configured: z.boolean(),
  name: z.string().optional(),
  kind: z.string().optional(),
  issuer: z.string().optional(),
  clientId: z.string().optional(),
  hasSecret: z.boolean(),
  roleClaim: z.string(),
  defaultRole: z.string(),
  capture: z.boolean(),
  enforce: z.boolean(),
  lastSignInAt: z.string().optional(),
  providerId: z.string().optional(),
})

export const SsoSummarySchema = z.object({
  asOf: z.string(),
  domains: z.array(z.object({
    domain: z.string(),
    status: z.enum(['pending', 'verified']),
    method: z.string().optional(),
    verifiedAt: z.string().optional(),
    sso: DomainSsoSummary,
  })),
  scim: z.object({
    enabled: z.boolean(),
    createdAt: z.string().optional(),
    rotatedAt: z.string().optional(),
    lastUsedAt: z.string().optional(),
    defaultRole: z.string(),
    groupRoles: z.record(z.string(), z.string()),
    users: z.number(),
    groups: z.number(),
  }),
})
export type SsoSummary = z.infer<typeof SsoSummarySchema>

/** What may be shown: no client secret, no token (not even its hash), no challenge. */
export function summarize(config: SsoConfig, counts: { users: number; groups: number }, now: Date): SsoSummary {
  return {
    asOf: now.toISOString(),
    domains: config.domains.map((d) => ({
      domain: d.domain,
      status: d.status,
      ...(d.method ? { method: d.method } : {}),
      ...(d.verifiedAt ? { verifiedAt: d.verifiedAt } : {}),
      sso: d.sso
        ? { configured: true, name: d.sso.name, kind: d.sso.kind, issuer: d.sso.issuer, clientId: d.sso.clientId, hasSecret: d.sso.clientSecret.length > 0, roleClaim: d.sso.roleClaim, defaultRole: d.sso.defaultRole, capture: d.sso.capture, enforce: d.sso.enforce, ...(d.sso.lastSignInAt ? { lastSignInAt: d.sso.lastSignInAt } : {}), providerId: providerIdFor(d.domain) }
        : { configured: false, hasSecret: false, roleClaim: '', defaultRole: 'viewer', capture: false, enforce: false },
    })),
    scim: {
      enabled: Boolean(config.scim.tokenHash),
      ...(config.scim.createdAt ? { createdAt: config.scim.createdAt } : {}),
      ...(config.scim.rotatedAt ? { rotatedAt: config.scim.rotatedAt } : {}),
      ...(config.scim.lastUsedAt ? { lastUsedAt: config.scim.lastUsedAt } : {}),
      defaultRole: config.scim.defaultRole,
      groupRoles: config.scim.groupRoles,
      users: counts.users,
      groups: counts.groups,
    },
  }
}

/** The summary the owner's computer cached at its last sync (<data>/relay/sso-state.json), for MCP tools to read offline. */
export async function readSsoSummary(dataDir: string): Promise<SsoSummary | undefined> {
  try {
    return await readFeatureJson(dataDir, 'relay', 'sso-state', SsoSummarySchema)
  } catch {
    return undefined
  }
}

export async function writeSsoSummary(dataDir: string, value: SsoSummary): Promise<void> {
  await writeFeatureJson(dataDir, 'relay', 'sso-state', SsoSummarySchema, value)
}

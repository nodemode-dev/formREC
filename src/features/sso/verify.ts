/**
 * Proving a domain belongs to the owner (R4-42: "verify domains, email or DNS TXT"), on the relay.
 *  claim   the owner names a domain; the relay issues a random token and keeps it with the claim
 *  DNS     a TXT record at _formrec-challenge.<domain> equal to formrec-domain-verification=<token>, read with
 *          node:dns/promises resolveTxt (injected, so tests need no network); a TXT record's strings are joined
 *  email   a link mailed to admin@, administrator@, hostmaster@, postmaster@ or webmaster@ the domain (the mailboxes
 *          only the domain's operators hold); opening it, once, within 24 hours, verifies the domain
 * A verified domain lists its method and date. Public mail providers cannot be claimed (model.ts).
 */
import { randomBytes } from 'node:crypto'
import { resolveTxt as nodeResolveTxt } from 'node:dns/promises'
import { logActivity } from '../workspace/activity.js'
import type { Mailer } from '../share/viewer-auth.js'
import { DNS_LABEL, DNS_PREFIX, EMAIL_CHALLENGE_MINUTES, EMAIL_LOCALS, normalizeDomain, readSso, sha, SsoError, writeSso, type DomainEntry } from './model.js'
import { serial } from './lock.js'

export type ResolveTxt = (name: string) => Promise<string[][]>

export const systemResolver: ResolveTxt = (name) => nodeResolveTxt(name)

export interface VerifyDeps {
  dataDir: string
  now: () => Date
  resolveTxt: ResolveTxt
  mail?: Mailer
  /** The relay's public origin, for the link in the email. */
  origin: () => string
}

export interface Challenge {
  domain: string
  /** DNS: publish a TXT record with this name and value. */
  dnsName: string
  dnsValue: string
  /** Email: the addresses a verification link can be sent to. */
  emailAddresses: string[]
}

export const challengeFor = (entry: Pick<DomainEntry, 'domain' | 'token'>): Challenge => ({
  domain: entry.domain,
  dnsName: `${DNS_LABEL}.${entry.domain}`,
  dnsValue: `${DNS_PREFIX}${entry.token}`,
  emailAddresses: EMAIL_LOCALS.map((l) => `${l}@${entry.domain}`),
})

/** Claim a domain (or read the claim again): a new token for a new domain, the same one for a repeat. */
export async function claimDomain(deps: VerifyDeps, input: string): Promise<DomainEntry> {
  const domain = normalizeDomain(input)
  return serial(deps.dataDir, async () => {
    const config = await readSso(deps.dataDir)
    const found = config.domains.find((d) => d.domain === domain)
    if (found) return found
    const entry: DomainEntry = { domain, token: randomBytes(24).toString('base64url'), claimedAt: deps.now().toISOString(), status: 'pending' }
    await writeSso(deps.dataDir, { ...config, domains: [...config.domains, entry] })
    await logActivity(deps.dataDir, { actor: 'owner', action: 'domain-claimed', target: domain }, deps.now())
    return entry
  })
}

/** Whether the domain's TXT records hold this token. A missing name or no records is "not yet", not an error. */
export async function dnsHolds(resolve: ResolveTxt, domain: string, token: string): Promise<boolean> {
  let records: string[][]
  try {
    records = await resolve(`${DNS_LABEL}.${domain}`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN' || code === 'ESERVFAIL' || code === 'ETIMEOUT') return false
    throw new SsoError(502, `the DNS lookup failed (${code ?? 'unknown'})`)
  }
  const want = `${DNS_PREFIX}${token}`
  return records.some((chunks) => chunks.join('').trim() === want)
}

async function markVerified(deps: VerifyDeps, domain: string, method: 'dns' | 'email', by?: string): Promise<DomainEntry> {
  return serial(deps.dataDir, async () => {
    const config = await readSso(deps.dataDir)
    const entry = config.domains.find((d) => d.domain === domain)
    if (!entry) throw new SsoError(404, 'that domain is not claimed')
    const next: DomainEntry = { ...entry, status: 'verified', method, verifiedAt: deps.now().toISOString(), ...(by ? { verifiedBy: by } : {}) }
    await writeSso(deps.dataDir, { ...config, domains: config.domains.map((d) => (d.domain === domain ? next : d)), challenges: config.challenges.filter((c) => c.domain !== domain) })
    await logActivity(deps.dataDir, { actor: 'owner', action: 'domain-verified', target: domain, detail: method }, deps.now())
    return next
  })
}

/** Check the DNS record now; verifies the domain when it is there. */
export async function verifyByDns(deps: VerifyDeps, domain: string): Promise<{ verified: boolean; domain: DomainEntry }> {
  const entry = (await readSso(deps.dataDir)).domains.find((d) => d.domain === domain)
  if (!entry) throw new SsoError(404, 'that domain is not claimed')
  if (entry.status === 'verified') return { verified: true, domain: entry }
  if (!(await dnsHolds(deps.resolveTxt, domain, entry.token))) return { verified: false, domain: entry }
  return { verified: true, domain: await markVerified(deps, domain, 'dns') }
}

/** Mail a verification link to one of the domain's role addresses. */
export async function sendDomainEmail(deps: VerifyDeps, domain: string, local: string): Promise<{ sentTo: string }> {
  if (!(EMAIL_LOCALS as readonly string[]).includes(local)) throw new SsoError(400, `the address must be one of ${EMAIL_LOCALS.join(', ')} at the domain`)
  const mail = deps.mail
  if (!mail || !(await mail.ready(deps.dataDir).catch(() => false))) throw new SsoError(503, 'the relay has no mail set up, so it cannot send the email; use the DNS record')
  const token = randomBytes(24).toString('base64url')
  const address = `${local}@${domain}`
  const expiresAt = new Date(deps.now().getTime() + EMAIL_CHALLENGE_MINUTES * 60_000).toISOString()
  await serial(deps.dataDir, async () => {
    const config = await readSso(deps.dataDir)
    const entry = config.domains.find((d) => d.domain === domain)
    if (!entry) throw new SsoError(404, 'that domain is not claimed')
    if (entry.status === 'verified') throw new SsoError(409, 'that domain is already verified')
    const live = config.challenges.filter((c) => Date.parse(c.expiresAt) > deps.now().getTime() && c.domain !== domain)
    await writeSso(deps.dataDir, { ...config, challenges: [...live, { domain, address, tokenHash: sha(token), expiresAt }] })
  })
  const link = `${deps.origin()}/relay-api/sso/verify-email/${token}`
  await mail.send(deps.dataDir, {
    to: [address],
    subject: `Confirm ${domain} for FormREC single sign-on`,
    text: `Someone asked to use ${domain} for single sign-on on a FormREC relay.\n\nIf that was you or your team, open this link to confirm you control the domain:\n\n${link}\n\nIt works once and expires in 24 hours. If you did not expect this, ignore it.\n`,
    html: `<p>Someone asked to use ${domain} for single sign-on on a FormREC relay.</p><p>If that was you or your team, <a href="${link}">confirm you control the domain</a>. The link works once and expires in 24 hours.</p><p>If you did not expect this, ignore it.</p>`,
  })
  return { sentTo: address }
}

/** The link in the email was opened: verifies the domain it was made for; undefined for an unknown, used or expired one. */
export async function confirmDomainEmail(deps: VerifyDeps, token: string): Promise<DomainEntry | undefined> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return undefined
  const hash = sha(token)
  const claim = await serial(deps.dataDir, async () => {
    const config = await readSso(deps.dataDir)
    const c = config.challenges.find((x) => x.tokenHash === hash)
    if (!c) return undefined
    await writeSso(deps.dataDir, { ...config, challenges: config.challenges.filter((x) => x.tokenHash !== hash) })
    return Date.parse(c.expiresAt) > deps.now().getTime() ? c : undefined
  })
  return claim ? markVerified(deps, claim.domain, 'email', claim.address) : undefined
}

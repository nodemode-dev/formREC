/**
 * SAML 2.0 single sign-on for a verified domain (R4-42), on top of @node-saml/node-saml. FormRec is the service
 * provider (SP); the identity provider (IdP) is the domain's Okta, Microsoft Entra, Google Workspace, ADFS and the like.
 *   SP metadata       spMetadata: the entity id, the Assertion Consumer Service and WantAssertionsSigned, for the IdP's setup
 *   IdP metadata      parseIdpMetadata / fetchIdpMetadata: entity id, HTTP-Redirect sign-in address and signing certificates
 *   login             beginLogin: an AuthnRequest over the HTTP-Redirect binding (SAML bindings 3.4), single use, 5 minutes
 *   Assertion Consumer Service   readResponse: a response over the HTTP-POST binding (SAML bindings 3.5), checked below
 * node-saml is configured strictly: the assertion must be signed with one of the connection's certificates, the audience is
 * the SP entity id, InResponseTo must name a request this relay made and is used once (the cache is saml-state.ts, over
 * the sso store), an assertion id is accepted once, 60 seconds of clock skew, SHA-256, the IdP's Issuer is pinned.
 * What node-saml 5.2.0 only warns about (Destination, Recipient) and what it leaves to the application (a comment inside
 * the NameID, an email at another domain) is checked here, on the signed assertion's own bytes, and refused with a clear
 * error (SamlError). The identity that comes out then goes through the same login.ts as an OpenID Connect sign-in.
 * Sign-in started at the identity provider (an app tile) is the same checks on a response that answers no request:
 * `isUnsolicited` tells the two apart, `readUnsolicited` is `readResponse` for the second (node-saml in ifPresent mode,
 * and the signed assertion must carry no InResponseTo either, so a captured answer to a request cannot be passed off as
 * unsolicited). Single logout is in saml-logout.ts, which builds its node-saml engine with `samlEngine`.
 */
import { randomBytes, X509Certificate } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { generateServiceProviderMetadata, SAML, ValidateInResponseTo, type Profile, type SamlConfig } from '@node-saml/node-saml'
import { parseDomFromString, xpath } from '@node-saml/node-saml/lib/xml.js'
import { allowedUrl, type Fetch } from '../share/oidc.js'
import { providerIdFor, type DomainSaml } from './model.js'
import { ensureSpKey } from './saml-keys.js'
import { rememberLogin, REQUEST_MS, SamlCache, SamlStateError } from './saml-state.js'

export class SamlError extends Error {}

export const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer'
const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect'
export const CLOCK_SKEW_MS = 60_000
/**
 * The oldest a sign-in the identity provider started may be (its IssueInstant), whatever NotOnOrAfter the provider gave:
 * a tile sign-in answers no request of ours, so nothing else bounds how long a captured one could be posted. The same
 * five minutes a request of ours lives.
 */
export const UNSOLICITED_MAX_AGE_MS = REQUEST_MS
const MAX_RESPONSE = 512 * 1024
const MAX_METADATA = 512 * 1024

/** The addresses the identity provider is told: all under the relay's /s-api/auth/saml/<connection id>/. */
export function spUrls(origin: string, domain: string): { entityId: string; acsUrl: string; metadataUrl: string; loginUrl: string; logoutUrl: string } {
  const base = `${origin.replace(/\/+$/, '')}/s-api/auth/saml/${providerIdFor(domain)}`
  return { entityId: `${base}/metadata`, acsUrl: `${base}/acs`, metadataUrl: `${base}/metadata`, loginUrl: `${base}/login`, logoutUrl: `${base}/slo` }
}

export interface SamlContext {
  dataDir: string
  domain: string
  saml: DomainSaml
  /** This relay's side: the entity id (the audience), the Assertion Consumer Service and the single logout address. */
  sp: { entityId: string; acsUrl: string; logoutUrl: string }
}

/** The context of a connection on the relay people reach at `origin`. */
export function contextFor(dataDir: string, domain: string, saml: DomainSaml, origin: string): SamlContext {
  const { entityId, acsUrl, logoutUrl } = spUrls(origin, domain)
  return { dataDir, domain, saml, sp: { entityId, acsUrl, logoutUrl } }
}

/**
 * node-saml, configured strictly for one connection. `unsolicited` lets a response without InResponseTo through node-saml
 * (one with it is still checked against the requests this relay made); `extra` is for the logout engine (a signing key).
 */
export function samlEngine(ctx: SamlContext, unsolicited = false, extra: Partial<SamlConfig> = {}): SAML {
  const sp = ctx.sp
  return new SAML({
    callbackUrl: sp.acsUrl,
    issuer: sp.entityId,
    audience: sp.entityId,
    entryPoint: ctx.saml.ssoUrl,
    idpCert: ctx.saml.certificates,
    idpIssuer: ctx.saml.idpEntityId,
    identifierFormat: EMAIL_FORMAT,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: unsolicited ? ValidateInResponseTo.ifPresent : ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_MS,
    cacheProvider: new SamlCache(ctx.dataDir, ctx.domain),
    rejectReplayedAssertions: true,
    acceptedClockSkewMs: CLOCK_SKEW_MS,
    ...(unsolicited ? { maxAssertionAgeMs: UNSOLICITED_MAX_AGE_MS } : {}),
    signatureAlgorithm: 'sha256',
    digestAlgorithm: 'sha256',
    disableRequestedAuthnContext: true,
    authnRequestBinding: REDIRECT,
    ...extra,
  })
}

/**
 * The SP metadata document the owner gives the identity provider (or the provider reads from the metadata address): the
 * entity id, the Assertion Consumer Service, the single logout address over both bindings and the certificate that
 * signs this relay's logout messages. node-saml writes the document; the signing KeyDescriptor and the HTTP-Redirect
 * logout endpoint are added at their places in the SPSSODescriptor (SAML metadata 2.0, 2.4.4: KeyDescriptor, then
 * SingleLogoutService, then NameIDFormat, then AssertionConsumerService). AuthnRequestsSigned stays false: sign-in
 * requests are not signed.
 */
export async function spMetadata(dataDir: string, origin: string, domain: string): Promise<string> {
  const sp = spUrls(origin, domain)
  const key = await ensureSpKey(dataDir, domain)
  const xml = generateServiceProviderMetadata({ issuer: sp.entityId, callbackUrl: sp.acsUrl, logoutCallbackUrl: sp.logoutUrl, identifierFormat: EMAIL_FORMAT, wantAssertionsSigned: true })
  const withKey = xml.replace(/(<(?:\w+:)?SPSSODescriptor\b[^>]*>)/, `$1<KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.cert}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor>`)
  const withRedirect = withKey.replace(/(<(?:\w+:)?SingleLogoutService\b[^>]*\/>)/, `<SingleLogoutService Binding="${REDIRECT}" Location="${sp.logoutUrl}"/>$1`)
  if (withRedirect === xml || !withRedirect.includes(REDIRECT)) throw new SamlError('the service provider metadata could not be made')
  return withRedirect
}

/** The request id inside the redirect URL's deflated AuthnRequest. */
function requestIdOf(url: string): string {
  const raw = new URL(url).searchParams.get('SAMLRequest')
  const xml = raw ? inflateRawSync(Buffer.from(raw, 'base64')).toString('utf8') : ''
  const id = /<(?:\w+:)?AuthnRequest\b[^>]*\sID="([^"]{8,200})"/.exec(xml)?.[1]
  if (!id) throw new SamlError('the sign-in request could not be made')
  return id
}

/** Start a sign-in: the identity provider's address with the AuthnRequest and a RelayState that brings the browser back. */
export async function beginLogin(ctx: SamlContext, ret: string, now: () => number): Promise<{ url: string; relayState: string }> {
  const relayState = randomBytes(24).toString('base64url')
  const url = await samlEngine(ctx).getAuthorizeUrlAsync(relayState, {})
  await rememberLogin(ctx.dataDir, now, { relayState, domain: ctx.domain, requestId: requestIdOf(url), ret })
  return { url, relayState }
}

export interface SamlIdentity {
  email: string
  name: string
  /** The attributes of the signed assertion (name to value or list of values). */
  attributes: Record<string, unknown>
  /** The AuthnRequest this answers; empty for a sign-in started at the identity provider. */
  requestId: string
  /** What single logout needs of the sign-in: the NameID as sent, its format, the provider's session. */
  session: SamlSessionInfo
}

/** The identity provider's names for a sign-in, kept with the session so a logout message can find it again. */
export interface SamlSessionInfo {
  nameId: string
  nameIdFormat: string
  sessionIndex?: string
  nameQualifier?: string
  spNameQualifier?: string
}

const REASONS: [RegExp, string][] = [
  [/already been received/i, 'this assertion was already used; a response works once'],
  [/InResponseTo/i, 'the response does not answer a sign-in this relay started, or it was already used or took more than 5 minutes'],
  [/audience/i, 'the assertion is for another service (the audience is not this relay\'s entity id)'],
  [/not yet valid|expired|too old|no valid subject confirmation/i, 'the assertion has expired or is not valid yet (check the clocks of the provider and the relay)'],
  [/Unknown SAML issuer|Missing SAML issuer|one SAML issuer/i, 'the response comes from another identity provider than the one configured'],
  [/signature/i,'the assertion is not signed by one of the certificates of this connection'],
  [/Missing SAML assertion|status|SamlStatus|provider returned/i, 'the identity provider did not sign you in'],
]

/** What a person is told for a node-saml refusal: the reason in plain words, never the XML. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : ''
  for (const [pattern, reason] of REASONS) if (pattern.test(text)) return reason
  return 'the response could not be accepted'
}

const textOf = (el: Element): string => el.textContent ?? ''

/** A NameID is text and nothing else: a comment or element inside it is how one address is made to read as two. */
export function checkNameIds(doc: Node): void {
  for (const id of xpath.selectElements(doc, "//*[local-name()='NameID']")) {
    for (let n = id.firstChild; n; n = n.nextSibling) if (n.nodeType !== 3 && n.nodeType !== 4) throw new SamlError('the NameID holds markup or a comment, which is how an address is made to read as two different ones; refused')
  }
}

/**
 * The response as it arrived, before anything of it is trusted: it is a Response, its NameIDs are plain text, and its
 * Destination (SAML bindings 3.5.5.2) is this Assertion Consumer Service; a signed response must name one.
 */
async function inspectDocument(xml: string, acsUrl: string, unsolicited: boolean): Promise<void> {
  const doc = await parseDomFromString(xml)
  checkNameIds(doc)
  const root = doc.documentElement
  if (root.localName !== 'Response') throw new SamlError('this is not a SAML response')
  if (unsolicited && root.hasAttribute('InResponseTo')) throw new SamlError('the response answers a sign-in request, so it is not one the identity provider started itself')
  const destination = root.getAttribute('Destination')
  const signed = xpath.selectElements(root, "./*[local-name()='Signature']").length > 0
  if (destination && destination !== acsUrl) throw new SamlError(`the response is addressed to another service (${destination.slice(0, 120)}), not this relay's Assertion Consumer Service`)
  if (!destination && signed) throw new SamlError('the signed response names no Destination, which SAML requires of a signed response')
}

/**
 * The signed assertion's own checks that node-saml leaves open: Recipient, the audience restriction and a clean NameID.
 * `inResponseTo` is the request it must answer; null for a sign-in the identity provider started, where no bearer
 * confirmation may name a request (a signed answer to a request is not an unsolicited assertion).
 */
async function checkAssertion(assertionXml: string, acsUrl: string, spEntityId: string, inResponseTo: string | null): Promise<void> {
  const dom = await parseDomFromString(assertionXml)
  checkNameIds(dom)
  if (xpath.selectElements(dom, "/*[local-name()='Assertion']/*[local-name()='Subject']/*[local-name()='NameID']").length > 1) throw new SamlError('the assertion has more than one NameID')
  const confirmations = xpath.selectElements(dom, "/*[local-name()='Assertion']/*[local-name()='Subject']/*[local-name()='SubjectConfirmation']")
  const bearer = confirmations.filter((c) => c.getAttribute('Method') === BEARER).flatMap((c) => xpath.selectElements(c, "./*[local-name()='SubjectConfirmationData']"))
  if (bearer.length === 0) throw new SamlError('the assertion has no bearer subject confirmation')
  if (inResponseTo === null && bearer.some((d) => d.hasAttribute('InResponseTo'))) throw new SamlError('the assertion answers a sign-in request, so it is not one the identity provider started itself')
  const answers = (d: Element): boolean => (inResponseTo === null ? !d.hasAttribute('InResponseTo') : d.getAttribute('InResponseTo') === inResponseTo)
  if (!bearer.some((d) => d.getAttribute('Recipient') === acsUrl && answers(d))) throw new SamlError('the assertion is meant for another recipient than this relay\'s Assertion Consumer Service')
  const audiences = xpath.selectElements(dom, "/*[local-name()='Assertion']/*[local-name()='Conditions']/*[local-name()='AudienceRestriction']/*[local-name()='Audience']")
  if (audiences.length === 0) throw new SamlError('the assertion has no audience restriction')
  if (!audiences.some((a) => textOf(a).trim() === spEntityId)) throw new SamlError('the assertion is for another service (the audience is not this relay\'s entity id)')
}

const NAME_ATTRIBUTES = ['displayName', 'name', 'cn', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name', 'http://schemas.microsoft.com/identity/claims/displayname']
const asText = (value: unknown): string | undefined => (typeof value === 'string' ? value.trim() : Array.isArray(value) && value.length === 1 && typeof value[0] === 'string' ? value[0].trim() : undefined)

function sessionOf(profile: Profile): SamlSessionInfo {
  return {
    nameId: profile.nameID,
    nameIdFormat: profile.nameIDFormat ?? EMAIL_FORMAT,
    ...(profile.sessionIndex ? { sessionIndex: String(profile.sessionIndex).slice(0, 200) } : {}),
    ...(profile.nameQualifier ? { nameQualifier: String(profile.nameQualifier).slice(0, 300) } : {}),
    ...(profile.spNameQualifier ? { spNameQualifier: String(profile.spNameQualifier).slice(0, 300) } : {}),
  }
}

function identityOf(profile: Profile, saml: DomainSaml, requestId: string): SamlIdentity {
  const attributes = (profile['attributes'] as Record<string, unknown> | undefined) ?? {}
  let email: string | undefined
  if (saml.emailAttribute) {
    email = asText(Object.hasOwn(attributes, saml.emailAttribute) ? attributes[saml.emailAttribute] : undefined)
    if (!email) throw new SamlError(`the assertion has no single value for the email attribute ${saml.emailAttribute}`)
  } else {
    if (profile.nameIDFormat !== EMAIL_FORMAT) throw new SamlError('the NameID is not in the email address format; set an email attribute or have the provider send the email address as NameID')
    email = profile.nameID.trim()
  }
  email = email.toLowerCase()
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) || email.length > 254) throw new SamlError('the assertion does not carry a valid email address')
  const name = NAME_ATTRIBUTES.map((n) => (Object.hasOwn(attributes, n) ? asText(attributes[n]) : undefined)).find(Boolean) ?? ''
  return { email, name: name.slice(0, 80), attributes, requestId, session: sessionOf(profile) }
}

/**
 * Everything about a response that does not depend on who the person is: the signature, the timestamps, the request it
 * answers, replay, Destination, Recipient, audience and the NameID's shape. Returns node-saml's profile of the signed
 * assertion, or throws a SamlError whose message says why not (shown to the person; it never carries the XML).
 */
export async function verifyResponse(ctx: SamlContext, samlResponse: string, unsolicited = false): Promise<Profile> {
  if (samlResponse.length > MAX_RESPONSE || !/^[A-Za-z0-9+/=\s]+$/.test(samlResponse)) throw new SamlError('the response is not a SAML response')
  const xml = Buffer.from(samlResponse, 'base64').toString('utf8')
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new SamlError('a SAML response has no document type declaration; refused')
  try {
    await inspectDocument(xml, ctx.sp.acsUrl, unsolicited)
  } catch (error) {
    throw error instanceof SamlError ? error : new SamlError('the response is not well-formed XML')
  }
  let profile: Profile | null
  try {
    profile = (await samlEngine(ctx, unsolicited).validatePostResponseAsync({ SAMLResponse: samlResponse })).profile
  } catch (error) {
    if (error instanceof SamlStateError) throw error
    throw new SamlError(reasonOf(error))
  }
  if (!profile?.getAssertionXml || (!unsolicited && !profile.inResponseTo)) throw new SamlError('the identity provider did not sign you in')
  if (unsolicited && profile.inResponseTo) throw new SamlError('the assertion answers a sign-in request, so it is not one the identity provider started itself')
  try {
    await checkAssertion(profile.getAssertionXml(), ctx.sp.acsUrl, ctx.sp.entityId, unsolicited ? null : String(profile.inResponseTo))
  } catch (error) {
    throw error instanceof SamlError ? error : new SamlError('the assertion could not be read')
  }
  return profile
}

/** The response the identity provider posted to the Assertion Consumer Service: who signed in, or a SamlError. */
export async function readResponse(ctx: SamlContext, samlResponse: string): Promise<SamlIdentity> {
  const profile = await verifyResponse(ctx, samlResponse)
  return identityOf(profile, ctx.saml, String(profile.inResponseTo))
}

/** The response of a sign-in the identity provider started (an app tile): the same checks, and no request to answer. */
export async function readUnsolicited(ctx: SamlContext, samlResponse: string): Promise<SamlIdentity> {
  return identityOf(await verifyResponse(ctx, samlResponse, true), ctx.saml, '')
}

/** Whether a posted response names no request (no InResponseTo on the Response): what the identity provider sends from a tile. */
export async function isUnsolicited(samlResponse: string): Promise<boolean> {
  if (samlResponse.length > MAX_RESPONSE || !/^[A-Za-z0-9+/=\s]+$/.test(samlResponse)) return false
  const xml = Buffer.from(samlResponse, 'base64').toString('utf8')
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return false
  try {
    const root = (await parseDomFromString(xml)).documentElement
    return root.localName === 'Response' && !root.hasAttribute('InResponseTo')
  } catch {
    return false
  }
}

export interface IdpMetadata {
  entityId: string
  ssoUrl: string
  /** The provider's single logout address over the HTTP-Redirect binding, when its metadata has one. */
  sloUrl?: string
  certificates: string[]
}

/** The identity provider's metadata (SAML metadata 2.0): its entity id, the HTTP-Redirect sign-in address, the signing certificates. */
export async function parseIdpMetadata(xml: string): Promise<IdpMetadata> {
  if (xml.length > MAX_METADATA || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new SamlError('that is not SAML metadata')
  let doc: Document
  try {
    doc = await parseDomFromString(xml)
  } catch {
    throw new SamlError('that is not well-formed XML')
  }
  const descriptors = xpath.selectElements(doc, "//*[local-name()='EntityDescriptor'][*[local-name()='IDPSSODescriptor']]")
  if (descriptors.length === 0) throw new SamlError('the metadata describes no identity provider (no IDPSSODescriptor)')
  if (descriptors.length > 1) throw new SamlError('the metadata describes several identity providers; give the one for your organization')
  const entity = descriptors[0]!
  const idp = xpath.selectElements(entity, "./*[local-name()='IDPSSODescriptor']")[0]!
  const entityId = entity.getAttribute('entityID')?.trim() ?? ''
  if (!entityId) throw new SamlError('the metadata has no entityID')
  if (idp.getAttribute('WantAuthnRequestsSigned') === 'true') throw new SamlError('this identity provider requires signed sign-in requests, which FormRec does not send; turn that off at the provider')
  const service = xpath.selectElements(idp, "./*[local-name()='SingleSignOnService']").find((s) => s.getAttribute('Binding') === REDIRECT)
  const ssoUrl = service?.getAttribute('Location')?.trim() ?? ''
  if (!ssoUrl) throw new SamlError('the metadata has no single sign-on address for the HTTP-Redirect binding')
  if (!allowedUrl(ssoUrl)) throw new SamlError('the single sign-on address is not https')
  // Single logout is optional: a provider without a Redirect-binding address is signed out of locally only.
  const slo = xpath.selectElements(idp, "./*[local-name()='SingleLogoutService']").find((s) => s.getAttribute('Binding') === REDIRECT)?.getAttribute('Location')?.trim()
  const sloUrl = slo && allowedUrl(slo) ? slo : undefined
  const keys = xpath.selectElements(idp, "./*[local-name()='KeyDescriptor'][not(@use) or @use='signing']//*[local-name()='X509Certificate']")
  const certificates = [...new Set(keys.map((k) => textOf(k).replace(/\s+/g, '')).filter(Boolean))]
  if (certificates.length === 0) throw new SamlError('the metadata has no signing certificate')
  for (const c of certificates) {
    try {
      new X509Certificate(Buffer.from(c, 'base64'))
    } catch {
      throw new SamlError('a certificate in the metadata cannot be read')
    }
  }
  return { entityId, ssoUrl, ...(sloUrl ? { sloUrl } : {}), certificates }
}

/** Read metadata from an https address (the relay fetches it; the owner pastes XML for a provider behind a firewall). */
export async function fetchIdpMetadata(fetcher: Fetch, url: string): Promise<IdpMetadata> {
  if (!allowedUrl(url)) throw new SamlError('the metadata address must be https')
  let text: string
  try {
    const res = await fetcher(url, { headers: { Accept: 'application/samlmetadata+xml, application/xml, text/xml' }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new SamlError(`${url} answered ${res.status}`)
    text = await res.text()
  } catch (error) {
    throw error instanceof SamlError ? error : new SamlError(`the metadata at ${url} could not be read`)
  }
  return parseIdpMetadata(text)
}

/** What the owner sees of a certificate: who it is for, when it ends, its fingerprint (never the key). */
export function certificateInfo(cert: string): { subject: string; notAfter: string; fingerprint: string } {
  const c = new X509Certificate(Buffer.from(cert, 'base64'))
  return { subject: c.subject.replace(/\n/g, ', '), notAfter: new Date(c.validTo).toISOString(), fingerprint: c.fingerprint256 }
}

/**
 * SAML single logout for a verified domain's connection (R4-42; SAML profiles 4.4, bindings 3.4 and 3.5). Two directions
 * over the connection's one endpoint, /s-api/auth/saml/sso-<id>/slo, on node-saml 5.2.0:
 *   logoutUrlFor     a person signs out here: the local session is already ended (viewer-auth.ts), and when the identity
 *                    provider's metadata has a single logout address this makes the signed LogoutRequest (HTTP-Redirect
 *                    binding) for it, with the NameID and SessionIndex kept from the sign-in, signed with the key pair
 *                    saml-keys.ts made for the connection
 *   readLogout       a message from the identity provider, over the Redirect binding (a signed query string) or the POST
 *                    binding (an enveloped signature): a LogoutRequest ends the sessions of that NameID and SessionIndex
 *                    on this connection and is answered with a signed LogoutResponse; a LogoutResponse (the answer to
 *                    ours) is checked and changes nothing
 * What node-saml checks (the signature against the connection's certificates, the Issuer against the pinned provider,
 * NotBefore and NotOnOrAfter if present, a LogoutResponse's InResponseTo against the requests this relay made) is not
 * all there is: it accepts an unsigned Redirect-binding message with only a debug line, does not compare Destination,
 * does not look at IssueInstant and remembers no request id, so a captured logout message would work again. Here, on the
 * message as the signature covers it: a signature is required on both bindings, the Destination is this endpoint, the
 * IssueInstant is within five minutes, the request id is accepted once (saml-state.ts), the NameID is plain text and the
 * request names a SessionIndex. A message that fails any of it changes nothing and is answered with a SamlError.
 */
import { inflateRawSync } from 'node:zlib'
import type { Profile } from '@node-saml/node-saml'
import { getVerifiedXml, parseDomFromString, xpath } from '@node-saml/node-saml/lib/xml.js'
import { listSessions, revokeSessions } from '../share/auth-store.js'
import { providerIdFor } from './model.js'
import { ensureSpKey } from './saml-keys.js'
import { SamlCache } from './saml-state.js'
import { checkNameIds, CLOCK_SKEW_MS, EMAIL_FORMAT, samlEngine, SamlError, type SamlContext, type SamlSessionInfo } from './saml.js'

const MAX_QUERY = 64 * 1024
const MAX_MESSAGE = 128 * 1024
const MAX_AGE_MS = 5 * 60_000
const REMEMBER_MS = MAX_AGE_MS + 2 * CLOCK_SKEW_MS
const MAX_SESSION_INDEXES = 20
const RELAY_STATE_ECHO = 512

/** The identity provider's logout address as a signed LogoutRequest for this session, or undefined when it has none. */
export async function logoutUrlFor(ctx: SamlContext, info: SamlSessionInfo, relayState: string): Promise<string | undefined> {
  const sloUrl = ctx.saml.sloUrl
  if (!sloUrl) return undefined
  const key = await ensureSpKey(ctx.dataDir, ctx.domain)
  const engine = samlEngine(ctx, false, { privateKey: key.privateKey, logoutUrl: sloUrl, logoutCallbackUrl: ctx.sp.logoutUrl })
  const user: Profile = {
    issuer: ctx.sp.entityId,
    nameID: info.nameId,
    nameIDFormat: info.nameIdFormat || EMAIL_FORMAT,
    ...(info.sessionIndex ? { sessionIndex: info.sessionIndex } : {}),
    ...(info.nameQualifier ? { nameQualifier: info.nameQualifier } : {}),
    ...(info.spNameQualifier ? { spNameQualifier: info.spNameQualifier } : {}),
  }
  return engine.getLogoutUrlAsync(user, relayState, {})
}

/** A message at the single logout endpoint, as the binding delivered it. */
export type LogoutMessage =
  | { binding: 'redirect'; query: string }
  | { binding: 'post'; form: URLSearchParams }

export type LogoutResult =
  /** A LogoutRequest: how many sessions ended, and the address that carries the signed LogoutResponse back (when the provider has one). */
  | { kind: 'request'; ended: number; replyUrl?: string }
  /** A LogoutResponse to ours; the RelayState we sent comes back with it. */
  | { kind: 'response'; relayState: string }

const pemOf = (cert: string): string => `-----BEGIN CERTIFICATE-----\n${cert.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----`

const textOf = (el: Element): string => (el.textContent ?? '').trim()

interface Opened {
  kind: 'request' | 'response'
  /** The message exactly as the signature covers it. */
  xml: string
  relayState: string
  profile: Profile | null
}

function paramsOf(query: string): URLSearchParams {
  return new URLSearchParams(query)
}

/** Verify the signature (required on both bindings) with node-saml and return the message as the signature covers it. */
async function openMessage(ctx: SamlContext, message: LogoutMessage): Promise<Opened> {
  const engine = samlEngine(ctx)
  if (message.binding === 'redirect') {
    if (message.query.length > MAX_QUERY) throw new SamlError('the logout message is too large')
    const params = paramsOf(message.query)
    if (!params.get('Signature') || !params.get('SigAlg')) throw new SamlError('the logout message is not signed; refused')
    const kind = params.has('SAMLRequest') ? 'request' : 'response'
    const raw = params.get(kind === 'request' ? 'SAMLRequest' : 'SAMLResponse')
    if (!raw) throw new SamlError('the logout message is empty')
    let result
    try {
      result = await engine.validateRedirectAsync(message.query)
    } catch (error) {
      throw new SamlError(`the logout message was refused: ${error instanceof Error ? error.message.split('\n')[0]!.slice(0, 160) : 'it could not be checked'}`)
    }
    let xml: string
    try {
      xml = inflateRawSync(Buffer.from(raw, 'base64'), { maxOutputLength: MAX_MESSAGE }).toString('utf8')
    } catch {
      throw new SamlError('the logout message could not be read')
    }
    return { kind, xml, relayState: result.relayState ?? '', profile: result.profile }
  }
  const kind = message.form.has('SAMLRequest') ? 'request' : 'response'
  const raw = message.form.get(kind === 'request' ? 'SAMLRequest' : 'SAMLResponse') ?? ''
  if (!raw || raw.length > MAX_MESSAGE || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new SamlError('the logout message could not be read')
  const received = Buffer.from(raw, 'base64').toString('utf8')
  if (/<!DOCTYPE|<!ENTITY/i.test(received)) throw new SamlError('a SAML message has no document type declaration; refused')
  let profile: Profile | null = null
  try {
    if (kind === 'request') profile = (await engine.validatePostRequestAsync({ SAMLRequest: raw })).profile
    else await engine.validatePostResponseAsync({ SAMLResponse: raw })
  } catch (error) {
    throw new SamlError(`the logout message was refused: ${error instanceof Error ? error.message.split('\n')[0]!.slice(0, 160) : 'it could not be checked'}`)
  }
  // The elements read below are the ones the signature covers: node-saml verified the document, this takes the verified bytes.
  const doc = await parseDomFromString(received)
  const verified = getVerifiedXml(received, doc.documentElement, ctx.saml.certificates.map(pemOf))
  if (!verified) throw new SamlError('the logout message is not signed by one of the certificates of this connection')
  return { kind, xml: verified, relayState: message.form.get('RelayState') ?? '', profile }
}

/** The facts every logout message must show, whichever it is: its element, its Destination, its Issuer and its age. */
async function inspect(ctx: SamlContext, xml: string, kind: Opened['kind'], now: number): Promise<Document> {
  let doc: Document
  try {
    doc = await parseDomFromString(xml)
  } catch {
    throw new SamlError('the logout message is not well-formed XML')
  }
  const root = doc.documentElement
  if (root.localName !== (kind === 'request' ? 'LogoutRequest' : 'LogoutResponse')) throw new SamlError('this is not the logout message that was expected')
  if (root.getAttribute('Destination') !== ctx.sp.logoutUrl) throw new SamlError('the logout message is addressed to another service, not this relay\'s single logout address')
  const issuers = xpath.selectElements(root, "./*[local-name()='Issuer']")
  if (issuers.length !== 1 || textOf(issuers[0]!) !== ctx.saml.idpEntityId) throw new SamlError('the logout message comes from another identity provider than the one configured')
  const instant = Date.parse(root.getAttribute('IssueInstant') ?? '')
  if (!Number.isFinite(instant) || instant > now + CLOCK_SKEW_MS || instant < now - MAX_AGE_MS) throw new SamlError('the logout message is too old or not valid yet (check the clocks of the provider and the relay)')
  return doc
}

interface LogoutRequest {
  id: string
  nameId: string
  sessionIndexes: string[]
}

function requestOf(doc: Document): LogoutRequest {
  const root = doc.documentElement
  const id = root.getAttribute('ID') ?? ''
  if (!id || id.length > 200) throw new SamlError('the logout request has no usable ID')
  if (xpath.selectElements(root, "./*[local-name()='EncryptedID' or local-name()='BaseID']").length > 0) throw new SamlError('an encrypted or base identifier in a logout request is not supported')
  checkNameIds(doc)
  const names = xpath.selectElements(root, "./*[local-name()='NameID']")
  if (names.length !== 1 || !textOf(names[0]!)) throw new SamlError('the logout request must name exactly one NameID')
  const sessionIndexes = xpath.selectElements(root, "./*[local-name()='SessionIndex']").map(textOf).filter(Boolean)
  if (sessionIndexes.length === 0) throw new SamlError('the logout request names no SessionIndex, so it names no session this relay knows')
  if (sessionIndexes.length > MAX_SESSION_INDEXES) throw new SamlError('the logout request names too many sessions')
  return { id, nameId: textOf(names[0]!), sessionIndexes }
}

/** End the sessions of this connection that the identity provider's NameID and SessionIndex name; how many ended. */
async function endSessions(ctx: SamlContext, request: LogoutRequest, now: Date): Promise<number> {
  const provider = providerIdFor(ctx.domain)
  const wanted = new Set(request.sessionIndexes)
  let ended = 0
  for (const s of await listSessions(ctx.dataDir, now)) {
    if (s.via !== 'saml' || s.provider !== provider || s.saml?.nameId !== request.nameId || !s.saml.sessionIndex || !wanted.has(s.saml.sessionIndex)) continue
    ended += await revokeSessions(ctx.dataDir, { ref: s.ref })
  }
  return ended
}

/** The signed LogoutResponse for a request (success when sessions ended, UnknownPrincipal when none did), as an address. */
async function replyTo(ctx: SamlContext, request: LogoutRequest, relayState: string, success: boolean): Promise<string | undefined> {
  const sloUrl = ctx.saml.sloUrl
  if (!sloUrl) return undefined
  const key = await ensureSpKey(ctx.dataDir, ctx.domain)
  const engine = samlEngine(ctx, false, { privateKey: key.privateKey, logoutUrl: sloUrl, logoutCallbackUrl: ctx.sp.logoutUrl })
  const profile: Profile = { issuer: ctx.saml.idpEntityId, nameID: request.nameId, nameIDFormat: EMAIL_FORMAT, ID: request.id }
  return engine.getLogoutResponseUrlAsync(profile, relayState.slice(0, RELAY_STATE_ECHO), {}, success)
}

/**
 * A logout message from the identity provider. Throws a SamlError, having changed nothing, for anything unsigned, signed
 * by another key, from another issuer, for another address, stale, replayed, or naming no session; otherwise answers.
 */
export async function readLogout(ctx: SamlContext, message: LogoutMessage, now: () => number): Promise<LogoutResult> {
  const opened = await openMessage(ctx, message)
  const doc = await inspect(ctx, opened.xml, opened.kind, now())
  if (opened.kind === 'response') return { kind: 'response', relayState: opened.relayState }
  const request = requestOf(doc)
  const fresh = await new SamlCache(ctx.dataDir, ctx.domain, now).saveIfAbsentAsync(JSON.stringify(['logout-request', ctx.saml.idpEntityId, request.id]), '', now() + REMEMBER_MS)
  if (!fresh) throw new SamlError('this logout request was already received; a request works once')
  const ended = await endSessions(ctx, request, new Date(now()))
  const replyUrl = await replyTo(ctx, request, opened.relayState, ended > 0)
  return replyUrl ? { kind: 'request', ended, replyUrl } : { kind: 'request', ended }
}

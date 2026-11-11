/**
 * An identity provider built for the SAML tests (R4-42): it makes RSA keys with a self-signed certificate, builds IdP
 * metadata, and builds and signs SAML responses and assertions with xml-crypto, which is independent of node-saml's
 * verification (the code under test). Every field a check looks at can be set, so an attack is one option away:
 * another key, another audience, destination, recipient or issuer, times, a comment inside the NameID, an unsigned
 * assertion, a wrapped assertion (XSW). Used by tests/saml-flow.test.ts and tests/saml-attacks.test.ts. It also issues what an
 * identity provider sends on its own: unsolicited responses (inResponseTo null, an app tile) and, for single logout,
 * LogoutRequests and LogoutResponses over both bindings (signed, unsigned, signed by another key), with a reader and a
 * signature check for what the relay sends it (tests/saml-idp-initiated.test.ts, tests/saml-logout.test.ts).
 */
import { createPublicKey, createSign, createVerify, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { SignedXml } from 'xml-crypto'
import { generate } from 'selfsigned'

export interface IdpKey {
  /** PKCS8 PEM private key. */
  privateKey: string
  /** The certificate as base64 DER (what the relay stores). */
  cert: string
  certPem: string
}

export async function makeKey(commonName = 'Test IdP'): Promise<IdpKey> {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKey = createPublicKey(pair.privateKey).export({ type: 'spki', format: 'pem' }).toString()
  const made = await generate([{ name: 'commonName', value: commonName }], { keyType: 'rsa', algorithm: 'sha256', notAfterDate: new Date(Date.now() + 5 * 365 * 86_400_000), keyPair: { privateKey, publicKey } })
  const certPem = made.cert
  return { privateKey, certPem, cert: new X509Certificate(certPem).raw.toString('base64') }
}

const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256'
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature'
const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#'

/** Sign the element with the given ID (enveloped, exclusive c14n, RSA-SHA256), the Signature right after its Issuer. */
export function signElement(xml: string, id: string, key: IdpKey): string {
  const sig = new SignedXml({ privateKey: key.privateKey, publicCert: key.certPem, signatureAlgorithm: RSA_SHA256, canonicalizationAlgorithm: EXC_C14N })
  sig.addReference({ xpath: `//*[@ID='${id}']`, transforms: [ENVELOPED, EXC_C14N], digestAlgorithm: SHA256 })
  sig.computeSignature(xml, { location: { reference: `//*[@ID='${id}']/*[local-name(.)='Issuer']`, action: 'after' } })
  return sig.getSignedXml()
}

export const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export interface ResponseOptions {
  /** The key the assertion is signed with. */
  key: IdpKey
  issuer: string
  acsUrl: string
  audience: string
  /** The AuthnRequest id this answers; null leaves it out (an unsolicited, IdP-initiated response). */
  inResponseTo: string | null
  /** The email address as NameID text. */
  nameId: string
  /** Raw XML for the inside of the NameID (a comment, say); wins over nameId. */
  nameIdInner?: string
  nameIdFormat?: string
  attributes?: Record<string, string | string[]>
  /** Response Destination: the ACS by default; null leaves it out. */
  destination?: string | null
  /** SubjectConfirmationData Recipient: the ACS by default. */
  recipient?: string
  /** Audience element; the audience by default; null leaves out the whole restriction. */
  audienceRestriction?: string | null
  now?: Date
  /** Seconds from now: NotBefore (default -60), NotOnOrAfter (default +300). */
  notBefore?: number
  notOnOrAfter?: number
  assertionId?: string
  /** The AuthnStatement SessionIndex; the assertion id by default. */
  sessionIndex?: string
  responseId?: string
  signAssertion?: boolean
  signResponse?: boolean
  /** Sign the response with another key than the assertion's. */
  responseKey?: IdpKey
  /** The Issuer inside the assertion (default issuer). */
  assertionIssuer?: string
}

let counter = 0
export const newId = (): string => `_${Date.now().toString(16)}${(counter++).toString(16)}${Math.random().toString(16).slice(2, 10)}`

const instant = (d: Date): string => d.toISOString()

export function buildAssertion(o: ResponseOptions): string {
  const now = o.now ?? new Date()
  const at = (s: number): string => instant(new Date(now.getTime() + s * 1000))
  const id = o.assertionId ?? newId()
  const attrs = Object.entries(o.attributes ?? {})
    .map(([name, v]) => `<saml:Attribute Name="${esc(name)}">${(Array.isArray(v) ? v : [v]).map((x) => `<saml:AttributeValue>${esc(x)}</saml:AttributeValue>`).join('')}</saml:Attribute>`)
    .join('')
  const restriction = o.audienceRestriction === null ? '' : `<saml:AudienceRestriction><saml:Audience>${esc(o.audienceRestriction ?? o.audience)}</saml:Audience></saml:AudienceRestriction>`
  const xml =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${instant(now)}">` +
    `<saml:Issuer>${esc(o.assertionIssuer ?? o.issuer)}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="${o.nameIdFormat ?? EMAIL_FORMAT}">${o.nameIdInner ?? esc(o.nameId)}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${at(o.notOnOrAfter ?? 300)}" Recipient="${esc(o.recipient ?? o.acsUrl)}"${o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : ''}/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${at(o.notBefore ?? -60)}" NotOnOrAfter="${at(o.notOnOrAfter ?? 300)}">${restriction}</saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${instant(now)}" SessionIndex="${esc(o.sessionIndex ?? id)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    (attrs ? `<saml:AttributeStatement>${attrs}</saml:AttributeStatement>` : '') +
    `</saml:Assertion>`
  return o.signAssertion === false ? xml : signElement(xml, id, o.key)
}

/** A SAMLResponse (XML) as an identity provider would send it. */
export function buildResponse(o: ResponseOptions, assertion = buildAssertion(o)): string {
  const now = o.now ?? new Date()
  const id = o.responseId ?? newId()
  const destination = o.destination === null ? '' : ` Destination="${esc(o.destination ?? o.acsUrl)}"`
  const xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${instant(now)}"${destination}${o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : ''}>` +
    `<saml:Issuer>${esc(o.issuer)}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`
  return o.signResponse ? signElement(xml, id, o.responseKey ?? o.key) : xml
}

export const b64 = (xml: string): string => Buffer.from(xml, 'utf8').toString('base64')

/** IdP metadata (SAML metadata 2.0) with one or more signing certificates. */
export function idpMetadata(entityId: string, ssoUrl: string, certs: string[], extra = '', sloUrl?: string): string {
  return (
    `<?xml version="1.0"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${esc(entityId)}">` +
    `<md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"${extra}>` +
    certs.map((c) => `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${c}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`).join('') +
    (sloUrl ? `<md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${esc(sloUrl)}/post"/><md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${esc(sloUrl)}"/>` : '') +
    `<md:NameIDFormat>${EMAIL_FORMAT}</md:NameIDFormat>` +
    `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${esc(ssoUrl)}/post"/>` +
    `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${esc(ssoUrl)}"/>` +
    `</md:IDPSSODescriptor></md:EntityDescriptor>`
  )
}

export interface AuthnRequest {
  id: string
  xml: string
  relayState: string
  destination: string
  acsUrl: string
  issuer: string
}

/** Read the AuthnRequest in a redirect to the IdP (HTTP-Redirect binding: DEFLATE, base64, URL-encoded). */
export function readAuthnRequest(location: string): AuthnRequest {
  const url = new URL(location)
  const raw = url.searchParams.get('SAMLRequest')
  if (!raw) throw new Error('no SAMLRequest in the redirect')
  const xml = inflateRawSync(Buffer.from(raw, 'base64')).toString('utf8')
  const attr = (name: string): string => new RegExp(`\\s${name}="([^"]*)"`).exec(xml)?.[1] ?? ''
  return { id: attr('ID'), xml, relayState: url.searchParams.get('RelayState') ?? '', destination: attr('Destination'), acsUrl: attr('AssertionConsumerServiceURL'), issuer: /<(?:\w+:)?Issuer[^>]*>([^<]*)</.exec(xml)?.[1] ?? '' }
}

// ---- single logout (SAML profiles 4.4, bindings 3.4 and 3.5), built and checked here without node-saml ----

export interface LogoutOptions {
  /** Used by `signLogout` and `redirectLogout`; the message itself does not carry it. */
  issuer: string
  /** The SP's single logout address; null leaves Destination out. */
  destination: string | null
  /** LogoutRequest: the NameID text, or raw XML for its inside; the SessionIndex values (none leaves the element out). */
  nameId?: string
  nameIdInner?: string
  sessionIndexes?: string[]
  /** LogoutResponse: the request id it answers and whether it reports success. */
  inResponseTo?: string
  success?: boolean
  id?: string
  now?: Date
  /** Seconds from now: IssueInstant (default 0). */
  issueInstant?: number
  /** Seconds from now: NotOnOrAfter on a LogoutRequest, none by default. */
  notOnOrAfter?: number
}

const dest = (d: string | null): string => (d === null ? '' : ` Destination="${esc(d)}"`)
const when = (o: LogoutOptions): string => new Date((o.now ?? new Date()).getTime() + (o.issueInstant ?? 0) * 1000).toISOString()

/** A LogoutRequest as an identity provider sends it (unsigned XML; sign it with `signLogout`). */
export function buildLogoutRequest(o: LogoutOptions): { id: string; xml: string } {
  const id = o.id ?? newId()
  const after = o.notOnOrAfter === undefined ? '' : ` NotOnOrAfter="${new Date((o.now ?? new Date()).getTime() + o.notOnOrAfter * 1000).toISOString()}"`
  const xml =
    `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${when(o)}"${dest(o.destination)}${after}>` +
    `<saml:Issuer>${esc(o.issuer)}</saml:Issuer><saml:NameID Format="${EMAIL_FORMAT}">${o.nameIdInner ?? esc(o.nameId ?? '')}</saml:NameID>` +
    (o.sessionIndexes ?? []).map((s) => `<samlp:SessionIndex>${esc(s)}</samlp:SessionIndex>`).join('') +
    `</samlp:LogoutRequest>`
  return { id, xml }
}

/** A LogoutResponse as an identity provider sends it (unsigned XML). */
export function buildLogoutResponse(o: LogoutOptions): { id: string; xml: string } {
  const id = o.id ?? newId()
  const status = o.success === false ? 'urn:oasis:names:tc:SAML:2.0:status:Requester' : 'urn:oasis:names:tc:SAML:2.0:status:Success'
  const xml =
    `<samlp:LogoutResponse xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${when(o)}"${dest(o.destination)}${o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : ''}>` +
    `<saml:Issuer>${esc(o.issuer)}</saml:Issuer><samlp:Status><samlp:StatusCode Value="${status}"/></samlp:Status></samlp:LogoutResponse>`
  return { id, xml }
}

/** Enveloped signature over a logout message (POST binding). */
export function signLogout(xml: string, id: string, key: IdpKey): string {
  return signElement(xml, id, key)
}

const SIG_ALG = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'

/** The HTTP-Redirect binding: deflated, base64, URL-encoded, signed over the query string as sent (bindings 3.4.4.1); key null sends it unsigned. */
export function redirectLogout(endpoint: string, kind: 'request' | 'response', xml: string, key: IdpKey | null, relayState = ''): string {
  const name = kind === 'request' ? 'SAMLRequest' : 'SAMLResponse'
  const tokens = [`${name}=${encodeURIComponent(deflateRawSync(Buffer.from(xml, 'utf8')).toString('base64'))}`]
  if (relayState) tokens.push(`RelayState=${encodeURIComponent(relayState)}`)
  if (!key) return `${endpoint}?${tokens.join('&')}`
  tokens.push(`SigAlg=${encodeURIComponent(SIG_ALG)}`)
  const signature = createSign('RSA-SHA256').update(tokens.join('&')).sign(key.privateKey, 'base64')
  return `${endpoint}?${tokens.join('&')}&Signature=${encodeURIComponent(signature)}`
}

/** Whether a redirect-bound message from the SP carries a valid signature by this certificate (what an identity provider does). */
export function verifyRedirectSignature(location: string, certPem: string): boolean {
  const tokens = location.split('?').slice(1).join('?').split('&')
  const find = (name: string): string | undefined => tokens.find((t) => t.startsWith(`${name}=`))
  const message = find('SAMLRequest') ?? find('SAMLResponse')
  const sigAlg = find('SigAlg')
  const signature = find('Signature')
  if (!message || !sigAlg || !signature) return false
  const relay = find('RelayState')
  if (decodeURIComponent(sigAlg.slice('SigAlg='.length)) !== SIG_ALG) return false
  const signed = [message, ...(relay ? [relay] : []), sigAlg].join('&')
  return createVerify('RSA-SHA256').update(signed).verify(certPem, decodeURIComponent(signature.slice('Signature='.length)), 'base64')
}

export interface SpLogout {
  kind: 'request' | 'response'
  id: string
  xml: string
  destination: string
  issuer: string
  nameId: string
  sessionIndex: string
  inResponseTo: string
  relayState: string
  status: string
}

/** Read a LogoutRequest or LogoutResponse in a redirect from the SP. */
export function readSpLogout(location: string): SpLogout {
  const url = new URL(location)
  const kind = url.searchParams.has('SAMLRequest') ? 'request' : 'response'
  const raw = url.searchParams.get(kind === 'request' ? 'SAMLRequest' : 'SAMLResponse')
  if (!raw) throw new Error('no SAML message in the redirect')
  const xml = inflateRawSync(Buffer.from(raw, 'base64')).toString('utf8')
  const attr = (name: string): string => new RegExp(`\\s${name}="([^"]*)"`).exec(xml)?.[1] ?? ''
  return {
    kind, xml, id: attr('ID'), destination: attr('Destination'), inResponseTo: attr('InResponseTo'), relayState: url.searchParams.get('RelayState') ?? '',
    issuer: /<(?:\w+:)?Issuer[^>]*>([^<]*)</.exec(xml)?.[1] ?? '',
    nameId: /<(?:\w+:)?NameID[^>]*>([^<]*)</.exec(xml)?.[1] ?? '',
    sessionIndex: /<(?:\w+:)?SessionIndex[^>]*>([^<]*)</.exec(xml)?.[1] ?? '',
    status: /StatusCode Value="([^"]*)"/.exec(xml)?.[1] ?? '',
  }
}

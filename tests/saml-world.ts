/**
 * Set-up shared by tests/saml-flow.test.ts and tests/saml-attacks.test.ts (R4-42): a real relay and a real FormRec app
 * on port 0, the app enrolled at the relay, the domain acme.test claimed and proved (DNS TXT through an injected
 * resolver), a SAML connection saved through the owner's API from metadata the test identity provider (saml-idp.ts)
 * made, and helpers that play the browser: start a sign-in, read the AuthnRequest, post a response to the Assertion
 * Consumer Service the way an identity provider's page does (another origin, form encoded, with the RelayState).
 */
import type { RelayOptions } from '../src/relay/server.js'
import { listSessions } from '../src/features/share/auth-store.js'
import { readPeople } from '../src/features/workspace/people.js'
import { connect, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'
import { cookieOf } from './viewer-auth-helpers.js'
import { b64, buildResponse, idpMetadata, makeKey, readAuthnRequest, type AuthnRequest, type IdpKey, type ResponseOptions } from './saml-idp.js'

export const IDP_ENTITY = 'https://idp.acme.test/entity'
export const IDP_SSO = 'https://idp.acme.test/sso'
export const IDP_ORIGIN = 'https://idp.acme.test'
/** The identity provider's single logout address (HTTP-Redirect binding) in the metadata the world saves. */
export const IDP_SLO = 'https://idp.acme.test/slo'

export interface Begun {
  reply: Reply
  req: AuthnRequest
  /** name=value of the cookie that ties the sign-in to this browser. */
  cookie: string
}

export interface SamlWorld {
  r: TestRelay
  t: TestApp
  idp: IdpKey
  providerId: string
  /** The service provider's side as the relay reports it. */
  sp: { entityId: string; acsUrl: string; metadataUrl: string; loginUrl: string; logoutUrl: string }
  sent: { to: string[]; text: string }[]
  txt: Map<string, string[][]>
  sso(path: string, method?: string, body?: unknown): Promise<Reply>
  sync(): Promise<any>
  relayPerson(email: string): Promise<Awaited<ReturnType<typeof readPeople>>['people'][number] | undefined>
  localPerson(email: string): Promise<Awaited<ReturnType<typeof readPeople>>['people'][number] | undefined>
  sessionCount(): Promise<number>
  saveSaml(body: Record<string, unknown>): Promise<Reply>
  begin(ret?: string): Promise<Begun>
  /** The options of a well-formed response to this request; override what an attack changes. */
  options(req: AuthnRequest, email: string, over?: Partial<ResponseOptions>): ResponseOptions
  post(xml: string, begun: Pick<Begun, 'req' | 'cookie'>, over?: { relayState?: string; cookie?: string | null; origin?: string }): Promise<Reply>
  /** Start a sign-in and answer it as the identity provider would. */
  signIn(email: string, over?: Partial<ResponseOptions>, begun?: Begun): Promise<Reply>
  /** The options of a response that answers no request (an app tile at the identity provider). */
  tileOptions(email: string, over?: Partial<ResponseOptions>): ResponseOptions
  /** Post a response as the identity provider's page does from a tile: another origin, no cookie, optionally a RelayState. */
  tilePost(xml: string, relayState?: string): Promise<Reply>
  /** Sign in from a tile and give back the session cookie (name=value). */
  tileSession(email: string, over?: Partial<ResponseOptions>, relayState?: string): Promise<string>
  /** The sessions on the relay: who, how, and the provider's names for them. */
  sessions(): Promise<{ email: string; via: string; nameId?: string; sessionIndex?: string }[]>
  /** Open the single logout endpoint: the redirect binding by GET with the query as given, the POST binding with a form. */
  sloGet(query: string, cookie?: string): Promise<Reply>
  sloPost(form: Record<string, string>, cookie?: string): Promise<Reply>
  close(): Promise<void>
}

/** `connection` is merged into the connection saved through the owner's API (for example { idpInitiated: true }). */
export async function startSamlWorld(domain = 'acme.test', relayOptions: Partial<RelayOptions> = {}, connection: Record<string, unknown> = {}): Promise<SamlWorld> {
  const sent: SamlWorld['sent'] = []
  const txt = new Map<string, string[][]>()
  const r = await startTestRelay({
    ...relayOptions,
    viewerAuth: { mail: { ready: async () => true, send: async (_d, m) => { sent.push({ to: m.to as string[], text: m.text ?? '' }); return { id: 'x', via: 'smtp' } } } },
    resolveTxt: async (name) => {
      const found = txt.get(name)
      if (!found) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' })
      return found
    },
  })
  const t = await startTestApp()
  await t.owner('/api/workspace/account', 'PATCH', { name: 'Olive', email: `olive@${domain}` })
  const joined = await connect(t, r)
  if (joined.status !== 200) throw new Error(`could not enroll: ${joined.text}`)
  const sso = (path: string, method = 'GET', body?: unknown): Promise<Reply> => t.owner(`/api/relay/sso${path}`, method, body)
  const claim = await sso('/domains', 'POST', { domain })
  txt.set(claim.body.challenge.dnsName, [[claim.body.challenge.dnsValue]])
  const verified = await sso(`/domains/${domain}/verify`, 'POST', { method: 'dns' })
  if (!verified.body.verified) throw new Error('domain not verified')
  const idp = await makeKey()
  const state = (await sso('')).body
  const row = state.domains.find((d: { domain: string }) => d.domain === domain)
  const providerId = /sso-[0-9a-f]{8}/.exec(row.saml.entityId)![0]
  const world: SamlWorld = {
    r, t, idp, providerId, sp: row.saml, sent, txt, sso,
    sync: async () => (await t.owner('/api/relay/sync', 'POST')).body,
    relayPerson: async (email) => (await readPeople(r.dataDir)).people.find((p) => p.email === email),
    localPerson: async (email) => (await readPeople(t.dataDir)).people.find((p) => p.email === email),
    sessionCount: async () => (await listSessions(r.dataDir, new Date())).length,
    saveSaml: (body) => sso(`/domains/${domain}/saml`, 'PUT', body),
    async begin(ret = '/') {
      const reply = await request(`${r.base}/s-api/auth/saml/${providerId}/login?return=${encodeURIComponent(ret)}`)
      if (reply.status !== 302) throw new Error(`login answered ${reply.status}: ${reply.text}`)
      return { reply, req: readAuthnRequest(reply.headers.location!), cookie: cookieOf(reply, 'frs_saml') }
    },
    options: (req, email, over = {}) => ({ key: idp, issuer: IDP_ENTITY, acsUrl: row.saml.acsUrl, audience: row.saml.entityId, inResponseTo: req.id, nameId: email, ...over }),
    post(xml, begun, over = {}) {
      const relay = over.relayState ?? begun.req.relayState
      const cookie = over.cookie === undefined ? begun.cookie : over.cookie
      const form = `SAMLResponse=${encodeURIComponent(b64(xml))}&RelayState=${encodeURIComponent(relay)}`
      return request(`${r.base}/s-api/auth/saml/${providerId}/acs`, 'POST', Buffer.from(form), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: over.origin ?? IDP_ORIGIN, ...(cookie ? { Cookie: cookie } : {}) })
    },
    async signIn(email, over = {}, begun) {
      const b = begun ?? (await world.begin())
      return world.post(buildResponse(world.options(b.req, email, over)), b)
    },
    tileOptions: (email, over = {}) => ({ key: idp, issuer: IDP_ENTITY, acsUrl: row.saml.acsUrl, audience: row.saml.entityId, inResponseTo: null, nameId: email, ...over }),
    tilePost(xml, relayState) {
      const form = `SAMLResponse=${encodeURIComponent(b64(xml))}${relayState === undefined ? '' : `&RelayState=${encodeURIComponent(relayState)}`}`
      return request(`${r.base}/s-api/auth/saml/${providerId}/acs`, 'POST', Buffer.from(form), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN })
    },
    async tileSession(email, over = {}, relayState) {
      const reply = await world.tilePost(buildResponse(world.tileOptions(email, over)), relayState)
      if (reply.status !== 303) throw new Error(`tile sign-in answered ${reply.status}: ${reply.text}`)
      return cookieOf(reply, 'frs_sess')
    },
    async sessions() {
      return (await listSessions(r.dataDir, new Date())).map((s) => ({ email: s.email, via: s.via, ...(s.saml ? { nameId: s.saml.nameId, ...(s.saml.sessionIndex ? { sessionIndex: s.saml.sessionIndex } : {}) } : {}) }))
    },
    sloGet: (query, cookie) => request(`${r.base}/s-api/auth/saml/${providerId}/slo?${query}`, 'GET', undefined, cookie ? { Cookie: cookie } : {}),
    sloPost(fields, cookie) {
      const form = Object.entries(fields).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
      return request(`${r.base}/s-api/auth/saml/${providerId}/slo`, 'POST', Buffer.from(form), { 'Content-Type': 'application/x-www-form-urlencoded', Origin: IDP_ORIGIN, ...(cookie ? { Cookie: cookie } : {}) })
    },
    async close() {
      await stopTestApp(t)
      await r.relay.close()
    },
  }
  const saved = await world.saveSaml({ name: 'Acme SAML', metadataXml: idpMetadata(IDP_ENTITY, IDP_SSO, [idp.cert], '', IDP_SLO), roleAttribute: 'formrecRole', defaultRole: 'creator', capture: true, ...connection })
  if (saved.status !== 200) throw new Error(`could not save the connection: ${saved.text}`)
  return world
}

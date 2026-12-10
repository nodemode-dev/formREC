/**
 * Shared pieces of the remote MCP tests (relay OAuth, the relay's MCP tools, the owner's bridge): a real relay with the
 * viewer sign-in mailer faked (nothing leaves the machine), a real FormRec app connected to it, recordings published with
 * different share privacy, a person signed in by a real session, and the OAuth 2.1 + PKCE dance done over HTTP the way
 * an MCP client does it (register, authorize, approve, token). No relay code is called directly except to read its files.
 */
import { createHash, randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Mailer, MailMessage } from '../src/features/share/viewer-auth.js'
import { createSession, writeAuthSettings } from '../src/features/share/auth-store.js'
import { writeConsent } from '../src/mcp/consent.js'
import { connect, makeRecording, request, startTestApp, startTestRelay, stopTestApp, type Reply, type TestApp, type TestRelay } from './relay-kit.js'

export { request }
export type { Reply }

export const REC_ALICE = 'remote-alice-2026-11-10-aaa111'
export const REC_BOB = 'remote-bob-2026-11-10-bbb222'
export const REC_LINK = 'remote-link-2026-11-10-ccc333'
export const REC_PASS = 'remote-pass-2026-11-10-ddd444'
export const PASSWORD = 'correct horse'
export const OWNER_EMAIL = 'owner@example.com'

const CAPTIONS = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nWelcome, today we look at the zebra crossing design.\n\n00:00:05.000 --> 00:00:09.000\nThen the second part about invoices.\n'

export interface RemoteWorld {
  relay: TestRelay
  app: TestApp
  sent: MailMessage[]
  /** share id by recording id */
  shares: Record<string, string>
  /** frs_sess cookie for a person signed in on the relay */
  session(email: string): Promise<string>
  close(): Promise<void>
}

export async function remoteWorld(): Promise<RemoteWorld> {
  const sent: MailMessage[] = []
  const mail: Mailer = { ready: async () => true, send: async (_dir, message) => { sent.push(message); return { id: 'stub' } } }
  const relay = await startTestRelay({ viewerAuth: { mail } })
  const app = await startTestApp()
  // The owner allowed outside agents in Settings, Agents: no window answers questions in these tests. The bridge's
  // consent itself is tested in bridgescope-bridge.test.ts.
  await writeConsent(app.dataDir, { policy: 'allowed', tools: [] })
  await writeAuthSettings(relay.dataDir, { email: { enabled: true }, providers: [] })
  await makeRecording(app, REC_ALICE, 'Alice only design review')
  await makeRecording(app, REC_BOB, 'Bob only budget talk')
  await makeRecording(app, REC_LINK, 'Link share overview')
  await makeRecording(app, REC_PASS, 'Password protected notes')
  for (const id of [REC_ALICE, REC_BOB, REC_LINK, REC_PASS]) await writeFile(path.join(app.app.features.library.folder(id), 'captions.vtt'), CAPTIONS)
  const made = async (id: string, input: Record<string, unknown>): Promise<string> => {
    const r = await app.owner(`/api/share/recordings/${id}`, 'PUT', input)
    if (r.status !== 200) throw new Error(`share failed: ${r.text}`)
    return r.body.share.shareId as string
  }
  const shares: Record<string, string> = {
    [REC_ALICE]: await made(REC_ALICE, { privacy: 'people', people: ['alice@example.com'], message: 'For Alice' }),
    [REC_BOB]: await made(REC_BOB, { privacy: 'people', people: ['bob@example.com'] }),
    [REC_LINK]: await made(REC_LINK, { privacy: 'link' }),
    [REC_PASS]: await made(REC_PASS, { privacy: 'password', password: PASSWORD }),
  }
  const joined = await connect(app, relay)
  if (joined.status !== 200) throw new Error(`connect failed: ${joined.text}`)
  for (const id of Object.keys(shares)) {
    const out = await app.owner(`/api/relay/recordings/${id}`, 'PUT')
    if (out.status !== 200) throw new Error(`publish failed: ${out.text}`)
  }
  return {
    relay, app, sent, shares,
    async session(email) {
      return `frs_sess=${await createSession(relay.dataDir, { email, name: email.split('@')[0]!, via: 'email' }, new Date())}`
    },
    async close() {
      await stopTestApp(app)
      await relay.relay.close()
    },
  }
}

export const form = (fields: Record<string, string>): Buffer => Buffer.from(new URLSearchParams(fields).toString())
export const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' }

export interface Pkce { verifier: string; challenge: string }
export function pkce(): Pkce {
  const verifier = randomBytes(40).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export const REDIRECT = 'http://localhost:53682/callback'

export async function register(base: string, extra: Record<string, unknown> = {}): Promise<{ clientId: string; reply: Reply }> {
  const reply = await request(`${base}/oauth/register`, 'POST', { client_name: 'Test agent', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...extra })
  if (reply.status !== 201 && !('redirect_uris' in extra)) throw new Error(`registration failed: ${reply.status} ${reply.text}`)
  return { clientId: reply.body.client_id as string, reply }
}

export interface Tokens { access: string; refresh: string; scope: string; reply: Reply }

/** The whole sign-in-and-approve flow for a person with a session cookie; returns the tokens. */
export async function authorizeAndExchange(base: string, session: string, o: { clientId: string; resource?: string; scope?: string; pkce?: Pkce; decision?: 'approve' | 'deny' }): Promise<{ tokens?: Tokens; location: string; reply: Reply }> {
  const p = o.pkce ?? pkce()
  const q = new URLSearchParams({ response_type: 'code', client_id: o.clientId, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256', state: 'st-1', resource: o.resource ?? `${base}/mcp` })
  if (o.scope) q.set('scope', o.scope)
  const start = await request(`${base}/oauth/authorize?${q}`, 'GET', undefined, { Cookie: session })
  const pending = (start.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith('frs_oauth='))
  if (!pending) return { location: start.headers.location ?? '', reply: start }
  const id = /name="req" value="([A-Za-z0-9_-]{22})"/.exec(start.text)?.[1]
  if (!id) return { location: '', reply: start }
  const decided = await request(`${base}/oauth/consent`, 'POST', form({ req: id, decision: o.decision ?? 'approve' }), { ...FORM, Cookie: `${session}; ${pending}` })
  const location = decided.headers.location ?? ''
  const code = location ? new URL(location).searchParams.get('code') : null
  if (!code) return { location, reply: decided }
  const token = await request(`${base}/oauth/token`, 'POST', form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: o.clientId, code_verifier: p.verifier, resource: o.resource ?? `${base}/mcp` }), FORM)
  return { location, reply: token, tokens: token.status === 200 ? { access: token.body.access_token, refresh: token.body.refresh_token, scope: token.body.scope, reply: token } : undefined }
}

/** A client id and tokens for a person at /mcp (read and write). */
export async function tokensFor(w: RemoteWorld, email: string, o: { resource?: string; scope?: string } = {}): Promise<Tokens> {
  const base = w.relay.base
  const { clientId } = await register(base)
  const out = await authorizeAndExchange(base, await w.session(email), { clientId, ...o })
  if (!out.tokens) throw new Error(`no tokens: ${out.reply.status} ${out.reply.text.slice(0, 200)}`)
  return out.tokens
}

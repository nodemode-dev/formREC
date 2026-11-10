/**
 * Shared set-up for tests/viewer-auth-*.test.ts: a real app (library, workspace, engage, share), a public share server
 * (PublicShareServer on port 0, plain HTTP, with a stub mail sender and a clock the test moves), and a fake OpenID
 * Connect provider. The fake checks the requests the vendors document (OpenID Connect Core 3.1.3.1 token request with
 * PKCE, RFC 7636) and signs ID tokens with generated RSA and EC keys served at its jwks_uri.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { createApp, type App } from '../src/app.js'
import { Access } from '../src/features/share/access.js'
import { PublicShareServer } from '../src/features/share/listener.js'
import { engageStore } from '../src/features/engage/index.js'
import type { Mailer, MailMessage } from '../src/features/share/viewer-auth.js'
import { tempDir } from './helpers.js'

export const TOKEN = 'v'.repeat(40)
export const WEB = path.resolve('dist/web')
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)])

export interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }

export function request(url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const u = new URL(url)
  const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  if (method !== 'GET' && !('Origin' in headers)) headers = { ...headers, Origin: u.origin }
  return new Promise((resolve, reject) => {
    const req = http.request(u, { method, headers: { ...(payload && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed: unknown = text
        try { parsed = JSON.parse(text) } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

/** name=value of the Set-Cookie header(s) that set `name`, '' when none; an empty value (a cleared cookie) gives ''. */
export function cookieOf(r: Reply, name: string): string {
  const found = (r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`)) ?? ''
  return found.endsWith('=') ? '' : found
}

export interface Sent { message: MailMessage; at: number }

export interface World {
  app: App
  dataDir: string
  /** The public share server's origin (also what the server believes is its public origin). */
  origin: string
  server: PublicShareServer
  /** The public server's own Access (the one-time codes it handed out live here). */
  access: Access
  clock: { now: number }
  sent: Sent[]
  mail: { ready: boolean }
  owner(p: string, method?: string, body?: unknown): Promise<Reply>
  viewer(p: string, method?: string, body?: unknown, cookie?: string, extra?: Record<string, string>): Promise<Reply>
  recording(id: string, title: string): Promise<void>
  /** Share a recording; returns the shareId. */
  share(recordingId: string, input: Record<string, unknown>): Promise<string>
  close(): Promise<void>
}

export async function world(options: { fetch?: (input: string, init?: RequestInit) => Promise<Response>; noMail?: boolean; realMail?: boolean } = {}): Promise<World> {
  const dataDir = await tempDir('formrec-viewer-auth-')
  // The clock starts at the real time: ID tokens are minted by the fake with it. Tests move it forward to expire things.
  const clock = { now: Date.now() }
  const app = createApp({ dataDir, token: TOKEN, webDir: WEB })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const sent: Sent[] = []
  const mail = { ready: true }
  const mailer: Mailer = {
    ready: async () => mail.ready,
    send: async (_dir, message) => { sent.push({ message, at: clock.now }); return { id: 'stub', via: 'smtp' } },
  }
  let origin = ''
  const access = new Access(() => clock.now)
  const server = new PublicShareServer(
    { library: app.features.library, dataDir, webDir: WEB, access, now: () => new Date(clock.now), engage: engageStore(app.features), viewerAuth: { ...(options.realMail ? {} : { mail: options.noMail ? undefined : mailer }), fetch: options.fetch } },
    { origin: () => origin },
  )
  const status = await server.start('127.0.0.1', 0)
  origin = `http://127.0.0.1:${status.port}`
  const owner = (p: string, method = 'GET', body?: unknown): Promise<Reply> => request(`${base}${p}`, method, body, { Authorization: `Bearer ${TOKEN}` })
  const w: World = {
    app, dataDir, origin, server, access, clock, sent, mail, owner,
    viewer: (p, method = 'GET', body, cookie, extra = {}) => request(`${origin}${p}`, method, body, { ...(cookie ? { Cookie: cookie } : {}), ...extra }),
    async recording(id, title) {
      const dir = await app.features.library.prepare(id)
      await writeFile(path.join(dir, 'video.webm'), WEBM)
      await app.features.library.save({
        formrec: 1, id, title, summary: `About ${title}`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 20_000,
        chapters: [{ stepId: 'a', title: 'First part', say: 'Hello', startMs: 0, endMs: 8000, code: [] }],
      })
    },
    async share(recordingId, input) {
      const made = await owner(`/api/share/recordings/${recordingId}`, 'PUT', input)
      if (made.status !== 200) throw new Error(`share failed: ${made.text}`)
      return made.body.share.shareId as string
    },
    async close() {
      await server.stop()
      await app.close()
    },
  }
  return w
}

export interface IdClaims {
  alg: 'RS256' | 'ES256'
  /** Claim overrides; a key set to undefined removes the claim. */
  claims: Record<string, unknown>
  /** Sign with a key the JWKS does not publish (a forged token). */
  forged: boolean
}

export interface FakeProvider {
  issuer: string
  clientId: string
  clientSecret: string
  /** The token requests the provider received (form fields, headers). */
  tokenRequests: { form: Record<string, string>; contentType: string }[]
  /** What the next ID token looks like. */
  next: Partial<IdClaims>
  /** Tamper: expect a different PKCE challenge than the one sent. */
  breakChallenge: boolean
  /** The browser's step: validates the authorization request URL, returns the callback URL with a code. */
  authorize(location: string, email?: string): string
  close(): Promise<void>
}

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url')
}

export async function fakeProvider(): Promise<FakeProvider> {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const rogue = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwks = {
    keys: [
      { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa1', alg: 'RS256', use: 'sig' },
      { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec1', alg: 'ES256', use: 'sig' },
    ],
  }
  const codes = new Map<string, { challenge: string; nonce: string; redirect: string; email: string }>()
  const provider: FakeProvider = {
    issuer: '', clientId: 'client-123', clientSecret: 'top-secret-value', tokenRequests: [], next: {}, breakChallenge: false,
    authorize(location, email = 'ana@example.com') {
      const u = new URL(location)
      const q = u.searchParams
      if (q.get('response_type') !== 'code') throw new Error('response_type must be code')
      if (q.get('client_id') !== provider.clientId) throw new Error('client_id')
      if (q.get('code_challenge_method') !== 'S256') throw new Error('PKCE method must be S256')
      if (!/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '')) throw new Error('code_challenge')
      if (!(q.get('scope') ?? '').split(' ').includes('openid')) throw new Error('scope must include openid')
      for (const k of ['state', 'nonce', 'redirect_uri']) if (!q.get(k)) throw new Error(`${k} missing`)
      const code = randomBytes(12).toString('hex')
      codes.set(code, { challenge: q.get('code_challenge')!, nonce: q.get('nonce')!, redirect: q.get('redirect_uri')!, email })
      const back = new URL(q.get('redirect_uri')!)
      back.searchParams.set('code', code)
      back.searchParams.set('state', q.get('state')!)
      return back.toString()
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const json = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: provider.issuer, authorization_endpoint: `${provider.issuer}/authorize`, token_endpoint: `${provider.issuer}/token`,
        jwks_uri: `${provider.issuer}/jwks`, token_endpoint_auth_methods_supported: ['client_secret_post'], id_token_signing_alg_values_supported: ['RS256', 'ES256'],
      })
    }
    if (url.pathname === '/jwks') return json(200, jwks)
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
        provider.tokenRequests.push({ form, contentType: String(req.headers['content-type']) })
        const entry = codes.get(form['code'] ?? '')
        codes.delete(form['code'] ?? '')
        if (form['grant_type'] !== 'authorization_code' || !entry) return json(400, { error: 'invalid_grant' })
        if (form['client_id'] !== provider.clientId || form['client_secret'] !== provider.clientSecret) return json(401, { error: 'invalid_client' })
        if (form['redirect_uri'] !== entry.redirect) return json(400, { error: 'invalid_grant' })
        const expected = provider.breakChallenge ? 'x'.repeat(43) : entry.challenge
        const verifier = form['code_verifier'] ?? ''
        if (b64u(createHash('sha256').update(verifier).digest()) !== expected) return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' })
        const alg = provider.next.alg ?? 'RS256'
        const nowS = Math.floor(Date.now() / 1000)
        const claims: Record<string, unknown> = {
          iss: provider.issuer, aud: provider.clientId, sub: 'sub-1', exp: nowS + 600, iat: nowS, nonce: entry.nonce,
          email: entry.email, email_verified: true, name: 'Ana Lopez', ...provider.next.claims,
        }
        for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k]
        const header = b64u(JSON.stringify({ alg, typ: 'JWT', kid: alg === 'RS256' ? 'rsa1' : 'ec1' }))
        const data = `${header}.${b64u(JSON.stringify(claims))}`
        const key: KeyObject = provider.next.forged ? rogue.privateKey : alg === 'RS256' ? rsa.privateKey : ec.privateKey
        const signature = alg === 'RS256'
          ? createSign('RSA-SHA256').update(data).sign(key)
          : cryptoSign('SHA256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' })
        provider.next = {}
        json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 600, id_token: `${data}.${b64u(signature)}` })
      })
      return
    }
    json(404, { error: 'not found' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return provider
}

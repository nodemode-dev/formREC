/**
 * What the relay's authorization server keeps (<data>/relay/oauth.json, 0600): the clients that registered themselves
 * (RFC 7591), the grants people approved, and the tokens issued for them. Only hashes of tokens are stored (SHA-256 of a
 * 256-bit random value), so the file lets nobody call the relay. Access tokens live an hour; a refresh token is used
 * once and replaced (rotation), and showing a refresh token a second time ends the whole grant (OAuth 2.1 section 4.3,
 * the sign that it was copied). A grant ends when the person revokes it, on the relay (/oauth/connections), from
 * Settings (the owner key) or at the command line. The file is read on every call, so `formrec relay` commands in
 * another process and a running relay agree; writes are one at a time through atomicWrite.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { readText } from '../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../store/library.js'

export const ACCESS_TTL_S = 3600
export const REFRESH_TTL_DAYS = 30
export const MAX_CLIENTS = 1000
const DAY = 86_400_000

export const SCOPES = ['formrec.read', 'formrec.write', 'formrec.bridge'] as const
export type Scope = (typeof SCOPES)[number]

const ClientSchema = z.object({
  clientId: z.string(),
  name: z.string().max(120),
  redirectUris: z.array(z.string().max(500)).min(1).max(10),
  createdAt: z.string(),
})
export type OAuthClient = z.infer<typeof ClientSchema>

const GrantSchema = z.object({
  grantId: z.string(),
  clientId: z.string(),
  /** The verified email the person signed in with on the relay. */
  email: z.string(),
  scope: z.array(z.enum(SCOPES)),
  /** The MCP endpoint the tokens are for (RFC 8707): a token works at this URL and no other. */
  resource: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
  revokedAt: z.string().optional(),
})
export type Grant = z.infer<typeof GrantSchema>

const TokenSchema = z.object({
  hash: z.string(),
  kind: z.enum(['access', 'refresh']),
  grantId: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().optional(),
})

const FileSchema = z.object({
  clients: z.array(ClientSchema).default([]),
  grants: z.array(GrantSchema).default([]),
  tokens: z.array(TokenSchema).default([]),
})
type OAuthFile = z.infer<typeof FileSchema>

export class OAuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')
const secret = (prefix: string): string => `${prefix}${randomBytes(32).toString('base64url')}`

export interface IssuedTokens {
  accessToken: string
  refreshToken: string
  expiresIn: number
  scope: Scope[]
  grantId: string
}

export class OAuthStore {
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly dataDir: string, private readonly now: () => Date = () => new Date()) {}

  private get file(): string {
    return path.join(this.dataDir, 'relay', 'oauth.json')
  }

  private async read(): Promise<OAuthFile> {
    try {
      return FileSchema.parse(JSON.parse(await readText(this.file)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`relay/oauth.json is unreadable: ${(error as Error).message}`)
      return FileSchema.parse({})
    }
  }

  private change<T>(fn: (file: OAuthFile) => { file: OAuthFile; out: T }): Promise<T> {
    const run = this.chain.then(async () => {
      const { file, out } = fn(await this.read())
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      await atomicWrite(this.file, `${JSON.stringify(file, null, 2)}\n`)
      return out
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Tokens past their end are dropped; so are those of a grant that is gone for a month. */
  private pruned(file: OAuthFile): OAuthFile {
    const t = this.now().getTime()
    const keepGrant = new Set(file.grants.filter((g) => !g.revokedAt || t - Date.parse(g.revokedAt) < 30 * DAY).map((g) => g.grantId))
    return {
      ...file,
      grants: file.grants.filter((g) => keepGrant.has(g.grantId)),
      tokens: file.tokens.filter((k) => keepGrant.has(k.grantId) && Date.parse(k.expiresAt) > t),
    }
  }

  async registerClient(input: { name: string; redirectUris: string[] }): Promise<OAuthClient> {
    return this.change((file) => {
      const client: OAuthClient = { clientId: `frc_${randomBytes(18).toString('base64url')}`, name: input.name.slice(0, 120), redirectUris: input.redirectUris, createdAt: this.now().toISOString() }
      // At the cap the oldest client without a live grant makes room, so registration never fills up for good.
      const used = new Set(file.grants.filter((g) => !g.revokedAt).map((g) => g.clientId))
      let clients = [...file.clients, client]
      while (clients.length > MAX_CLIENTS) {
        const gone = clients.find((c) => !used.has(c.clientId) && c.clientId !== client.clientId)
        if (!gone) throw new OAuthError(429, 'temporarily_unavailable', 'too many registered clients')
        clients = clients.filter((c) => c !== gone)
      }
      return { file: { ...file, clients }, out: client }
    })
  }

  async client(clientId: string): Promise<OAuthClient | undefined> {
    return (await this.read()).clients.find((c) => c.clientId === clientId)
  }

  private mint(grant: Grant, file: OAuthFile): { file: OAuthFile; issued: IssuedTokens } {
    const t = this.now().getTime()
    const accessToken = secret('frm_at_')
    const refreshToken = secret('frm_rt_')
    const tokens = [
      ...file.tokens,
      { hash: hashToken(accessToken), kind: 'access' as const, grantId: grant.grantId, expiresAt: new Date(t + ACCESS_TTL_S * 1000).toISOString() },
      { hash: hashToken(refreshToken), kind: 'refresh' as const, grantId: grant.grantId, expiresAt: new Date(t + REFRESH_TTL_DAYS * DAY).toISOString() },
    ]
    return { file: { ...file, tokens }, issued: { accessToken, refreshToken, expiresIn: ACCESS_TTL_S, scope: grant.scope, grantId: grant.grantId } }
  }

  /** A new grant for an approved authorization code, with its first pair of tokens. */
  async createGrant(input: { clientId: string; email: string; scope: Scope[]; resource: string }): Promise<IssuedTokens> {
    return this.change((file) => {
      const grant: Grant = { grantId: `g_${randomBytes(9).toString('base64url')}`, clientId: input.clientId, email: input.email, scope: input.scope, resource: input.resource, createdAt: this.now().toISOString() }
      const { file: next, issued } = this.mint(grant, { ...this.pruned(file), grants: [...file.grants, grant] })
      return { file: next, out: issued }
    })
  }

  /** Swap a refresh token for a new pair. A refresh token already used ends the grant. */
  async refresh(refreshToken: string, clientId: string): Promise<IssuedTokens> {
    return this.change<IssuedTokens | undefined>((file) => {
      const hash = hashToken(refreshToken)
      const token = file.tokens.find((k) => k.kind === 'refresh' && safeEqual(k.hash, hash))
      const grant = token ? file.grants.find((g) => g.grantId === token.grantId) : undefined
      if (!token || !grant || grant.clientId !== clientId || grant.revokedAt || Date.parse(token.expiresAt) <= this.now().getTime()) {
        throw new OAuthError(400, 'invalid_grant', 'the refresh token is not valid')
      }
      // The ending is saved first and the error raised after, so no output means "reused".
      if (token.usedAt) return { file: this.revokeIn(file, grant.grantId), out: undefined }
      const marked: OAuthFile = { ...file, tokens: file.tokens.map((k) => (k === token ? { ...k, usedAt: this.now().toISOString() } : k)) }
      const { file: next, issued } = this.mint(grant, this.pruned(marked))
      return { file: next, out: issued }
    }).then((out) => {
      if (!out) throw new OAuthError(400, 'invalid_grant', 'the refresh token was already used; the grant is ended, sign in again')
      return out
    })
  }

  private revokeIn(file: OAuthFile, grantId: string): OAuthFile {
    const at = this.now().toISOString()
    return { ...file, grants: file.grants.map((g) => (g.grantId === grantId && !g.revokedAt ? { ...g, revokedAt: at } : g)) }
  }

  /** The grant an access token belongs to, when the token is live and was issued for this resource. */
  async verify(accessToken: string, resource: string): Promise<Grant | undefined> {
    const file = await this.read()
    const hash = hashToken(accessToken)
    const token = file.tokens.find((k) => k.kind === 'access' && safeEqual(k.hash, hash))
    if (!token || Date.parse(token.expiresAt) <= this.now().getTime()) return undefined
    const grant = file.grants.find((g) => g.grantId === token.grantId)
    if (!grant || grant.revokedAt || grant.resource !== resource) return undefined
    const last = grant.lastUsedAt ? Date.parse(grant.lastUsedAt) : 0
    if (this.now().getTime() - last > 5 * 60_000) {
      await this.change((f) => ({ file: { ...f, grants: f.grants.map((g) => (g.grantId === grant.grantId ? { ...g, lastUsedAt: this.now().toISOString() } : g)) }, out: undefined })).catch(() => undefined)
    }
    return grant
  }

  async grants(filter: { email?: string } = {}): Promise<(Grant & { clientName: string })[]> {
    const file = await this.read()
    return file.grants
      .filter((g) => !g.revokedAt && (!filter.email || g.email === filter.email))
      .map((g) => ({ ...g, clientName: file.clients.find((c) => c.clientId === g.clientId)?.name ?? 'an agent' }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /** End a grant; with `email`, only if it is that person's. Returns whether one ended. */
  async revoke(grantId: string, by: { email?: string } = {}): Promise<boolean> {
    return this.change((file) => {
      const grant = file.grants.find((g) => g.grantId === grantId && !g.revokedAt && (!by.email || g.email === by.email))
      return grant ? { file: this.revokeIn(file, grantId), out: true } : { file, out: false }
    })
  }

  /** RFC 7009: end the grant a token (either kind) belongs to, for the client it was issued to. */
  async revokeToken(token: string, clientId: string | undefined): Promise<void> {
    await this.change((file) => {
      const hash = hashToken(token)
      const found = file.tokens.find((k) => safeEqual(k.hash, hash))
      const grant = found ? file.grants.find((g) => g.grantId === found.grantId) : undefined
      if (!grant || (clientId && grant.clientId !== clientId)) return { file, out: undefined }
      return { file: this.revokeIn(file, grant.grantId), out: undefined }
    })
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

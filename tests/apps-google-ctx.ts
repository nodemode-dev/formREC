import { createServer, type Server } from 'node:http'
import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import { Library } from '../src/store/library.js'
import { findShare, listShares, saveShare } from '../src/features/share/store.js'
import { CERTS_URL } from '../src/apps/google.js'
import type { AppContext, AppShareInfo } from '../src/apps/types.js'
import { tempDir } from './helpers.js'

export const BASE = 'https://rec.example.com'
export const AUDIENCE = '1234567890-abc.apps.googleusercontent.com'

export interface Signer { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> }

export function makeSigner(kid = 'k1'): Signer {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } }
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')

export function signToken(signer: Signer, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: signer.kid, ...header })
  const body = b64(claims)
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(signer.privateKey).toString('base64url')
  return `${head}.${body}.${sig}`
}

export function goodClaims(now: Date, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const s = Math.floor(now.getTime() / 1000)
  return { iss: 'https://accounts.google.com', aud: AUDIENCE, sub: '1', email: 'ann@example.com', email_verified: true, hd: 'example.com', iat: s - 10, exp: s + 3000, ...extra }
}

/** A fake of Google's certificate endpoint; counts requests and sends the Cache-Control it was given. */
export async function fakeJwks(signers: Signer[], cacheControl = 'public, max-age=3600'): Promise<{ server: Server; port: number; hits: () => number }> {
  let hits = 0
  const server = createServer((req, res) => {
    hits++
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': cacheControl })
    res.end(JSON.stringify({ keys: signers.map((s) => s.jwk) }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  return { server, port: typeof addr === 'object' && addr ? addr.port : 0, hits: () => hits }
}

export interface Rig { ctx: AppContext; library: Library; settings: Record<string, string>; setNow(d: Date): void }

/** A test-local AppContext over a temp FormRec data folder, answering lookups from share's own store functions. */
export async function makeCtx(jwksPort: number, now = new Date('2026-11-10T12:00:00Z')): Promise<Rig> {
  const library = new Library(await tempDir('formrec-google-'))
  const settings: Record<string, string> = { audience: AUDIENCE, domain: '' }
  let clock = now
  const info = async (recordingId: string, shareId: string): Promise<AppShareInfo | undefined> => {
    const rec = await library.get(recordingId)
    const found = await findShare(library, shareId)
    if (!rec || !found) return undefined
    return {
      url: `${BASE}/v/${shareId}`, shareId, embedUrl: `${BASE}/e/${shareId}`, preview: found.share.privacy === 'link',
      title: rec.title, summary: rec.summary ?? '', durationMs: rec.durationMs ?? 0, width: 1920, height: 1080,
      posterUrl: `${BASE}/v/${shareId}/poster.jpg`, gifUrl: `${BASE}/v/${shareId}/preview.gif`, createdAt: found.share.createdAt,
    }
  }
  const files = new Map<string, string>()
  const ctx: AppContext = {
    publicBase: BASE,
    async lookup(link) {
      const m = /^https:\/\/rec\.example\.com\/[ve]\/([A-Za-z0-9_-]{22})/.exec(link)
      const found = m ? await findShare(library, m[1]!) : undefined
      return found && m ? info(found.recordingId, m[1]!) : undefined
    },
    async recent(limit) {
      const all = await listShares(library)
      const out: AppShareInfo[] = []
      for (const { recordingId, share } of all.sort((a, b) => b.share.createdAt.localeCompare(a.share.createdAt))) {
        const i = await info(recordingId, share.shareId)
        if (i) out.push(i)
      }
      return out.slice(0, limit)
    },
    config: async () => settings,
    async readState<T>(_id: string, name: string, schema: z.ZodType<T>) {
      const raw = files.get(name)
      return raw ? schema.parse(JSON.parse(raw)) : undefined
    },
    async writeState<T>(_id: string, name: string, schema: z.ZodType<T>, value: T) {
      files.set(name, JSON.stringify(schema.parse(value)))
    },
    on: () => undefined,
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = String(input)
      return fetch(u === CERTS_URL ? `http://127.0.0.1:${jwksPort}/oauth2/v3/certs` : u, init)
    }) as typeof fetch,
    now: () => clock,
    log: () => undefined,
  }
  return { ctx, library, settings, setNow: (d) => { clock = d } }
}

/** A recording with a share; returns the share id. */
export async function shared(library: Library, id: string, title: string, privacy: 'link' | 'password', extra: { password?: string } = {}): Promise<string> {
  await library.prepare(id)
  await writeFile(path.join(library.folder(id), 'video.webm'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]))
  await library.save({ formrec: 1, id, title, summary: `About ${title}`, source: 'agent', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 65_000, chapters: [] })
  const share = await saveShare(library, id, { privacy, ...(privacy === 'password' ? { password: extra.password ?? 'correct horse battery' } : {}), listed: true }, 'person')
  return share.shareId
}

import { describe, expect, it } from 'vitest'
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto'
import { appJwt, githubApp, validSignature, MARKER } from '../src/apps/github.js'
import { addShared, fakeFetch, json, NOW, PUBLIC, serveApp, sharedLibrary, testContext, type Sent } from './apps-dev-support.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const SECRET = 'It\'s a Secret to Everybody'
const API = 'https://github.test/api/v3'

const sign = (body: string): string => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`

function github(): { fetch: typeof fetch; sent: Sent[]; comments: string[] } {
  const comments: string[] = []
  const f = fakeFetch((req) => {
    if (req.url === `${API}/app/installations/77/access_tokens`) return json(201, { token: 'ghs_installtoken', expires_at: new Date(NOW.getTime() + 3_600_000).toISOString() })
    if (req.method === 'POST' && req.url === `${API}/repos/acme/web/issues/5/comments`) {
      comments.push(JSON.parse(req.body).body)
      return json(201, { id: 9001 })
    }
    if (req.method === 'PATCH' && req.url === `${API}/repos/acme/web/issues/comments/9001`) {
      comments.push(JSON.parse(req.body).body)
      return json(200, { id: 9001 })
    }
    return undefined
  })
  return { ...f, comments }
}

async function post(base: string, event: string, payload: unknown, signature?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(payload)
  const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'X-GitHub-Event': event, 'X-Hub-Signature-256': signature ?? sign(body), 'Content-Type': 'application/json' }, body })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const issuePayload = (text: string, extra: Record<string, unknown> = {}) => ({
  action: 'opened',
  installation: { id: 77 },
  repository: { full_name: 'acme/web' },
  sender: { type: 'User' },
  issue: { number: 5, body: text },
  ...extra,
})

describe('github app', () => {
  it('checks X-Hub-Signature-256 against the documented test vector', () => {
    const body = Buffer.from('Hello, World!')
    expect(validSignature(SECRET, body, 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17')).toBe(true)
    expect(validSignature(SECRET, body, 'sha256=00')).toBe(false)
    expect(validSignature('', body, 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17')).toBe(false)
  })

  it('signs an RS256 JWT with iat a minute back, exp under ten minutes and iss the app id', () => {
    const jwt = appJwt('12345', PEM, NOW)
    const [h, p, s] = jwt.split('.') as [string, string, string]
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString())
    const now = Math.floor(NOW.getTime() / 1000)
    expect(claims.iss).toBe('12345')
    expect(claims.iat).toBe(now - 60)
    expect(claims.exp).toBeGreaterThan(now)
    expect(claims.exp - now).toBeLessThanOrEqual(600)
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey,Buffer.from(s, 'base64url'))).toBe(true)
  })

  it('exchanges the JWT for an installation token and posts one comment, then updates it for a second link', async () => {
    const { lib, link } = await sharedLibrary()
    const gh = github()
    const ctx = testContext(lib, { fetch: gh.fetch, config: { github: { appId: '12345', privateKey: PEM, webhookSecret: SECRET, apiBase: API } } })
    const srv = await serveApp(githubApp, ctx)
    try {
      const first = await post(srv.base, 'issues', issuePayload(`See the recording ${link}?t=5 for the bug`))
      expect(first).toEqual({ status: 200, body: { result: 'created' } })

      const exchange = gh.sent[0]!
      expect(exchange.method).toBe('POST')
      expect(exchange.headers.accept).toBe('application/vnd.github+json')
      expect(exchange.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
      const claims = JSON.parse(Buffer.from(exchange.headers.authorization!.split('.')[1]!, 'base64url').toString())
      expect(claims.iss).toBe('12345')

      const create = gh.sent[1]!
      expect(create.url).toBe(`${API}/repos/acme/web/issues/5/comments`)
      expect(create.headers.authorization).toBe('Bearer ghs_installtoken')
      const body = gh.comments[0]!
      expect(body.startsWith(MARKER)).toBe(true)
      expect(body).toContain(`[![Checkout \\[flow\\] @​alice](${PUBLIC}/v/`)
      expect(body).toContain('/preview.gif)](' + link + ')')
      expect(body).toContain('(2:05)')
      expect(body).toContain('How the checkout works')
      expect(body).toContain(`- [0:00 Intro](${link}?t=0s)`)
      expect(body).toContain(`- [1:20 Pay](${link}?t=1m20s)`)
      expect(body).not.toContain('<iframe')

      const again = await post(srv.base, 'issue_comment', { ...issuePayload('', { action: 'created' }), comment: { body: `and ${link}` } })
      expect(again.body).toEqual({ result: 'unchanged' })

      const foreign = await post(srv.base, 'issue_comment', { ...issuePayload('', { action: 'created' }), comment: { body: 'a plain link https://example.com/v/abcdefghijklmnopqrstuv' } })
      expect(foreign.body).toEqual({ ignored: true })

      const second = await addShared(lib, 'demo', 'Second one')
      const updated = await post(srv.base, 'issue_comment', { ...issuePayload('', { action: 'created' }), comment: { body: `also ${second}` } })
      expect(updated.body).toEqual({ result: 'updated' })
      const patch = gh.sent.find((s) => s.method === 'PATCH')!
      expect(patch.url).toBe(`${API}/repos/acme/web/issues/comments/9001`)
      expect(gh.comments[1]).toContain('Checkout')
      expect(gh.comments[1]).toContain('Second one')
      expect(gh.sent.filter((s) => s.url.endsWith('/access_tokens'))).toHaveLength(1)
    } finally {
      await srv.close()
    }
  })

  it('refuses a bad signature, ignores bots and its own comments, and answers ping', async () => {
    const { lib, link } = await sharedLibrary()
    const gh = github()
    const ctx = testContext(lib, { fetch: gh.fetch, config: { github: { appId: '1', privateKey: PEM, webhookSecret: SECRET, apiBase: API } } })
    const srv = await serveApp(githubApp, ctx)
    try {
      expect((await post(srv.base, 'issues', issuePayload(link), 'sha256=' + '0'.repeat(64))).status).toBe(401)
      expect((await post(srv.base, 'issues', issuePayload(link), 'nope')).status).toBe(401)
      expect((await post(srv.base, 'issues', issuePayload(link, { sender: { type: 'Bot' } }))).body).toEqual({ ignored: true })
      expect((await post(srv.base, 'issue_comment', { ...issuePayload('', { action: 'created' }), comment: { body: `${MARKER}\n${link}` } })).body).toEqual({ ignored: true })
      expect((await post(srv.base, 'ping', { zen: 'x' })).status).toBe(200)
      expect(gh.sent).toHaveLength(0)
      const get = await fetch(`${srv.base}/webhook`)
      expect(get.status).toBe(405)
    } finally {
      await srv.close()
    }
  })

  it('handles pull request bodies and recreates a comment that was deleted', async () => {
    const { lib, link } = await sharedLibrary()
    let posts = 0
    const f = fakeFetch((req) => {
      if (req.url.endsWith('/access_tokens')) return json(201, { token: 'ghs_t', expires_at: new Date(NOW.getTime() + 3_600_000).toISOString() })
      if (req.method === 'POST' && req.url === `${API}/repos/acme/web/issues/8/comments`) return json(201, { id: ++posts })
      if (req.method === 'PATCH') return json(404, { message: 'Not Found' })
      return undefined
    })
    const ctx = testContext(lib, { fetch: f.fetch, config: { github: { appId: '1', privateKey: PEM, webhookSecret: SECRET, apiBase: API } } })
    const srv = await serveApp(githubApp, ctx)
    try {
      const pr = { action: 'opened', installation: { id: 77 }, repository: { full_name: 'acme/web' }, sender: { type: 'User' }, pull_request: { number: 8, body: `Fixes it ${link}` } }
      expect((await post(srv.base, 'pull_request', pr)).body).toEqual({ result: 'created' })
      const edited = { ...pr, action: 'edited', pull_request: { number: 8, body: `Fixes it ${link} and ${link}?t=30` } }
      expect((await post(srv.base, 'pull_request', edited)).body).toEqual({ result: 'unchanged' })
      const second = await addShared(lib, 'demo', 'Second one')
      const more = { ...pr, action: 'edited', pull_request: { number: 8, body: `${link} ${second}` } }
      expect((await post(srv.base, 'pull_request', more)).body).toEqual({ result: 'updated' })
      expect(posts).toBe(2)
      expect(f.sent.some((s) => s.method === 'PATCH')).toBe(true)
    } finally {
      await srv.close()
    }
  })
})

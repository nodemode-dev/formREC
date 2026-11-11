import { describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { ATTACHMENT_CREATE, linearApp, validSignature } from '../src/apps/linear.js'
import { fakeFetch, json, NOW, PUBLIC, serveApp, sharedLibrary, testContext } from './apps-dev-support.js'

const API = 'https://linear.test'
const CFG = { linear: { clientId: 'cid', clientSecret: 'csecret', webhookSecret: 'whsec', apiBase: API } }
const sign = (body: string): string => createHmac('sha256', 'whsec').update(body).digest('hex')

async function connect(base: string, ctxFetch: { sent: { url: string; body: string; headers: Record<string, string> }[] }): Promise<void> {
  const start = await fetch(`${base}/oauth/start`, { redirect: 'manual' })
  expect(start.status).toBe(302)
  const loc = new URL(start.headers.get('location')!)
  expect(`${loc.origin}${loc.pathname}`).toBe('https://linear.app/oauth/authorize')
  expect(Object.fromEntries(loc.searchParams)).toMatchObject({
    client_id: 'cid',
    redirect_uri: `${PUBLIC}/apps/linear/oauth/callback`,
    response_type: 'code',
    scope: 'read,issues:create,comments:create',
    actor: 'app',
  })
  const done = await fetch(`${base}/oauth/callback?code=thecode&state=${loc.searchParams.get('state')}`)
  expect(done.status).toBe(200)
  const exchange = ctxFetch.sent.find((s) => s.url === `${API}/oauth/token`)!
  expect(exchange.headers['content-type']).toBe('application/x-www-form-urlencoded')
  expect(Object.fromEntries(new URLSearchParams(exchange.body))).toEqual({
    code: 'thecode',
    redirect_uri: `${PUBLIC}/apps/linear/oauth/callback`,
    client_id: 'cid',
    client_secret: 'csecret',
    grant_type: 'authorization_code',
  })
}

function linear() {
  const mutations: { query: string; variables: { input: Record<string, string> } }[] = []
  const f = fakeFetch((req) => {
    if (req.url === `${API}/oauth/token`) {
      const p = new URLSearchParams(req.body)
      return p.get('grant_type') === 'refresh_token'
        ? json(200, { access_token: 'lin_new', refresh_token: 'ref2', expires_in: 86399 })
        : json(200, { access_token: 'lin_tok', refresh_token: 'ref1', expires_in: 86399 })
    }
    if (req.url === `${API}/graphql`) {
      const body = JSON.parse(req.body)
      if (body.query.includes('organization')) return json(200, { data: { organization: { id: 'org-1' } } })
      mutations.push(body)
      return json(200, { data: { attachmentCreate: { success: true, attachment: { id: 'att' } } } })
    }
    return undefined
  })
  return { ...f, mutations }
}

async function deliver(base: string, payload: Record<string, unknown>, signature?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const raw = JSON.stringify(payload)
  const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'Linear-Signature': signature ?? sign(raw), 'Content-Type': 'application/json' }, body: raw })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const ts = (): number => NOW.getTime()

describe('linear app', () => {
  it('checks Linear-Signature as the hex HMAC-SHA256 of the raw body', () => {
    const body = Buffer.from('{"a":1}')
    expect(validSignature('whsec', body, createHmac('sha256', 'whsec').update(body).digest('hex'))).toBe(true)
    expect(validSignature('whsec', body, '00')).toBe(false)
    expect(validSignature('', body, createHmac('sha256', '').update(body).digest('hex'))).toBe(false)
  })

  it('connects through OAuth once per state and attaches a FormRec card with attachmentCreate on issue create', async () => {
    const { lib, link, shareId } = await sharedLibrary()
    const ln = linear()
    const srv = await serveApp(linearApp, testContext(lib, { fetch: ln.fetch, config: CFG }))
    try {
      await connect(srv.base, ln)
      const reuse = await fetch(`${srv.base}/oauth/callback?code=x&state=unknown`)
      expect(reuse.status).toBe(400)

      const issue = { action: 'create', type: 'Issue', organizationId: 'org-1', webhookTimestamp: ts(), data: { id: 'issue-uuid', description: `Watch ${link} please` } }
      expect((await deliver(srv.base, issue)).body).toEqual({ attached: 1 })
      const call = ln.sent.filter((s) => s.url === `${API}/graphql`).at(-1)!
      expect(call.headers.authorization).toBe('Bearer lin_tok')
      expect(ln.mutations[0]!.query).toBe(ATTACHMENT_CREATE)
      expect(ln.mutations[0]!.query).toContain('attachmentCreate(input: $input)')
      expect(ln.mutations[0]!.variables.input).toEqual({
        issueId: 'issue-uuid',
        title: 'Checkout [flow] @alice',
        subtitle: 'FormRec, 2:05',
        url: `${PUBLIC}/v/${shareId}`,
        iconUrl: `${PUBLIC}/brand/mark-dark-128.png`,
      })

      const comment = { action: 'create', type: 'Comment', organizationId: 'org-1', webhookTimestamp: ts(), data: { id: 'c1', issueId: 'issue-uuid', body: `and ${link}?t=20` } }
      expect((await deliver(srv.base, comment)).body).toEqual({ attached: 1 })
      expect(ln.mutations[1]!.variables.input.issueId).toBe('issue-uuid')
    } finally {
      await srv.close()
    }
  })

  it('refuses bad signatures and stale deliveries, ignores updates, other workspaces and plain text', async () => {
    const { lib, link } = await sharedLibrary()
    const ln = linear()
    const srv = await serveApp(linearApp, testContext(lib, { fetch: ln.fetch, config: CFG }))
    try {
      await connect(srv.base, ln)
      const base = { action: 'create', type: 'Issue', organizationId: 'org-1', webhookTimestamp: ts(), data: { id: 'i', description: link } }
      expect((await deliver(srv.base, base, '0'.repeat(64))).status).toBe(401)
      expect((await deliver(srv.base, { ...base, webhookTimestamp: ts() - 120_000 })).status).toBe(400)
      expect((await deliver(srv.base, { ...base, action: 'update' })).body).toEqual({ ignored: true })
      expect((await deliver(srv.base, { ...base, data: { id: 'i', description: 'nothing' } })).body).toEqual({ ignored: true })
      expect((await deliver(srv.base, { ...base, organizationId: 'org-other' })).body).toEqual({ ignored: 'workspace not connected' })
      expect(ln.mutations).toHaveLength(0)
    } finally {
      await srv.close()
    }
  })

  it('refreshes an expired access token with the refresh token', async () => {
    const { lib, link } = await sharedLibrary()
    const ln = linear()
    const ctx = testContext(lib, { fetch: ln.fetch, config: CFG })
    const srv = await serveApp(linearApp, ctx)
    try {
      await connect(srv.base, ln)
      const later = { ...ctx, now: () => new Date(NOW.getTime() + 86_400_000) }
      const srv2 = await serveApp(linearApp, later)
      try {
        const issue = { action: 'create', type: 'Issue', organizationId: 'org-1', webhookTimestamp: later.now().getTime(), data: { id: 'i', description: link } }
        expect((await deliver(srv2.base, issue)).body).toEqual({ attached: 1 })
        const refresh = ln.sent.filter((s) => s.url === `${API}/oauth/token`).at(-1)!
        expect(Object.fromEntries(new URLSearchParams(refresh.body))).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'ref1' })
        expect(ln.sent.filter((s) => s.url === `${API}/graphql`).at(-1)!.headers.authorization).toBe('Bearer lin_new')
      } finally {
        await srv2.close()
      }
    } finally {
      await srv.close()
    }
  })
})

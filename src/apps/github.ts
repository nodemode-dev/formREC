/**
 * The GitHub app's server half (apps/github/ is the GitHub App manifest and INSTALL.md). Route, under /apps/github/:
 * - GET registered: the manifest flow's redirect_url; shows the conversion command for the temporary code.
 * - POST webhook: GitHub's deliveries for issues, issue_comment and pull_request. The X-Hub-Signature-256 header is
 *   checked against the app's webhook secret first (HMAC-SHA256 of the raw body); a FormRec share link in the issue,
 *   pull request or comment gets one comment of this app's, created once and updated after: the animated GIF linked
 *   to the share page, title, duration, summary and chapters as timestamped links. GitHub cannot iframe, so the GIF
 *   and the chapter links are the inline play. A share that hides previews gets only its link.
 * App auth follows GitHub's docs: an RS256 JWT (iat 60 s in the past, exp under 10 minutes, iss the app id) is
 * exchanged at POST /app/installations/{id}/access_tokens for an installation token (valid an hour), which calls the
 * REST API. The API base is a setting so tests can point it at a fake.
 */
import { createSign } from 'node:crypto'
import { z } from 'zod'
import { apiBase, CALL_TIMEOUT_MS, canonical, findLinks, header, hmacHex, lookupAll, previewMarkdown, readRaw, safeEqual, sendJson } from './dev-common.js'
import type { AppContext, IntegrationApp } from './types.js'

export const GITHUB_API = 'https://api.github.com'
export const MARKER = '<!-- formrec-preview -->'
const API_VERSION = '2022-11-28'

const Webhook = z.object({
  action: z.string().optional(),
  installation: z.object({ id: z.number() }).optional(),
  repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }).optional(),
  sender: z.object({ type: z.string().optional() }).optional(),
  issue: z.object({ number: z.number().int(), body: z.string().nullable().optional() }).optional(),
  pull_request: z.object({ number: z.number().int(), body: z.string().nullable().optional() }).optional(),
  comment: z.object({ body: z.string().nullable().optional() }).optional(),
})

const Comments = z.object({ comments: z.record(z.string(), z.object({ id: z.number(), links: z.array(z.string()) })) })

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

/** The app's JWT, as GitHub documents it: RS256, iat 60 s back for clock drift, exp 9 minutes ahead (10 is the limit). */
export function appJwt(appId: string, privateKeyPem: string, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000) - 60
  const head = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat, exp: iat + 600 - 60, iss: appId }))}`
  const signature = createSign('RSA-SHA256').update(head).sign(privateKeyPem)
  return `${head}.${b64url(signature)}`
}

/** X-Hub-Signature-256 is "sha256=" and the hex HMAC of the raw body under the webhook secret. */
export function validSignature(secret: string, body: Buffer, given: string): boolean {
  return secret !== '' && safeEqual(`sha256=${hmacHex(secret, body)}`, given)
}

const tokens = new Map<string, { token: string; until: number }>()

async function installationToken(ctx: AppContext, base: string, installation: number, cfg: Record<string, string>): Promise<string> {
  const key = `${base}|${cfg.appId}|${installation}`
  const cached = tokens.get(key)
  if (cached && cached.until > ctx.now().getTime()) return cached.token
  const res = await ctx.fetch(`${base}/app/installations/${installation}/access_tokens`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${appJwt(cfg.appId ?? '', cfg.privateKey ?? '', ctx.now())}`, 'X-GitHub-Api-Version': API_VERSION },
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
  if (res.status !== 201) throw new Error(`installation token: HTTP ${res.status}`)
  const body = z.object({ token: z.string(), expires_at: z.string() }).parse(await res.json())
  tokens.set(key, { token: body.token, until: Date.parse(body.expires_at) - 60_000 })
  return body.token
}

async function rest(ctx: AppContext, method: string, url: string, token: string, body: unknown): Promise<Response> {
  return ctx.fetch(url, {
    method,
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-GitHub-Api-Version': API_VERSION },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
}

/** Create this app's comment on the issue or pull request, or update it when one was made before. */
async function postPreview(ctx: AppContext, cfg: Record<string, string>, repo: string, number: number, installation: number, links: string[]): Promise<string> {
  const base = apiBase(cfg.apiBase, GITHUB_API)
  const key = `${repo}#${number}`
  const state = (await ctx.readState('github', 'comments', Comments)) ?? { comments: {} }
  const old = state.comments[key]
  const all = [...new Set([...(old?.links ?? []), ...links.map((l) => canonical(l, ctx.publicBase))])].slice(-5)
  if (old && all.length === old.links.length) return 'unchanged'
  const infos = await lookupAll(all, (l) => ctx.lookup(l))
  if (infos.length === 0) return 'no shares'
  const body = [MARKER, ...infos.map((i) => previewMarkdown(i, 'gif'))].join('\n\n')
  const token = await installationToken(ctx, base, installation, cfg)
  let id = old?.id
  if (id !== undefined) {
    const res = await rest(ctx, 'PATCH', `${base}/repos/${repo}/issues/comments/${id}`, token, { body })
    if (res.status === 404) id = undefined
    else if (!res.ok) throw new Error(`update comment: HTTP ${res.status}`)
  }
  if (id === undefined) {
    const res = await rest(ctx, 'POST', `${base}/repos/${repo}/issues/${number}/comments`, token, { body })
    if (res.status !== 201) throw new Error(`create comment: HTTP ${res.status}`)
    id = z.object({ id: z.number() }).parse(await res.json()).id
  }
  await ctx.writeState('github', 'comments', Comments, { comments: { ...state.comments, [key]: { id, links: all } } })
  return old ? 'updated' : 'created'
}

/** The text an event may carry a link in, and the number it belongs to. */
function target(event: string, p: z.infer<typeof Webhook>): { number: number; text: string } | undefined {
  const action = p.action ?? ''
  if (event === 'issues' && ['opened', 'edited'].includes(action) && p.issue) return { number: p.issue.number, text: p.issue.body ?? '' }
  if (event === 'pull_request' && ['opened', 'edited'].includes(action) && p.pull_request) return { number: p.pull_request.number, text: p.pull_request.body ?? '' }
  if (event === 'issue_comment' && ['created', 'edited'].includes(action) && p.issue) return { number: p.issue.number, text: p.comment?.body ?? '' }
  return undefined
}

async function webhook(req: Parameters<NonNullable<IntegrationApp['handle']>>[0], res: Parameters<NonNullable<IntegrationApp['handle']>>[1], ctx: AppContext): Promise<void> {
  const cfg = await ctx.config('github')
  const raw = await readRaw(req)
  if (!raw) return sendJson(res, 413, { error: 'too large' })
  if (!validSignature(cfg.webhookSecret ?? '', raw, header(req, 'x-hub-signature-256'))) return sendJson(res, 401, { error: 'bad signature' })
  const event = header(req, 'x-github-event')
  if (event === 'ping') return sendJson(res, 200, { ok: true })
  let json: unknown
  try {
    json = JSON.parse(raw.toString('utf8') || '{}')
  } catch {
    return sendJson(res, 400, { error: 'not JSON' })
  }
  const parsed = Webhook.safeParse(json)
  if (!parsed.success) return sendJson(res, 400, { error: 'unreadable payload' })
  const p = parsed.data
  const t = target(event, p)
  if (!t || !p.repository || !p.installation || p.sender?.type === 'Bot' || t.text.includes(MARKER)) return sendJson(res, 200, { ignored: true })
  const links = findLinks(t.text, ctx.publicBase)
  if (links.length === 0) return sendJson(res, 200, { ignored: true })
  try {
    return sendJson(res, 200, { result: await postPreview(ctx, cfg, p.repository.full_name, t.number, p.installation.id, links) })
  } catch (err) {
    ctx.log('github', `preview failed: ${(err as Error).message}`)
    return sendJson(res, 502, { error: 'could not post the preview' })
  }
}

export const githubApp: IntegrationApp = {
  id: 'github',
  title: 'GitHub',
  description: 'Paste a FormRec link in an issue or pull request and a comment shows its animated preview, chapters and summary.',
  folder: 'apps/github',
  fields: [
    { key: 'appId', label: 'App ID', required: true, help: 'From the GitHub App page after the manifest flow.' },
    { key: 'privateKey', label: 'Private key (PEM)', secret: true, multiline: true, required: true },
    { key: 'webhookSecret', label: 'Webhook secret', secret: true, required: true },
    { key: 'apiBase', label: 'API address', help: 'Leave empty for GitHub.com; a GitHub Enterprise Server address ends in /api/v3.' },
  ],
  async handle(req, res, parts, url, ctx) {
    if (parts[0] === 'registered' && parts.length === 1 && req.method === 'GET') {
      const code = /^[A-Za-z0-9]{1,64}$/.exec(url.searchParams.get('code') ?? '')?.[0]
      const text = code
        ? `GitHub created the app. Within one hour run:\ncurl -X POST ${GITHUB_API}/app-manifests/${code}/conversions\nand put id, pem and webhook_secret in FormRec, Settings, Apps, GitHub.\n`
        : 'Register the app from apps/github/register.html first.\n'
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(text)
      return true
    }
    if (parts[0] !== 'webhook' || parts.length !== 1) return false
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'POST only' })
      return true
    }
    await webhook(req, res, ctx)
    return true
  },
}

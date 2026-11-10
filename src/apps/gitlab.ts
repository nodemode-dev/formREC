/**
 * The GitLab app's server half (apps/gitlab/INSTALL.md). Route, under /apps/gitlab/:
 * - POST webhook: a project webhook for comments (X-Gitlab-Event "Note Hook"), issues ("Issue Hook") and merge
 *   requests ("Merge Request Hook"). X-Gitlab-Token must equal the secret token saved here. A FormRec share link in
 *   the text gets one note of this app's (created once, updated after through the Notes API, PRIVATE-TOKEN auth).
 * GitLab renders a link to a video file inline in Markdown, so a share that plays without a gate (the context gives a
 * videoUrl) is posted as ![title](MP4 URL); otherwise the animated GIF; then the chapters as timestamped links. A share
 * that hides previews gets only its link. Notes API: docs.gitlab.com/api/notes.
 */
import { z } from 'zod'
import { apiBase, CALL_TIMEOUT_MS, canonical, findLinks, header, lookupAll, previewMarkdown, readRaw, safeEqual, sendJson } from './dev-common.js'
import type { AppContext, IntegrationApp } from './types.js'

export const GITLAB_API = 'https://gitlab.com/api/v4'
export const MARKER = '<!-- formrec-preview -->'

const Hook = z.object({
  object_kind: z.string().optional(),
  project: z.object({ id: z.number().int() }).optional(),
  user: z.object({ username: z.string().optional() }).optional(),
  object_attributes: z
    .object({ note: z.string().nullable().optional(), noteable_type: z.string().optional(), iid: z.number().int().optional(), description: z.string().nullable().optional(), action: z.string().optional() })
    .optional(),
  issue: z.object({ iid: z.number().int() }).optional(),
  merge_request: z.object({ iid: z.number().int() }).optional(),
})

const Notes = z.object({ notes: z.record(z.string(), z.object({ id: z.number(), links: z.array(z.string()) })) })

type Kind = 'issues' | 'merge_requests'

function target(event: string, p: z.infer<typeof Hook>): { kind: Kind; iid: number; text: string } | undefined {
  const a = p.object_attributes
  if (!a) return undefined
  if (event === 'Note Hook' && a.note) {
    if (a.noteable_type === 'Issue' && p.issue) return { kind: 'issues', iid: p.issue.iid, text: a.note }
    if (a.noteable_type === 'MergeRequest' && p.merge_request) return { kind: 'merge_requests', iid: p.merge_request.iid, text: a.note }
  }
  if (event === 'Issue Hook' && a.iid !== undefined) return { kind: 'issues', iid: a.iid, text: a.description ?? '' }
  if (event === 'Merge Request Hook' && a.iid !== undefined) return { kind: 'merge_requests', iid: a.iid, text: a.description ?? '' }
  return undefined
}

async function call(ctx: AppContext, method: string, url: string, token: string, body: unknown): Promise<Response> {
  return ctx.fetch(url, {
    method,
    headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
}

async function postNote(ctx: AppContext, cfg: Record<string, string>, project: number, kind: Kind, iid: number, links: string[]): Promise<string> {
  const base = apiBase(cfg.apiBase, GITLAB_API)
  const key = `${project}/${kind}/${iid}`
  const state = (await ctx.readState('gitlab', 'notes', Notes)) ?? { notes: {} }
  const old = state.notes[key]
  const all = [...new Set([...(old?.links ?? []), ...links.map((l) => canonical(l, ctx.publicBase))])].slice(-5)
  if (old && all.length === old.links.length) return 'unchanged'
  const infos = await lookupAll(all, (l) => ctx.lookup(l))
  if (infos.length === 0) return 'no shares'
  const body = [MARKER, ...infos.map((i) => previewMarkdown(i, 'video'))].join('\n\n')
  const token = cfg.accessToken ?? ''
  const root = `${base}/projects/${project}/${kind}/${iid}/notes`
  let id = old?.id
  if (id !== undefined) {
    const res = await call(ctx, 'PUT', `${root}/${id}`, token, { body })
    if (res.status === 404) id = undefined
    else if (!res.ok) throw new Error(`update note: HTTP ${res.status}`)
  }
  if (id === undefined) {
    const res = await call(ctx, 'POST', root, token, { body })
    if (res.status !== 201) throw new Error(`create note: HTTP ${res.status}`)
    id = z.object({ id: z.number() }).parse(await res.json()).id
  }
  await ctx.writeState('gitlab', 'notes', Notes, { notes: { ...state.notes, [key]: { id, links: all } } })
  return old ? 'updated' : 'created'
}

export const gitlabApp: IntegrationApp = {
  id: 'gitlab',
  title: 'GitLab',
  description: 'Paste a FormRec link in an issue or merge request and a note plays the recording inline.',
  folder: 'apps/gitlab',
  fields: [
    { key: 'webhookToken', label: 'Webhook secret token', secret: true, required: true, help: 'The same value as the webhook\'s Secret token in the project.' },
    { key: 'accessToken', label: 'Access token', secret: true, required: true, help: 'A project or personal access token with the api scope.' },
    { key: 'apiBase', label: 'API address', help: 'Leave empty for gitlab.com; a self-managed GitLab is https://<host>/api/v4.' },
  ],
  async handle(req, res, parts, _url, ctx) {
    if (parts[0] !== 'webhook' || parts.length !== 1) return false
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'POST only' })
      return true
    }
    const cfg = await ctx.config('gitlab')
    const secret = cfg.webhookToken ?? ''
    if (secret === '' || !safeEqual(secret, header(req, 'x-gitlab-token'))) {
      sendJson(res, 401, { error: 'bad token' })
      return true
    }
    const raw = await readRaw(req)
    if (!raw) {
      sendJson(res, 413, { error: 'too large' })
      return true
    }
    let json: unknown
    try {
      json = JSON.parse(raw.toString('utf8') || '{}')
    } catch {
      sendJson(res, 400, { error: 'not JSON' })
      return true
    }
    const parsed = Hook.safeParse(json)
    if (!parsed.success) {
      sendJson(res, 400, { error: 'unreadable payload' })
      return true
    }
    const t = target(header(req, 'x-gitlab-event'), parsed.data)
    const links = t && !t.text.includes(MARKER) ? findLinks(t.text, ctx.publicBase) : []
    if (!t || !parsed.data.project || links.length === 0) {
      sendJson(res, 200, { ignored: true })
      return true
    }
    try {
      sendJson(res, 200, { result: await postNote(ctx, cfg, parsed.data.project.id, t.kind, t.iid, links) })
    } catch (err) {
      ctx.log('gitlab', `preview failed: ${(err as Error).message}`)
      sendJson(res, 502, { error: 'could not post the note' })
    }
    return true
  },
}

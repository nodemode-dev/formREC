/**
 * Publishing a picture guide (guide.ts) to form.md and to Confluence, with the connections the person set up in
 * Settings, Integrations. Pictures are uploaded first, then the page is written with them in order.
 *
 * form.md (its REST API, the same token as a recording's page): the page is made once and kept in
 * <data>/documents/guide-pages.json, so publishing again replaces its body.
 *   POST  /api/pages                  { workspace_id, parent_id?, title, kind: "doc" }
 *   PATCH /api/pages/{id}             { title }
 *   POST  /api/files                  multipart purpose=attachment, workspace_id, page_id, name, file  -> { file: { id } }
 *   PUT   /api/pages/{id}/markdown    { markdown, mode: "replace" }; a picture is `![alt](f:<file id>)`
 * Confluence Cloud (REST API v1, storage format): a new page each time, as the recording pages are.
 *   POST /wiki/rest/api/content                                  the page
 *   POST /wiki/rest/api/content/{id}/child/attachment            multipart `file`, header X-Atlassian-Token: nocheck
 *   PUT  /wiki/rest/api/content/{id}                             the body with <ac:image><ri:attachment ri:filename=.../></ac:image>
 */
import { openAsBlob } from 'node:fs'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'
import { service, type Connections } from '../integrations/connections.js'
import { FILE_ID } from '../integrations/formmd-video.js'
import { OutgoingError, send, sendOk } from '../integrations/outgoing.js'
import { esc, plainLine, renderMarkdown, type Guide, type GuideStep } from './guide.js'

const PagesSchema = z.object({
  guides: z.record(z.string(), z.object({
    formmd: z.object({ pageId: z.string(), workspaceId: z.string(), address: z.string(), at: z.string() }).optional(),
    confluence: z.object({ id: z.string(), url: z.string(), at: z.string() }).optional(),
  })),
})
type Pages = z.infer<typeof PagesSchema>

async function readPages(dataDir: string): Promise<Pages> {
  return (await readFeatureJson(dataDir, 'documents', 'guide-pages', PagesSchema).catch(() => undefined)) ?? { guides: {} }
}

async function remember(dataDir: string, id: string, change: Pages['guides'][string]): Promise<void> {
  const pages = await readPages(dataDir)
  await writeFeatureJson(dataDir, 'documents', 'guide-pages', PagesSchema, { guides: { ...pages.guides, [id]: { ...pages.guides[id], ...change } } })
}

export interface GuidePublished {
  service: 'formmd' | 'confluence'
  id: string
  url: string
  /** The page was made by an earlier publish and its body replaced (form.md). */
  updated: boolean
  steps: number
  hidden: number
}

// --- form.md ---

export function formmdGuideMarkdown(g: Guide, fileIds: ReadonlyMap<number, string>): string {
  return renderMarkdown(g, { image: (s: GuideStep) => `f:${fileIds.get(s.n) ?? ''}`, text: (t) => plainLine(t) })
}

export async function publishGuideToFormmd(dataDir: string, c: Connections, g: Guide, now = new Date()): Promise<GuidePublished> {
  const cfg = service(c, 'formmd')
  if (!cfg) throw new OutgoingError('form.md is not connected: add its address, a personal API token and the workspace in Settings, Integrations')
  const base = cfg.address.replace(/\/+$/, '')
  const headers = { Authorization: `Bearer ${cfg.token}`, Accept: 'application/json' }
  const call = (method: 'POST' | 'PUT' | 'PATCH', path: string, json: unknown) => sendOk('form.md', { url: `${base}${path}`, method, headers, lan: true, json })
  const title = g.title.slice(0, 300)
  const kept = (await readPages(dataDir)).guides[g.recordingId]?.formmd
  let pageId = kept && kept.address === cfg.address && kept.workspaceId === cfg.workspaceId ? kept.pageId : undefined
  let updated = false
  if (pageId) {
    const patched = await send({ url: `${base}/api/pages/${pageId}`, method: 'PATCH', headers, lan: true, json: { title } })
    // 404: deleted for good. 409: in the trash, where form.md refuses edits; either way a new page is made.
    if (patched.status === 404 || patched.status === 409) pageId = undefined
    else if (!patched.ok) throw new OutgoingError(`form.md answered ${patched.status} for the page`, patched.status, patched.status >= 500)
    else updated = true
  }
  if (!pageId) {
    const made = await call('POST', '/api/pages', { workspace_id: cfg.workspaceId, ...(cfg.parentPageId ? { parent_id: cfg.parentPageId } : {}), title, kind: 'doc' })
    pageId = (made.json as { page?: { id?: unknown } } | undefined)?.page?.id as string | undefined
    if (typeof pageId !== 'string' || !pageId) throw new OutgoingError('form.md did not return the new page')
    await remember(dataDir, g.recordingId, { formmd: { pageId, workspaceId: cfg.workspaceId, address: cfg.address, at: now.toISOString() } })
  }
  const url = `${cfg.address}/p/${pageId}`
  const ids = new Map<number, string>()
  try {
  for (const s of g.steps) {
    const form = new FormData()
    form.append('purpose', 'attachment')
    form.append('workspace_id', cfg.workspaceId)
    form.append('page_id', pageId)
    form.append('name', s.name)
    form.append('file', await openAsBlob(s.file, { type: s.mime }), s.name)
    const reply = await send({ url: `${base}/api/files`, method: 'POST', headers, form, lan: true, timeoutMs: 5 * 60_000 })
    if (!reply.ok) {
      const said = (reply.json as { error?: { message?: unknown } } | undefined)?.error?.message
      throw new OutgoingError(`form.md refused the picture for step ${s.n} (${typeof said === 'string' ? said : `answered ${reply.status}`})`, reply.status, reply.status >= 500)
    }
    const id = (reply.json as { file?: { id?: unknown } } | undefined)?.file?.id
    if (typeof id !== 'string' || !FILE_ID.test(id)) throw new OutgoingError(`form.md did not return a usable file for step ${s.n}`)
    ids.set(s.n, id)
  }
  await call('PUT', `/api/pages/${pageId}/markdown`, { markdown: formmdGuideMarkdown(g, ids), mode: 'replace' })
  } catch (error) {
    throw unfinished(error, `the form.md page ${pageId} (${url}) was left ${updated ? 'with its earlier body' : 'empty'}; publish again to finish it`)
  }
  await remember(dataDir, g.recordingId, { formmd: { pageId, workspaceId: cfg.workspaceId, address: cfg.address, at: now.toISOString() } })
  return { service: 'formmd', id: pageId, url, updated, steps: g.steps.length, hidden: g.hidden }
}

/** The error that stopped a publish, with what it left behind said plainly (same status, so callers still retry or not). */
function unfinished(error: unknown, left: string): Error {
  if (!(error instanceof OutgoingError)) return new OutgoingError(`${(error as Error).message}; ${left}`)
  return new OutgoingError(`${error.message}; ${left}`, error.status, error.retryable)
}

// --- Confluence ---

const paragraphs = (t: string): string[] => t.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)

/** The guide in Confluence's storage format; each picture is an attachment of the page, shown with ac:image. */
export function confluenceGuideBody(g: Guide): string {
  const parts: string[] = []
  for (const p of paragraphs(g.intro)) parts.push(`<p>${esc(p)}</p>`)
  for (const s of g.steps) {
    parts.push(
      `<h2>${s.n}. ${esc(s.title || `Step ${s.n}`)}</h2>`,
      `<p><ac:image ac:alt="${esc(`Step ${s.n}: ${s.title}`)}" ac:width="${Math.min(g.picture.width, 900)}"><ri:attachment ri:filename="${esc(s.name)}" /></ac:image></p>`,
      ...paragraphs(s.text).map((p) => `<p>${esc(p.replace(/\n/g, ' '))}</p>`),
    )
  }
  if (g.end) {
    parts.push(`<h2>${esc(g.end.title)}</h2>`, ...paragraphs(g.end.text).map((p) => `<p>${esc(p)}</p>`))
    if (g.end.cta && /^https?:\/\//i.test(g.end.cta.url)) parts.push(`<p><a href="${esc(g.end.cta.url)}">${esc(g.end.cta.label)}</a></p>`)
  }
  return parts.join('\n')
}

export async function publishGuideToConfluence(dataDir: string, c: Connections, g: Guide, now = new Date()): Promise<GuidePublished> {
  const conf = service(c, 'confluence')
  if (!conf) throw new OutgoingError('Confluence is not connected: add the site, email, API token and space in Settings, Integrations')
  const site = conf.site.replace(/\/+$/, '')
  const auth = { Authorization: `Basic ${Buffer.from(`${conf.email}:${conf.token}`).toString('base64')}`, Accept: 'application/json' }
  const title = g.title.slice(0, 255)
  const made = await sendOk('Confluence', {
    url: `${site}/wiki/rest/api/content`,
    headers: auth,
    json: {
      type: 'page', title, space: { key: conf.spaceKey }, ...(conf.parentId ? { ancestors: [{ id: conf.parentId }] } : {}),
      body: { storage: { value: '<p>Adding the pictures.</p>', representation: 'storage' } },
    },
  })
  const j = made.json as { id?: string; version?: { number?: number }; _links?: { webui?: string; base?: string } } | undefined
  if (!j?.id) throw new OutgoingError('Confluence did not return the new page')
  try {
    for (const s of g.steps) {
      const form = new FormData()
      form.append('file', await openAsBlob(s.file, { type: s.mime }), s.name)
      form.append('minorEdit', 'true')
      await sendOk('Confluence', { url: `${site}/wiki/rest/api/content/${j.id}/child/attachment`, method: 'POST', headers: { ...auth, 'X-Atlassian-Token': 'nocheck' }, form, timeoutMs: 5 * 60_000 })
    }
    await sendOk('Confluence', {
      url: `${site}/wiki/rest/api/content/${j.id}`,
      method: 'PUT',
      headers: auth,
      json: { id: j.id, type: 'page', title, version: { number: (j.version?.number ?? 1) + 1 }, body: { storage: { value: confluenceGuideBody(g), representation: 'storage' } } },
    })
  } catch (error) {
    throw unfinished(error, `the Confluence page ${j.id} "${title}" was left unfinished (it says "Adding the pictures."); delete it, publishing again makes a new page`)
  }
  const url = `${j._links?.base ?? `${site}/wiki`}${j._links?.webui ?? `/pages/${j.id}`}`
  await remember(dataDir, g.recordingId, { confluence: { id: j.id, url, at: now.toISOString() } })
  return { service: 'confluence', id: j.id, url, updated: false, steps: g.steps.length, hidden: g.hidden }
}

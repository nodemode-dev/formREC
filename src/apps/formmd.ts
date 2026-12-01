/**
 * form.md (Loom R4-76): the server half of FormRec's form.md connection, answering /apps/formmd/...
 * on the public server. form.md needs nothing from FormRec to show a link: a link on its own line in a form.md page is
 * a bookmark card, and form.md's own unfurler (GET /api/unfurl, internal/unfurl) fetches the share page and reads its
 * Open Graph tags (og:title, og:description, og:image, og:site_name), but only from a public address (it refuses
 * loopback and private addresses unless its FORMMD_FETCH_PRIVATE is 1). These two routes let a person or an agent see
 * and reuse what a share would put on a form.md page without publishing it from FormRec:
 *
 *   GET /apps/formmd/card?url=<share-link>       {"url","kind":"page","title","description","site","image","embedUrl"}
 *                                                 the card form.md draws, the same words as the share page's tags
 *   GET /apps/formmd/markdown?url=<share-link>   text/markdown: the body "Publish to form.md" writes (link on its own
 *                                                 line, summary, chapters as timestamped links), for form.md's import
 *                                                 or an agent that writes it with PUT /api/pages/{id}/markdown
 *
 * Both answer only for a share link of this server and show only what the share's privacy allows: a protected share
 * whose previews are hidden gets the generic title and no summary, chapters or picture, like its Open Graph tags.
 * Publishing itself (the address, the personal API token, the workspace) is Settings, Integrations, form.md.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { formmdMarkdown } from '../features/integrations/formmd.js'
import type { Subject } from '../features/integrations/subject.js'
import type { AppContext, AppShareInfo, IntegrationApp } from './types.js'

const GENERIC_TITLE = 'A FormREC recording'

function cors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Cache-Control', 'no-store')
}

function reply(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8` }).end(body)
}

export function cardOf(info: AppShareInfo) {
  return {
    url: info.url,
    kind: 'page',
    title: info.preview ? info.title : GENERIC_TITLE,
    description: info.preview ? info.summary : '',
    site: 'FormREC',
    ...(info.preview && info.posterUrl ? { image: info.posterUrl } : {}),
    embedUrl: info.embedUrl,
  }
}

function subjectOf(info: AppShareInfo): Subject {
  return {
    id: info.shareId,
    title: info.preview ? info.title : GENERIC_TITLE,
    summary: info.preview ? info.summary : '',
    link: info.url,
    local: false,
    durationMs: info.preview ? info.durationMs : 0,
    createdAt: info.createdAt,
    chapters: info.preview ? (info.chapters ?? []).map((c) => ({ title: c.title, startMs: c.atMs })) : [],
    ai: { issues: {} },
  }
}

async function answer(req: IncomingMessage, res: ServerResponse, route: 'card' | 'markdown', url: URL, ctx: AppContext): Promise<void> {
  cors(res)
  if (req.method !== 'GET') return reply(res, 405, 'application/json', JSON.stringify({ error: 'method not allowed' }))
  const link = url.searchParams.get('url') ?? ''
  const info = link.length <= 2000 ? await ctx.lookup(link) : undefined
  if (!info) return reply(res, 404, 'application/json', JSON.stringify({ error: 'not a share link of this server' }))
  if (route === 'card') return reply(res, 200, 'application/json', JSON.stringify(cardOf(info)))
  reply(res, 200, 'text/markdown', formmdMarkdown(subjectOf(info)))
}

export const formmdApp: IntegrationApp = {
  id: 'formmd',
  title: 'form.md',
  description: 'A recording becomes a page in form.md (the Form family workspace): the share link as a bookmark card, the summary, chapters and tasks. This half serves the card and the page text for a share link.',
  folder: 'apps/formmd',
  fields: [],
  async handle(req, res, parts, url, ctx) {
    const [route] = parts
    if (parts.length !== 1 || (route !== 'card' && route !== 'markdown')) return false
    await answer(req, res, route, url, ctx)
    return true
  },
}

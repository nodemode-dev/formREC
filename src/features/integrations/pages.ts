/**
 * A recording as a page for a wiki: Markdown (Notion, Confluence, GitHub, Obsidian import it) or HTML, with the
 * title, the link (embed it by pasting it on its own line: Notion, Trello and Medium turn a link with oEmbed or Open
 * Graph into a player, see docs/integrations.md), the poster, the summary and the chapters; and publishing it through
 * the Notion API (a child page of the page the person shared with their integration) or the Confluence Cloud REST API
 * (a page in a space, storage format), with the token the person entered.
 */
import type { Connections } from './connections.js'
import { service } from './connections.js'
import { OutgoingError, sendOk } from './outgoing.js'
import type { Subject } from './subject.js'
import { clock } from './subject.js'

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const md = (t: string) => t.replace(/([\\`*_[\]#<>])/g, '\\$1')

export function pageMarkdown(s: Subject): string {
  const lines = [`# ${md(s.title)}`, '', s.link, '']
  if (s.poster) lines.push(`[![${md(s.title)}](${s.poster})](${s.link})`, '')
  lines.push(`Length ${clock(s.durationMs)}. Recorded ${s.createdAt.slice(0, 10)}.`, '')
  if (s.summary) lines.push('## Summary', '', md(s.summary), '')
  if (s.chapters.length > 0) lines.push('## Chapters', '', ...s.chapters.map((c) => `- ${clock(c.startMs)} ${md(c.title)}`), '')
  return `${lines.join('\n').trim()}\n`
}

/** The body only (no <html>), so it can go into a wiki's editor or a page FormRec does not control. */
export function pageHtmlBody(s: Subject): string {
  const parts = [`<h1>${esc(s.title)}</h1>`, `<p><a href="${esc(s.link)}">${esc(s.link)}</a></p>`]
  if (s.poster) parts.push(`<p><a href="${esc(s.link)}"><img src="${esc(s.poster)}" alt="${esc(s.title)}" width="640" height="360"></a></p>`)
  parts.push(`<p>Length ${clock(s.durationMs)}. Recorded ${esc(s.createdAt.slice(0, 10))}.</p>`)
  if (s.summary) parts.push('<h2>Summary</h2>', ...s.summary.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`))
  if (s.chapters.length > 0) parts.push('<h2>Chapters</h2>', `<ul>${s.chapters.map((c) => `<li>${clock(c.startMs)} ${esc(c.title)}</li>`).join('')}</ul>`)
  return parts.join('\n')
}

export function pageHtml(s: Subject): string {
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${esc(s.title)}</title></head><body>\n${pageHtmlBody(s)}\n</body></html>\n`
}

function rich(text: string, link?: string) {
  return [{ type: 'text', text: { content: text.slice(0, 2000), ...(link ? { link: { url: link } } : {}) } }]
}

/**
 * The address Notion's embed block should load: a share's page (/v/<id>) is a full page with its own chrome, its player
 * is /e/<id> (frame-ancestors open), so the page plays inline. Any other link is embedded as it is.
 */
export function embedLink(link: string): string {
  try {
    const u = new URL(link)
    const m = /^\/v\/([A-Za-z0-9_-]{22})\/?$/.exec(u.pathname)
    if (m && (u.protocol === 'https:' || u.protocol === 'http:')) return `${u.origin}/e/${m[1]}${u.search}`
  } catch {
    // not a URL: embedded as given
  }
  return link
}

export function notionBlocks(s: Subject): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [{ object: 'block', type: 'embed', embed: { url: embedLink(s.link) } }]
  blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rich(s.link, s.link) } })
  if (s.poster) blocks.push({ object: 'block', type: 'image', image: { type: 'external', external: { url: s.poster } } })
  if (s.summary) {
    blocks.push({ object: 'block', type: 'heading_2', heading_2: { rich_text: rich('Summary') } })
    for (const p of s.summary.split(/\n{2,}/).slice(0, 40)) blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rich(p) } })
  }
  if (s.chapters.length > 0) {
    blocks.push({ object: 'block', type: 'heading_2', heading_2: { rich_text: rich('Chapters') } })
    for (const c of s.chapters.slice(0, 50)) blocks.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rich(`${clock(c.startMs)} ${c.title}`) } })
  }
  return blocks.slice(0, 100)
}

export interface Published {
  service: 'notion' | 'confluence'
  id: string
  url: string
}

export async function publishPage(c: Connections, which: 'notion' | 'confluence', s: Subject): Promise<Published> {
  if (which === 'notion') {
    const notion = service(c, 'notion')
    if (!notion) throw new OutgoingError('Notion is not connected: add an integration token and the parent page in Settings, Integrations')
    const reply = await sendOk('Notion', {
      url: `${(notion.apiBase ?? 'https://api.notion.com').replace(/\/+$/, '')}/v1/pages`,
      headers: { Authorization: `Bearer ${notion.token}`, 'Notion-Version': '2022-06-28' },
      json: { parent: { page_id: notion.parentPageId }, properties: { title: { title: rich(s.title) } }, children: notionBlocks(s) },
    })
    const j = reply.json as { id?: string; url?: string }
    if (!j?.url) throw new OutgoingError('Notion did not return the new page')
    return { service: 'notion', id: j.id ?? '', url: j.url }
  }
  const conf = service(c, 'confluence')
  if (!conf) throw new OutgoingError('Confluence is not connected: add the site, email, API token and space in Settings, Integrations')
  const site = conf.site.replace(/\/+$/, '')
  const reply = await sendOk('Confluence', {
    url: `${site}/wiki/rest/api/content`,
    headers: { Authorization: `Basic ${Buffer.from(`${conf.email}:${conf.token}`).toString('base64')}`, Accept: 'application/json' },
    json: {
      type: 'page',
      title: s.title.slice(0, 255),
      space: { key: conf.spaceKey },
      ...(conf.parentId ? { ancestors: [{ id: conf.parentId }] } : {}),
      body: { storage: { value: pageHtmlBody(s).replace(/<img ([^>]*)>/g, '<img $1 />'), representation: 'storage' } },
    },
  })
  const j = reply.json as { id?: string; _links?: { webui?: string; base?: string } }
  if (!j?.id) throw new OutgoingError('Confluence did not return the new page')
  return { service: 'confluence', id: j.id, url: `${j._links?.base ?? `${site}/wiki`}${j._links?.webui ?? `/pages/${j.id}`}` }
}

/**
 * form.md (the Form family's workspace: pages, databases, realtime editing for people and agents) as the place a
 * recording is published to. FormRec calls form.md's REST API (its /api/docs lists every route) with the personal
 * API token the person made in form.md (Account settings, API tokens; "Authorization: Bearer fmd_..."):
 *
 *   GET   /api/me                       who the token is, and the workspaces it may use (listed in Settings)
 *   GET   /api/pages/{id}               a page, to check the optional parent page and to find the page again
 *   POST  /api/pages                    { workspace_id, parent_id?, title, kind: "doc" } makes the page
 *   PATCH /api/pages/{id}               { title } keeps the title in step with the recording
 *   PUT   /api/pages/{id}/markdown      { markdown, mode: "replace" } writes the body (204)
 *
 * The page opens at <address>/p/<id> (form.md's /.well-known/form-family.json says so in `open`). The body starts with
 * the share link alone on a line: form.md turns a link on its own line into a bookmark card, and the editor fills the
 * card (title, description, picture) from the link's Open Graph tags through form.md's own unfurler, which only reaches
 * public addresses. Chapters are links into the share page at their time (?t=), tasks a task list, and, when the person
 * chose, the transcript. Publishing again replaces the body of the same page: the page id is kept in the recording's
 * own folder (formmd.json), with the address and workspace it belongs to; a page the person deleted is made again.
 */
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { readSidecar, writeSidecar } from '../store.js'
import { timeParam } from '../share/model.js'
import { readTranscript } from '../transcripts/store.js'
import type { Connections, ServiceConfig } from './connections.js'
import { service } from './connections.js'
import { OutgoingError, send, sendOk } from './outgoing.js'
import type { Subject } from './subject.js'
import { clock } from './subject.js'

type Formmd = ServiceConfig<'formmd'>

export const FORMMD_SIDECAR = 'formmd'
const MAX_TRANSCRIPT_LINES = 3000
const MAX_BODY = 1_500_000

const PublishedSchema = z.object({ formmd: z.literal(1), pageId: z.string(), workspaceId: z.string(), address: z.string(), at: z.string() })

/**
 * One line of ordinary text for a link, a task or a transcript segment. form.md's Markdown reader keeps a backslash
 * and an entity as typed (tested against the real server: `\*` stays `\*`, `&lt;` stays `&lt;`), so nothing is escaped;
 * what would change the structure is taken out instead: line breaks, a leading heading, list or quote marker, emphasis
 * stars and backticks (a star splits a link's text), and square brackets (they end it). `<` and `&` stay: form.md
 * shows them as typed.
 */
export function plain(t: string): string {
  return t.replace(/\s+/g, ' ').trim().replace(/^(?:[#>+*-]+|\d+[.)])\s+/, '').replace(/[*`]/g, '').replace(/\[/g, '(').replace(/\]/g, ')')
}

/** A share link at a moment: the t= the share page reads, set on the link as it is (other parameters stay). */
export function linkAt(link: string, ms: number): string {
  try {
    const u = new URL(link)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return link
    if (u.hash.startsWith('#/')) return link
    u.searchParams.set('t', timeParam(ms))
    return u.toString()
  } catch {
    return link
  }
}

export interface MarkdownOptions {
  /** The transcript's segments to put at the end; none when the person did not choose it. */
  transcript?: { startMs: number; text: string }[]
}

/**
 * The page body. The first block is the share link alone on a line, as `<link>`: the form form.md itself writes a
 * bookmark card in, so it reads back as the same card.
 */
export function formmdMarkdown(s: Subject, opts: MarkdownOptions = {}): string {
  const lines = [`<${s.link}>`, '', `Length ${clock(s.durationMs)}. Recorded ${s.createdAt.slice(0, 10)}.`, '']
  if (s.summary) lines.push('## Summary', '', ...s.summary.split(/\n{2,}/).map((p) => `${p.trim()}\n`))
  if (s.chapters.length > 0) lines.push('## Chapters', '', ...s.chapters.map((c) => `- [${clock(c.startMs)} ${plain(c.title)}](${linkAt(s.link, c.startMs)})`), '')
  const tasks = s.tasks ?? []
  if (tasks.length > 0) {
    lines.push('## Tasks', '')
    for (const t of tasks) lines.push(`- [${t.done ? 'x' : ' '}] ${t.atMs === undefined ? '' : `[${clock(t.atMs)}](${linkAt(s.link, t.atMs)}) `}${plain(t.text)}`)
    lines.push('')
  }
  if (opts.transcript && opts.transcript.length > 0) {
    lines.push('## Transcript', '')
    for (const seg of opts.transcript.slice(0, MAX_TRANSCRIPT_LINES)) lines.push(`[${clock(seg.startMs)}](${linkAt(s.link, seg.startMs)}) ${plain(seg.text)}`, '')
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_BODY)}\n`
}

// --- the calls ---

function authed(cfg: Pick<Formmd, 'address' | 'token'>) {
  return { headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/json' }, lan: true as const, base: cfg.address.replace(/\/+$/, '') }
}

async function call(cfg: Pick<Formmd, 'address' | 'token'>, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, json?: unknown) {
  const { headers, lan, base } = authed(cfg)
  return sendOk('form.md', { url: `${base}${path}`, method, headers, lan, ...(json === undefined ? {} : { json }) })
}

export interface FormmdWorkspace { id: string; name: string; role: string }

/** Who the token is and which workspaces it may write to (GET /api/me), for Settings and the connection test. */
export async function formmdMe(cfg: Pick<Formmd, 'address' | 'token'>): Promise<{ user: string; workspaces: FormmdWorkspace[]; scope: string }> {
  const reply = await call(cfg, 'GET', '/api/me')
  const j = reply.json as { user?: { name?: string; email?: string }; workspaces?: { id?: unknown; name?: unknown; role?: unknown }[]; credential?: { scope?: string } } | undefined
  if (!j?.user) throw new OutgoingError('that address did not answer like form.md (no account in the reply to /api/me)')
  const workspaces = (j.workspaces ?? []).flatMap((w): FormmdWorkspace[] => typeof w.id === 'string' && typeof w.name === 'string' ? [{ id: w.id, name: w.name, role: typeof w.role === 'string' ? w.role : '' }] : [])
  return { user: j.user.name || j.user.email || 'the token owner', workspaces, scope: j.credential?.scope ?? '' }
}

/** The connection test: the token signs in, may write, and sees the chosen workspace and parent page. */
export async function testFormmd(cfg: Formmd): Promise<string> {
  const me = await formmdMe(cfg)
  if (me.scope === 'read') throw new OutgoingError('the token is read only: make a token that can write in form.md (Account settings, API tokens)')
  const ws = me.workspaces.find((w) => w.id === cfg.workspaceId)
  if (!ws) throw new OutgoingError('the token cannot see the chosen workspace: choose it again in Settings, Integrations')
  if (cfg.parentPageId) {
    const page = await send({ url: `${cfg.address}/api/pages/${cfg.parentPageId}`, ...authed(cfg) })
    if (page.status === 404) throw new OutgoingError('the parent page is not in form.md: clear it or paste another page link')
    if (!page.ok) throw new OutgoingError(`form.md answered ${page.status} for the parent page`)
  }
  return `signed in as ${me.user}; recordings go to ${ws.name}`
}

export interface FormmdPublished {
  service: 'formmd'
  id: string
  url: string
  /** The page was made by an earlier publish and its body replaced. */
  updated: boolean
  /** The share link only opens on this computer, so form.md cannot preview it. */
  local: boolean
}

async function previous(library: Library, id: string, cfg: Formmd): Promise<string | undefined> {
  const saved = await readSidecar(library, id, FORMMD_SIDECAR, PublishedSchema).catch(() => undefined)
  return saved && saved.address === cfg.address && saved.workspaceId === cfg.workspaceId ? saved.pageId : undefined
}

async function remember(library: Library, id: string, cfg: Formmd, pageId: string, now: Date): Promise<void> {
  await writeSidecar(library, id, FORMMD_SIDECAR, PublishedSchema, { formmd: 1, pageId, workspaceId: cfg.workspaceId, address: cfg.address, at: now.toISOString() })
}

/** The segments to publish when the person chose the transcript: the shown language, in order. */
export async function transcriptLines(library: Library, id: string): Promise<{ startMs: number; text: string }[]> {
  const t = await readTranscript(library, id).catch(() => undefined)
  return (t?.segments ?? []).filter((seg) => seg.text.trim()).map((seg) => ({ startMs: seg.startMs, text: seg.speaker ? `${seg.speaker}: ${seg.text}` : seg.text }))
}

/**
 * Publish a recording as a form.md page, or update the page an earlier publish made. `transcript` overrides the
 * connection's default for this call.
 */
export async function publishToFormmd(library: Library, c: Connections, s: Subject, opts: { transcript?: boolean; now?: Date } = {}): Promise<FormmdPublished> {
  const cfg = service(c, 'formmd')
  if (!cfg) throw new OutgoingError('form.md is not connected: add its address, a personal API token and the workspace in Settings, Integrations')
  const now = opts.now ?? new Date()
  const markdown = formmdMarkdown(s, { transcript: (opts.transcript ?? cfg.transcript) ? await transcriptLines(library, s.id) : undefined })
  const title = s.title.slice(0, 300)

  let pageId = await previous(library, s.id, cfg)
  let updated = false
  if (pageId) {
    const { headers, lan, base } = authed(cfg)
    const patched = await send({ url: `${base}/api/pages/${pageId}`, method: 'PATCH', headers, lan, json: { title } })
    // 404: deleted for good. 409: in the trash, where form.md refuses edits; either way a new page is made.
    if (patched.status === 404 || patched.status === 409) pageId = undefined
    else if (!patched.ok) throw new OutgoingError(`form.md answered ${patched.status} for the page`, patched.status, patched.status >= 500)
    else updated = true
  }
  if (!pageId) {
    const made = await call(cfg, 'POST', '/api/pages', { workspace_id: cfg.workspaceId, ...(cfg.parentPageId ? { parent_id: cfg.parentPageId } : {}), title, kind: 'doc' })
    pageId = (made.json as { page?: { id?: unknown } } | undefined)?.page?.id as string | undefined
    if (typeof pageId !== 'string' || !pageId) throw new OutgoingError('form.md did not return the new page')
    await remember(library, s.id, cfg, pageId, now)
  }
  await call(cfg, 'PUT', `/api/pages/${pageId}/markdown`, { markdown, mode: 'replace' })
  return { service: 'formmd', id: pageId, url: `${cfg.address}/p/${pageId}`, updated, local: s.local }
}

/** A page id from what a person pastes: the id itself, or a form.md page link (<address>/p/<id>). */
export function pageIdFrom(text: string): string | undefined {
  const t = text.trim()
  if (/^[a-z0-9]{10,40}$/.test(t)) return t
  const m = /\/p\/([a-z0-9]{10,40})(?:[/?#]|$)/.exec(t)
  return m?.[1]
}

/**
 * What every integration sends about a recording: its title, summary, link, poster and chapters, and the ai feature's
 * text when it exists. Other features' sidecars are read tolerantly, as plain JSON, never trusted to have a shape:
 *
 * - share.json (the share feature): the first http(s) string among `url`, `link`, `publicUrl`, `shareUrl` is the link,
 *   among `poster`, `posterUrl`, `image`, `thumbnail` the poster, among `gif`, `gifUrl` the animated preview.
 * - ai.json (the ai feature, src/features/ai/schema.ts AiFileSchema): `outputs.summary.text` for the message text,
 *   `outputs["issue-jira" | "issue-linear" | "issue-github"].text` for the issue body of each target (any of them when
 *   the target has none). `outputs.title` is a suggestion and is not used (applying it renames the recording).
 *   Strings are used as given (they are sent as text, never as HTML), capped in length.
 *
 * With no share link: <publicBase>/<id>/ when the person set where they host share pages, else the player on this
 * computer (#/f/<id>), which only opens here, and `local` says so.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { outgoingUrl } from './connections.js'

export interface Subject {
  id: string
  title: string
  summary: string
  link: string
  /** The link only opens on this computer (no share link and no public base). */
  local: boolean
  poster?: string
  gif?: string
  durationMs: number
  createdAt: string
  chapters: { title: string; startMs: number }[]
  /** The ai feature's tasks (outputs.tasks), when it made some: a line each, with the moment in the recording when it has one. */
  tasks?: { text: string; atMs?: number; done?: boolean }[]
  /** From the ai feature, when present. `bugReport` is the first issue text there is; `issues` has each target's own. */
  ai: { summary?: string; bugReport?: string; issues: Partial<Record<IssueTarget, string>> }
}

export type IssueTarget = 'jira' | 'linear' | 'github'
const ISSUE_TARGETS: readonly IssueTarget[] = ['jira', 'linear', 'github']

/** The ai feature's text for one kind: outputs.<kind>.text (ai.json as src/features/ai/schema.ts writes it). */
function aiText(ai: Record<string, unknown>, kind: string, max: number): string | undefined {
  const outputs = ai.outputs
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs)) return undefined
  const out = (outputs as Record<string, unknown>)[kind]
  if (!out || typeof out !== 'object') return undefined
  return text(out as Record<string, unknown>, ['text'], max)
}

/** The tasks the ai feature wrote: its timed items, else the lines of its text (bullets and numbers stripped). */
function aiTasks(ai: Record<string, unknown>): { text: string; atMs?: number; done?: boolean }[] {
  const outputs = ai.outputs
  const out = outputs && typeof outputs === 'object' && !Array.isArray(outputs) ? (outputs as Record<string, unknown>)['tasks'] : undefined
  if (!out || typeof out !== 'object') return []
  const { items, text: whole } = out as { items?: unknown; text?: unknown }
  if (Array.isArray(items) && items.length > 0) {
    return items.flatMap((item): { text: string; atMs?: number; done?: boolean }[] => {
      if (!item || typeof item !== 'object') return []
      const { text: line, atMs, done } = item as Record<string, unknown>
      if (typeof line !== 'string' || !line.trim()) return []
      return [{ text: line.trim().slice(0, 500), ...(typeof atMs === 'number' && atMs >= 0 ? { atMs } : {}), ...(done === true ? { done: true } : {}) }]
    }).slice(0, 100)
  }
  if (typeof whole !== 'string') return []
  return whole.split('\n').map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*(?:\[[ xX]\]\s*)?/, '').trim()).filter(Boolean).slice(0, 100).map((l) => ({ text: l.slice(0, 500) }))
}

/** The issue body for a target: that target's issue output, else any other issue output, else none. */
export function issueText(s: Subject, target?: IssueTarget): string | undefined {
  return (target ? s.ai.issues[target] : undefined) ?? s.ai.bugReport
}

async function sidecar(library: Library, id: string, name: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(path.join(library.folder(id), `${name}.json`), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function firstLink(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && /^https?:\/\//.test(v) && outgoingUrlOrLan(v)) return v
  }
  return undefined
}

/** A share link may be on this network (http to a LAN address is how a local share page is reached). */
function outgoingUrlOrLan(v: string): boolean {
  try {
    const u = new URL(v)
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password
  } catch {
    return false
  }
}

function text(obj: Record<string, unknown>, keys: string[], max: number): string | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, max)
  }
  return undefined
}

export interface SubjectOptions {
  publicBase?: string
  /** The running server's page, for example http://127.0.0.1:8770/ (no token). */
  playerBase?: string
}

export async function subjectOf(library: Library, rec: Recording, opts: SubjectOptions = {}): Promise<Subject> {
  const share = await sidecar(library, rec.id, 'share')
  const ai = await sidecar(library, rec.id, 'ai')
  // The share feature keeps a shareId; its links exist only while its listener runs (src/features/share/store.ts links).
  let shared = firstLink(share, ['url', 'link', 'publicUrl', 'shareUrl'])
  if (!shared && share && typeof (share as { shareId?: unknown }).shareId === 'string') {
    const { readListener } = await import('../share/store.js')
    const { shareLinks } = await import('../share/origin.js')
    const { ShareSchema } = await import('../share/model.js')
    const parsed = ShareSchema.safeParse(share)
    const listener = await readListener(library.dataDir).catch(() => undefined)
    if (parsed.success) shared = (await shareLinks(library, rec.id, parsed.data, listener))[0]
  }
  const base = opts.publicBase && outgoingUrl(opts.publicBase) ? opts.publicBase.replace(/\/+$/, '') : undefined
  const link = shared ?? (base ? `${base}/${rec.id}/` : `${(opts.playerBase ?? 'http://127.0.0.1:8770/').replace(/\/?$/, '/')}#/f/${rec.id}`)
  const poster = firstLink(share, ['poster', 'posterUrl', 'image', 'thumbnail']) ?? (base && !shared ? `${base}/${rec.id}/poster.png` : undefined)
  const aiSummary = aiText(ai, 'summary', 3000)
  const issues: Partial<Record<IssueTarget, string>> = {}
  for (const t of ISSUE_TARGETS) {
    const v = aiText(ai, `issue-${t}`, 20000)
    if (v) issues[t] = v
  }
  return {
    id: rec.id,
    // outputs.title is only a suggestion; the ai feature writes it into the recording when the person applies it.
    title: rec.title,
    summary: aiSummary ?? rec.summary,
    link,
    local: !shared && !base,
    poster,
    gif: firstLink(share, ['gif', 'gifUrl']),
    durationMs: rec.durationMs,
    createdAt: rec.createdAt,
    chapters: rec.chapters.map((c) => ({ title: c.title, startMs: c.startMs })),
    tasks: aiTasks(ai),
    ai: { summary: aiSummary, bugReport: ISSUE_TARGETS.map((t) => issues[t]).find(Boolean), issues },
  }
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

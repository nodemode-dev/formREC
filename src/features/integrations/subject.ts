/**
 * What every integration sends about a recording: its title, summary, link, poster and chapters, and the ai feature's
 * text when it exists. Other features' sidecars are read tolerantly, as plain JSON, never trusted to have a shape:
 *
 * - share.json (the share feature): the first http(s) string among `url`, `link`, `publicUrl`, `shareUrl` is the link,
 *   among `poster`, `posterUrl`, `image`, `thumbnail` the poster, among `gif`, `gifUrl` the animated preview.
 * - ai.json (the ai feature): `summary` (or `tldr`) for the message text, `bugReport` (or `bug`, `issue`) for issues,
 *   `title` for a better title. Strings are used as given (they are sent as text, never as HTML), capped in length.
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
  /** From the ai feature, when present. */
  ai: { summary?: string; bugReport?: string }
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
    const { links, readListener } = await import('../share/store.js')
    const { ShareSchema } = await import('../share/model.js')
    const parsed = ShareSchema.safeParse(share)
    const listener = await readListener(library.dataDir).catch(() => undefined)
    if (parsed.success) shared = links(parsed.data, listener)[0]
  }
  const base = opts.publicBase && outgoingUrl(opts.publicBase) ? opts.publicBase.replace(/\/+$/, '') : undefined
  const link = shared ?? (base ? `${base}/${rec.id}/` : `${(opts.playerBase ?? 'http://127.0.0.1:8770/').replace(/\/?$/, '/')}#/f/${rec.id}`)
  const poster = firstLink(share, ['poster', 'posterUrl', 'image', 'thumbnail']) ?? (base && !shared ? `${base}/${rec.id}/poster.png` : undefined)
  return {
    id: rec.id,
    title: text(ai, ['title'], 200) ?? rec.title,
    summary: text(ai, ['summary', 'tldr'], 3000) ?? rec.summary,
    link,
    local: !shared && !base,
    poster,
    gif: firstLink(share, ['gif', 'gifUrl']),
    durationMs: rec.durationMs,
    createdAt: rec.createdAt,
    chapters: rec.chapters.map((c) => ({ title: c.title, startMs: c.startMs })),
    ai: { summary: text(ai, ['summary', 'tldr'], 3000), bugReport: text(ai, ['bugReport', 'bug', 'issue'], 20000) },
  }
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

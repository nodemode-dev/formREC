/**
 * A recording's material: what every generator reads, whichever provider writes the result. The transcript comes from
 * the transcripts feature's transcripts.json when it is there (src/features/transcripts/schema.ts on its branch; read
 * here with a tolerant schema, so either segment shape works), and falls back to what the chapters say (the same text
 * as captions.vtt). Links come from the pages the chapters were on and from URLs in what was said.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import type { Frame } from './schema.js'
import { isKept, loadKeptRanges, type Span } from '../../studio/meta.js'
import { materialLines, type BugCode, type BugReport } from './bugreport.js'

export interface Segment { startMs: number; endMs: number; text: string; speaker?: string }
export interface Link { url: string; atMs: number }

export interface Material {
  rec: Recording
  segments: Segment[]
  /** Where the transcript came from. */
  transcript: 'transcripts' | 'chapters' | 'none'
  links: Link[]
  frames: Frame[]
  /** The player link on the running server, when known. */
  player?: string
  /** What the browser extension kept with a tab recording in Bug report mode (console, failed requests, device). */
  bug?: BugReport
  /** The report's stack frames and failing step mapped to the operator's codebase (bugcode.ts), when there is one. */
  bugCode?: BugCode
}

const Seg = z.object({
  startMs: z.number().optional(), endMs: z.number().optional(),
  start: z.number().optional(), end: z.number().optional(),
  text: z.string(), speaker: z.string().optional(),
})
const TranscriptFile = z.object({ segments: z.array(Seg).optional(), cues: z.array(Seg).optional() })

/** The transcript in transcripts.json, or undefined when there is none or it has no segments. */
export async function readTranscript(library: Library, id: string): Promise<Segment[] | undefined> {
  let raw: string
  try {
    raw = await readFile(path.join(library.folder(id), 'transcripts.json'), 'utf8')
  } catch {
    return undefined
  }
  const parsed = TranscriptFile.safeParse(JSON.parse(raw))
  if (!parsed.success) return undefined
  const list = parsed.data.segments ?? parsed.data.cues ?? []
  const out = list.map((s) => {
    const startMs = s.startMs ?? (s.start ?? 0) * 1000
    const endMs = s.endMs ?? (s.end !== undefined ? s.end * 1000 : startMs)
    return { startMs, endMs: Math.max(startMs, endMs), text: s.text.trim(), speaker: s.speaker }
  }).filter((s) => s.text !== '')
  return out.length > 0 ? out : undefined
}

export function chapterSegments(rec: Recording): Segment[] {
  return rec.chapters.filter((c) => c.say.trim() !== '').map((c) => ({ startMs: c.startMs, endMs: c.endMs, text: c.say.trim() }))
}

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/g

export function findLinks(rec: Recording, segments: readonly Segment[]): Link[] {
  const seen = new Map<string, number>()
  const add = (url: string, atMs: number): void => {
    const clean = url.replace(/[.,;:!?]+$/, '')
    try {
      const u = new URL(clean)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return
      if (!seen.has(u.toString())) seen.set(u.toString(), atMs)
    } catch {
      // not a URL
    }
  }
  for (const c of rec.chapters) if (c.pageUrl) add(c.pageUrl, c.startMs)
  for (const s of segments) for (const m of s.text.matchAll(URL_RE)) add(m[0], s.startMs)
  return [...seen].map(([url, atMs]) => ({ url, atMs })).sort((a, b) => a.atMs - b.atMs)
}

/**
 * The lines said in the recording's kept ranges (src/studio/meta.ts keptRanges): what was trimmed with Live Rewind is
 * in no summary, title, chapter or answer. A line counts as said where its middle is.
 */
export function keptSegments(segments: readonly Segment[], kept: readonly Span[]): Segment[] {
  return segments.filter((s) => isKept(kept, s.startMs, s.endMs))
}

export async function gather(library: Library, rec: Recording, frames: Frame[], player?: string): Promise<Material> {
  const kept = await loadKeptRanges(library, rec)
  const fromFile = await readTranscript(library, rec.id)
  const segments = keptSegments(fromFile ?? chapterSegments(rec), kept)
  return {
    rec, segments, frames, player,
    transcript: fromFile ? 'transcripts' : segments.length > 0 ? 'chapters' : 'none',
    links: findLinks(rec, segments),
  }
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** "1:02" or "1:02:03" back to ms; undefined when it is not a time. */
export function parseClock(text: string): number | undefined {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) return undefined
  return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000
}

/** The material as text for a model or an agent: metadata, chapters, frames, links, then the timed transcript. */
export function materialText(m: Material, maxChars = 60_000): string {
  const r = m.rec
  const lines = [
    `Recording: ${r.title}`,
    `Id: ${r.id}`,
    `Made: ${r.createdAt} by ${r.source === 'agent' ? 'an agent' : 'a person'}, ${r.mode} recording, ${clock(r.durationMs)} long`,
  ]
  if (m.player) lines.push(`Player link: ${m.player}`)
  const people = [...new Set((r.tracks ?? []).map((t) => t.person))]
  if (people.length > 0) lines.push(`People: ${people.join(', ')}`)
  if (r.summary) lines.push(`Summary given: ${r.summary}`)
  if (r.chapters.length > 0) {
    lines.push('', 'Chapters:')
    for (const c of r.chapters) {
      lines.push(`[${clock(c.startMs)}] ${c.title}${c.pageUrl ? ` (page: ${c.pageUrl})` : ''}${c.ui?.route ? ` (route: ${c.ui.route})` : ''}`)
      for (const a of c.code) lines.push(`  code: ${a.path}${a.line ? `:${a.line}` : ''}${a.symbol ? ` #${a.symbol}` : ''} (${a.status})`)
      if (c.error) lines.push(`  failed: ${c.error}`)
    }
  }
  if (m.frames.length > 0) {
    lines.push('', 'Frames (pictures of each step, files in the recording folder):')
    for (const f of m.frames) lines.push(`[${clock(f.atMs)}] ${f.file} ${f.title}`)
  }
  if (m.links.length > 0) {
    lines.push('', 'Links seen or mentioned:')
    for (const l of m.links) lines.push(`[${clock(l.atMs)}] ${l.url}`)
  }
  lines.push(...materialLines(m.bug, m.bugCode))
  lines.push('', `Transcript (${m.transcript === 'transcripts' ? 'from the transcript' : m.transcript === 'chapters' ? 'from what the chapters say' : 'none'}):`)
  for (const s of m.segments) lines.push(`[${clock(s.startMs)}]${s.speaker ? ` ${s.speaker}:` : ''} ${s.text}`)
  const text = lines.join('\n')
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[transcript cut at ${maxChars} characters]` : text
}

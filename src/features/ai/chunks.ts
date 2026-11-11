/**
 * What search inside recordings indexes. One recording becomes chunks, each a piece of text with the moment it belongs to:
 * the title and summary, the chapters, the transcript in sentence windows (up to three sentences, never across a long
 * segment; start and end in ms, the speaker when the transcript knows it), the comments viewers left (at the time they
 * were left), and the text of the documents the AI feature made (summary, notes, guides, SOPs). Times are ms on the
 * recording's timeline, so a hit opens the player at that moment.
 */
import { createHash } from 'node:crypto'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readSidecar } from '../store.js'
import { AiFileSchema, KINDS } from './schema.js'
import { gather, parseClock } from './material.js'

export type ChunkKind = 'title' | 'chapter' | 'transcript' | 'comment' | 'document'

export interface Chunk {
  kind: ChunkKind
  startMs: number
  endMs: number
  speaker?: string
  text: string
}

export interface Built { chunks: Chunk[]; people: string[] }

const MAX_CHUNKS = 5000
const WINDOW_CHARS = 400
const WINDOW_SENTENCES = 3
const TINY = 40

export const hashText = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 12)

const one = (s: string): string => s.replace(/\s+/g, ' ').trim()

interface Seg { startMs: number; endMs: number; text: string; speaker?: string }

/** Very short neighbouring segments from one speaker join, so a chunk has enough words to mean something. */
function joinTiny(segments: readonly Seg[]): Seg[] {
  const out: Seg[] = []
  for (const s of segments) {
    const last = out[out.length - 1]
    if (last && last.text.length < TINY && last.speaker === s.speaker && s.startMs - last.endMs < 3000) {
      out[out.length - 1] = { ...last, endMs: Math.max(last.endMs, s.endMs), text: `${last.text} ${s.text}` }
    } else out.push({ ...s })
  }
  return out
}

/** Sentence windows of one segment, with the start and end of each worked out from where it sits in the segment's text. */
export function windows(seg: Seg): Chunk[] {
  const text = one(seg.text)
  if (!text) return []
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => s !== '')
  const total = text.length
  const span = Math.max(0, seg.endMs - seg.startMs)
  const at = (offset: number): number => Math.round(seg.startMs + (span * offset) / Math.max(1, total))
  const out: Chunk[] = []
  let from = 0
  let cursor = 0
  let group: string[] = []
  let groupStart = 0
  const flush = (end: number): void => {
    if (group.length === 0) return
    out.push({ kind: 'transcript', startMs: at(groupStart), endMs: at(end), ...(seg.speaker ? { speaker: seg.speaker } : {}), text: group.join(' ') })
    group = []
  }
  for (const sentence of sentences) {
    const start = text.indexOf(sentence, cursor)
    cursor = start + sentence.length
    if (group.length > 0 && (group.length >= WINDOW_SENTENCES || group.join(' ').length + sentence.length > WINDOW_CHARS)) flush(start)
    if (group.length === 0) groupStart = start
    group.push(sentence)
    from = cursor
  }
  flush(from)
  return out
}

/** Paragraphs of a document, grouped to about 500 characters; a leading [m:ss] gives the chunk its time. */
function paragraphs(text: string): { atMs: number; text: string }[] {
  const out: { atMs: number; text: string }[] = []
  let acc = ''
  let atMs = 0
  const flush = (): void => {
    if (acc.trim().length >= 12) out.push({ atMs, text: one(acc) })
    acc = ''
  }
  for (const block of text.split(/\n{2,}/)) {
    for (const line of block.split('\n')) {
      const t = line.replace(/^\s*(?:[#>*-]+|\d+[.)])\s*/, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim()
      if (!t) continue
      const m = /^\[?(\d{1,2}(?::\d{2}){1,2})\]?\s+(.*)$/.exec(t)
      const clock = m ? parseClock(m[1]!) : undefined
      if (clock !== undefined) {
        flush()
        atMs = clock
        acc = m![2]!
        flush()
        continue
      }
      if (acc.length + t.length > 500) flush()
      acc = acc ? `${acc} ${t}` : t
    }
    flush()
  }
  return out
}

const DOCUMENT_KINDS = new Set<string>(KINDS.filter((k) => k.startsWith('doc-') || k === 'notes' || k === 'summary' || k === 'speaker-notes'))

interface EngageComment { text?: unknown; atMs?: unknown; authorName?: unknown }

async function comments(library: Library, id: string): Promise<{ text: string; atMs: number; author?: string }[]> {
  try {
    const { readFile } = await import('node:fs/promises')
    const path = await import('node:path')
    const parsed: unknown = JSON.parse(await readFile(path.join(library.folder(id), 'engage.json'), 'utf8'))
    const list = (parsed as { comments?: unknown })?.comments
    if (!Array.isArray(list)) return []
    return (list as EngageComment[]).flatMap((c) => typeof c?.text === 'string' && c.text.trim() !== ''
      ? [{ text: one(c.text), atMs: typeof c.atMs === 'number' ? c.atMs : 0, author: typeof c.authorName === 'string' ? c.authorName : undefined }]
      : [])
  } catch {
    return []
  }
}

export async function buildChunks(library: Library, rec: Recording): Promise<Built> {
  const chunks: Chunk[] = []
  const people = new Set<string>()
  for (const t of rec.tracks ?? []) people.add(t.person)
  const head = rec.summary.trim() ? `${rec.title}. ${one(rec.summary)}` : rec.title
  if (head.trim()) chunks.push({ kind: 'title', startMs: 0, endMs: 0, text: head })
  for (const c of rec.chapters) if (c.title.trim()) chunks.push({ kind: 'chapter', startMs: c.startMs, endMs: c.endMs, text: c.title.trim() })
  const m = await gather(library, rec, [])
  for (const seg of joinTiny(m.segments)) {
    if (seg.speaker) people.add(seg.speaker)
    chunks.push(...windows(seg))
  }
  for (const c of await comments(library, rec.id)) {
    if (c.author) people.add(c.author)
    chunks.push({ kind: 'comment', startMs: c.atMs, endMs: c.atMs, ...(c.author ? { speaker: c.author } : {}), text: c.text })
  }
  const ai = await readSidecar(library, rec.id, 'ai', AiFileSchema).catch(() => undefined)
  for (const [kind, out] of Object.entries(ai?.outputs ?? {})) {
    if (!out || !DOCUMENT_KINDS.has(kind)) continue
    for (const p of paragraphs(out.text)) chunks.push({ kind: 'document', startMs: p.atMs, endMs: p.atMs, text: p.text })
  }
  return { chunks: chunks.slice(0, MAX_CHUNKS), people: [...people] }
}

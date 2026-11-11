/**
 * Findings in what was said and written: the transcript's words, its captions (segments and translations) and the AI
 * outputs that quote it. A finding is a kind, a place and a time; the text it matched is used to cut the replacement and
 * then dropped, never kept, logged or returned. Applying a finding replaces the match with a fixed word ("[redacted
 * card]") through the transcripts feature's own writer (finish and writeTranscript, so the VTT, SRT and TXT files are
 * made again), edits the AI outputs in ai.json, and records the replacement in redact.json as a position and a kind.
 */
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite, type Library } from '../../store/library.js'
import { readText } from '../../store/sealed.js'
import { EngageStore } from '../engage/store.js'
import { readSidecar, writeSidecar } from '../store.js'
import { AiFileSchema, type AiFile } from '../ai/schema.js'
import { transcriptOf } from '../transcripts/index.js'
import { segmentsFromWords } from '../transcripts/formats.js'
import { finish, writeTranscript } from '../transcripts/store.js'
import type { Segment, Transcript, Word } from '../transcripts/schema.js'
import { findSecrets, replacementFor, type FindingKind } from './finder.js'
import { emptyFile, RedactFileSchema, type Applied, type RedactFile } from './schema.js'

const FEATURE = 'redact'
const MAX_FINDINGS = 2000

type Edit =
  | { t: 'words'; s: number; e: number }
  | { t: 'segment'; index: number; s: number; e: number }
  | { t: 'translation'; lang: string; index: number; s: number; e: number }
  | { t: 'ai'; output: string; field: 'text' | 'item' | 'translation'; index?: number; lang?: string; s: number; e: number }
  | { t: 'own'; field: 'title' | 'summary'; s: number; e: number }
  | { t: 'chapter'; index: number; field: 'title' | 'say'; s: number; e: number }
  | { t: 'comment'; commentId: string; s: number; e: number }
  | { t: 'doc'; file: string; s: number; e: number }

/** Text kept outside the transcript that a recording also shows: chapters, comments (engage) and documents' files. */
export interface Extras {
  chapters?: { title: string; say: string; startMs: number }[]
  comments?: { id: string; text: string; atMs?: number }[]
  documents?: { file: string; text: string }[]
}

/** A finding with the edits that remove it; `edits` never leaves this module. */
interface Planned {
  id: string
  kind: FindingKind
  where: 'transcript' | 'captions' | 'translation' | 'ai' | 'chapters' | 'comments' | 'documents'
  label: string
  startMs?: number
  endMs?: number
  edits: Edit[]
}

/** What the routes and tools return: no text, no offsets into text. */
export interface Finding {
  id: string
  kind: FindingKind
  where: Planned['where']
  label: string
  startMs?: number
  endMs?: number
}

const OPTIONS = { phones: true, spoken: true }

export async function readRedact(library: Library, id: string): Promise<RedactFile> {
  return (await readSidecar(library, id, FEATURE, RedactFileSchema).catch(() => undefined)) ?? emptyFile()
}

export async function writeRedact(library: Library, id: string, file: RedactFile): Promise<RedactFile> {
  return writeSidecar(library, id, FEATURE, RedactFileSchema, file)
}

function wordMatches(words: readonly Word[]): { kind: FindingKind; s: number; e: number; startMs: number; endMs: number }[] {
  const starts: number[] = []
  let joined = ''
  for (const w of words) {
    if (joined) joined += ' '
    starts.push(joined.length)
    joined += w.text
  }
  return findSecrets(joined, OPTIONS).map((m) => {
    let i = starts.findIndex((st, n) => st + words[n]!.text.length > m.start)
    if (i < 0) i = words.length - 1
    let j = i
    while (j + 1 < words.length && starts[j + 1]! < m.end) j++
    return { kind: m.kind, s: m.start, e: m.end, startMs: words[i]!.startMs, endMs: words[j]!.endMs }
  })
}

function idFor(kind: string, ordinal: number, first: Edit): string {
  return createHash('sha1').update(`${kind}|${ordinal}|${JSON.stringify(first)}`).digest('hex').slice(0, 10)
}

/** Pairs the matches of one segment with the word findings it overlaps, in order; the rest stand alone. */
function attach(
  planned: Planned[],
  wordFindings: Planned[],
  seg: { startMs: number; endMs: number; text: string },
  edit: (s: number, e: number) => Edit,
  where: Planned['where'],
  label: string,
): void {
  const per = new Map<FindingKind, number>()
  for (const m of findSecrets(seg.text, OPTIONS)) {
    const n = per.get(m.kind) ?? 0
    per.set(m.kind, n + 1)
    const overlapping = wordFindings
      .filter((f) => f.kind === m.kind && f.startMs! < seg.endMs && f.endMs! > seg.startMs)
      .sort((a, b) => a.startMs! - b.startMs!)
    const target = overlapping[n]
    if (target) {
      target.edits.push(edit(m.start, m.end))
    } else {
      planned.push({ id: '', kind: m.kind, where, label, startMs: seg.startMs, endMs: seg.endMs, edits: [edit(m.start, m.end)] })
    }
  }
}

/** Whether the captions are just the words grouped (what finish makes when it is given none). */
export function derivedSegments(t: Transcript): boolean {
  const made = segmentsFromWords(t.words)
  return made.length === t.segments.length && made.every((s, i) => s.text === t.segments[i]!.text && s.startMs === t.segments[i]!.startMs && s.endMs === t.segments[i]!.endMs)
}

/** Everything that looks secret in the transcript, its captions and the AI outputs. */
export function plan(t: Transcript | undefined, ai: AiFile | undefined, own?: { title: string; summary: string }, extras: Extras = {}): Planned[] {
  const out: Planned[] = []
  extras.chapters?.forEach((c, index) => {
    for (const field of ['title', 'say'] as const) {
      for (const m of findSecrets(c[field], OPTIONS)) out.push({ id: '', kind: m.kind, where: 'chapters', label: field === 'title' ? 'Chapter title' : 'Chapter words', startMs: c.startMs, endMs: c.startMs, edits: [{ t: 'chapter', index, field, s: m.start, e: m.end }] })
    }
  })
  for (const c of extras.comments ?? []) {
    for (const m of findSecrets(c.text, OPTIONS)) out.push({ id: '', kind: m.kind, where: 'comments', label: 'Comment', ...(c.atMs !== undefined ? { startMs: c.atMs, endMs: c.atMs } : {}), edits: [{ t: 'comment', commentId: c.id, s: m.start, e: m.end }] })
  }
  for (const d of extras.documents ?? []) {
    for (const m of findSecrets(d.text, OPTIONS)) out.push({ id: '', kind: m.kind, where: 'documents', label: 'Exported captions', edits: [{ t: 'doc', file: d.file, s: m.start, e: m.end }] })
  }
  // The recording's own title and summary (recording.json) are what the tools, the share page and the library show; the
  // AI panel's "use as title or summary" copies an output there, so a secret redacted in ai.json would live on in them.
  for (const field of ['title', 'summary'] as const) {
    for (const m of findSecrets(own?.[field] ?? '', OPTIONS)) out.push({ id: '', kind: m.kind, where: 'ai', label: `Recording ${field}`, edits: [{ t: 'own', field, s: m.start, e: m.end }] })
  }
  if (t) {
    const wordFindings: Planned[] = wordMatches(t.words).map((m) => ({
      id: '', kind: m.kind, where: 'transcript', label: 'Transcript', startMs: m.startMs, endMs: m.endMs, edits: [{ t: 'words', s: m.s, e: m.e }],
    }))
    out.push(...wordFindings)
    const extra: Planned[] = []
    // Captions made from the words are made again from the cleaned words (a secret said across two captions is then in
    // neither); captions of their own (an imported file's cues) are cleaned one by one.
    if (!derivedSegments(t)) t.segments.forEach((seg, index) => attach(extra, wordFindings, seg, (s, e) => ({ t: 'segment', index, s, e }), 'captions', 'Captions'))
    for (const [lang, segs] of Object.entries(t.translations ?? {})) {
      segs.forEach((seg, index) => attach(extra, wordFindings, seg, (s, e) => ({ t: 'translation', lang, index, s, e }), 'translation', `Captions (${lang})`))
    }
    out.push(...extra)
  }
  if (ai) {
    for (const [output, o] of Object.entries(ai.outputs)) {
      if (!o) continue
      for (const m of findSecrets(o.text, OPTIONS)) out.push({ id: '', kind: m.kind, where: 'ai', label: `AI ${output}`, edits: [{ t: 'ai', output, field: 'text', s: m.start, e: m.end }] })
      o.items?.forEach((item, index) => {
        for (const m of findSecrets(item.text, OPTIONS)) {
          out.push({ id: '', kind: m.kind, where: 'ai', label: `AI ${output}`, startMs: item.atMs, endMs: item.endMs, edits: [{ t: 'ai', output, field: 'item', index, s: m.start, e: m.end }] })
        }
      })
      for (const [lang, text] of Object.entries(o.translations ?? {})) {
        for (const m of findSecrets(text, OPTIONS)) out.push({ id: '', kind: m.kind, where: 'ai', label: `AI ${output} (${lang})`, edits: [{ t: 'ai', output, field: 'translation', lang, s: m.start, e: m.end }] })
      }
    }
  }
  const sorted = out.slice(0, MAX_FINDINGS).sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity))
  return sorted.map((f, n) => ({ ...f, id: idFor(f.kind, n, f.edits[0]!) }))
}

const strip = (f: Planned): Finding => ({ id: f.id, kind: f.kind, where: f.where, label: f.label, ...(f.startMs !== undefined ? { startMs: f.startMs } : {}), ...(f.endMs !== undefined ? { endMs: f.endMs } : {}) })

/** The captions files documents' exports leave in a recording's folder (media.ts FILES). */
const EXPORT_CAPTIONS = /^documents-export-[a-z0-9]{8}\.srt$/

async function load(library: Library, id: string): Promise<{ t: Transcript | undefined; ai: AiFile | undefined; own: { title: string; summary: string } | undefined; extras: Extras }> {
  const t = await transcriptOf(library, id).catch(() => undefined)
  const ai = await readSidecar(library, id, 'ai', AiFileSchema).catch(() => undefined)
  const rec = await library.get(id).catch(() => undefined)
  // Comments belong to engage: they are read and changed through its store, never from its file.
  const comments = (await new EngageStore(library, library.dataDir).read(id).catch(() => undefined))?.comments ?? []
  const files = (await readdir(library.folder(id)).catch(() => [] as string[])).filter((n) => EXPORT_CAPTIONS.test(n)).sort()
  const documents = await Promise.all(files.map(async (file) => ({ file, text: await readText(path.join(library.folder(id), file)).catch(() => '') })))
  const extras: Extras = {
    chapters: rec?.chapters.map((c) => ({ title: c.title, say: c.say, startMs: c.startMs })),
    comments: comments.map((c) => ({ id: c.id, text: c.text, atMs: c.atMs })),
    documents,
  }
  return { t, ai, own: rec ? { title: rec.title, summary: rec.summary } : undefined, extras }
}

/** The findings in a recording's transcript, captions, AI outputs, title, summary, chapters, comments and exported captions. */
export async function findTranscript(library: Library, id: string): Promise<Finding[]> {
  const { t, ai, own, extras } = await load(library, id)
  return plan(t, ai, own, extras).map(strip)
}

function cut(text: string, s: number, e: number, kind: FindingKind): string {
  return text.slice(0, s) + replacementFor(kind) + text.slice(e)
}

function cutWords(words: Word[], s: number, e: number, kind: FindingKind): Word[] {
  const starts: number[] = []
  let at = 0
  for (const w of words) {
    starts.push(at)
    at += w.text.length + 1
  }
  const i = words.findIndex((w, n) => starts[n]! + w.text.length > s)
  if (i < 0) return words
  let j = i
  while (j + 1 < words.length && starts[j + 1]! < e) j++
  const first = words[i]!
  const last = words[j]!
  const merged: Word = { ...first, text: first.text.slice(0, s - starts[i]!) + replacementFor(kind) + last.text.slice(e - starts[j]!), endMs: last.endMs }
  delete merged.filler
  return [...words.slice(0, i), merged, ...words.slice(j + 1)]
}

const chains = new Map<string, Promise<unknown>>()
/** One apply at a time per recording. */
function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).then(work, work)
  chains.set(key, run.catch(() => undefined))
  return run
}

export interface ApplyResult {
  replaced: number
  byKind: Record<string, number>
  remaining: number
}

/** Apply findings by id (all of them when ids is absent). */
export function applyTranscript(library: Library, id: string, ids: readonly string[] | undefined, now: Date): Promise<ApplyResult> {
  return exclusive(`${library.folder(id)}`, async () => {
    const rec = await library.get(id)
    if (!rec) throw new Error(`no recording ${id}`)
    const { t, ai, own, extras } = await load(library, id)
    const all = plan(t, ai, own, extras)
    const ownNext = { title: rec.title, summary: rec.summary }
    const chaptersNext = rec.chapters.map((c) => ({ ...c }))
    const commentText = new Map((extras.comments ?? []).map((c) => [c.id, c.text]))
    const docText = new Map((extras.documents ?? []).map((d) => [d.file, d.text]))
    const chosen = ids ? all.filter((f) => ids.includes(f.id)) : all
    const at = now.toISOString()
    const applied: Applied[] = []
    const byKind: Record<string, number> = {}
    const edits = chosen.flatMap((f) => f.edits.map((edit) => ({ edit, f })))
    let words = t ? [...t.words] : []
    const segments: Segment[] | undefined = t ? t.segments.map((s) => ({ ...s })) : undefined
    const translations = t?.translations ? Object.fromEntries(Object.entries(t.translations).map(([k, v]) => [k, v.map((s) => ({ ...s }))])) : undefined
    const aiNext: AiFile | undefined = ai ? (JSON.parse(JSON.stringify(ai)) as AiFile) : undefined
    // Last match first, so an earlier match keeps its offsets.
    edits.sort((a, b) => b.edit.s - a.edit.s)
    for (const { edit, f } of edits) {
      const record = (where: Applied['where'], unit: string): void => {
        applied.push({ at, kind: f.kind, where, unit, from: edit.s, to: edit.e, ...(f.startMs !== undefined ? { startMs: Math.round(f.startMs) } : {}), ...(f.endMs !== undefined ? { endMs: Math.round(f.endMs) } : {}) })
      }
      if (edit.t === 'words') {
        words = cutWords(words, edit.s, edit.e, f.kind)
        record('words', 'transcript')
      } else if (edit.t === 'segment' && segments?.[edit.index]) {
        const seg = segments[edit.index]!
        seg.text = cut(seg.text, edit.s, edit.e, f.kind)
        record('captions', `segment ${edit.index}`)
      } else if (edit.t === 'translation' && translations?.[edit.lang]?.[edit.index]) {
        const seg = translations[edit.lang]![edit.index]!
        seg.text = cut(seg.text, edit.s, edit.e, f.kind)
        record('translation', `${edit.lang} segment ${edit.index}`)
      } else if (edit.t === 'chapter' && chaptersNext[edit.index]) {
        const chapter = chaptersNext[edit.index]!
        chapter[edit.field] = cut(chapter[edit.field], edit.s, edit.e, f.kind)
        record('chapters', `chapter ${edit.index} ${edit.field}`)
      } else if (edit.t === 'comment' && commentText.has(edit.commentId)) {
        commentText.set(edit.commentId, cut(commentText.get(edit.commentId)!, edit.s, edit.e, f.kind))
        record('comments', 'comment')
      } else if (edit.t === 'doc' && docText.has(edit.file)) {
        docText.set(edit.file, cut(docText.get(edit.file)!, edit.s, edit.e, f.kind))
        record('documents', 'export captions')
      } else if (edit.t === 'own') {
        ownNext[edit.field] = cut(ownNext[edit.field], edit.s, edit.e, f.kind)
        record('ai', `recording ${edit.field}`)
      } else if (edit.t === 'ai' && aiNext) {
        const output = aiNext.outputs[edit.output as keyof AiFile['outputs']]
        if (!output) continue
        if (edit.field === 'text') output.text = cut(output.text, edit.s, edit.e, f.kind)
        else if (edit.field === 'item' && output.items?.[edit.index!]) output.items[edit.index!]!.text = cut(output.items[edit.index!]!.text, edit.s, edit.e, f.kind)
        else if (edit.field === 'translation' && output.translations?.[edit.lang!] !== undefined) output.translations[edit.lang!] = cut(output.translations[edit.lang!]!, edit.s, edit.e, f.kind)
        record('ai', `ai ${edit.output}`)
      }
    }
    for (const f of chosen) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1
    if (t && chosen.some((f) => f.edits.some((e) => e.t === 'words' || e.t === 'segment' || e.t === 'translation'))) {
      await writeTranscript(library, id, finish({
        language: t.language,
        engine: t.engine,
        words,
        segments: derivedSegments(t) ? undefined : segments,
        edited: true,
        durationMs: rec.durationMs,
        translations,
        keepFillerMarks: true,
      }))
    }
    if (ai && aiNext && chosen.some((f) => f.edits.some((e) => e.t === 'ai'))) await writeSidecar(library, id, 'ai', AiFileSchema, aiNext)
    const touched = (kind: Edit['t']): boolean => chosen.some((f) => f.edits.some((e) => e.t === kind))
    if (touched('own') || touched('chapter')) await library.save({ ...rec, ...ownNext, chapters: chaptersNext })
    if (touched('comment')) {
      const editedAt = now.toISOString()
      await new EngageStore(library, library.dataDir, () => now).update(id, (v) => ({
        ...v,
        comments: v.comments.map((c) => (commentText.get(c.id) !== undefined && commentText.get(c.id) !== c.text ? { ...c, text: commentText.get(c.id)!, editedAt } : c)),
      }))
    }
    for (const file of new Set(chosen.flatMap((f) => f.edits.flatMap((e) => (e.t === 'doc' ? [e.file] : []))))) {
      await atomicWrite(path.join(library.folder(id), file), docText.get(file)!)
    }
    if (applied.length > 0) {
      const file = await readRedact(library, id)
      await writeRedact(library, id, { ...file, applied: [...file.applied, ...applied].slice(-20_000) })
    }
    return { replaced: chosen.length, byKind, remaining: (await findTranscript(library, id)).length }
  })
}

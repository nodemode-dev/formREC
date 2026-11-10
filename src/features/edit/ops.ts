/**
 * Pure operations on an edit decision list. Times given to trim, split and delete are on the EDITED timeline (what
 * the viewer sees); cuts from the transcript, fillers and silences are on the recording's own (source) timeline.
 * Every function returns a new list; nothing is changed in place.
 */
import type { Segment, Word } from './schema.js'

/** The shortest span kept; anything shorter is dropped. */
export const MIN_MS = 40

export class EditError extends Error {}

const len = (s: Segment): number => s.endMs - s.startMs

export function editedDuration(segs: readonly Segment[]): number {
  return segs.reduce((sum, s) => sum + len(s), 0)
}

/** Joins neighbouring spans of the recording that touch, and drops spans too short to keep. */
export function normalize(segs: readonly Segment[]): Segment[] {
  const out: Segment[] = []
  for (const s of segs) {
    if (len(s) < MIN_MS) continue
    const last = out[out.length - 1]
    if (last && last.source === 'self' && s.source === 'self' && Math.abs(last.endMs - s.startMs) < 1) {
      out[out.length - 1] = { ...last, endMs: s.endMs }
    } else out.push({ ...s })
  }
  return out
}

function check(segs: Segment[]): Segment[] {
  const out = normalize(segs)
  if (out.length === 0) throw new EditError('that would cut the whole recording; keep at least a moment of it')
  return out
}

/** Splits the span under edited time t in two (no change when t is on a boundary). */
export function splitAt(segs: readonly Segment[], t: number): Segment[] {
  const out: Segment[] = []
  let at = 0
  for (const s of segs) {
    const end = at + len(s)
    if (t > at + 0.5 && t < end - 0.5) {
      const cut = s.startMs + (t - at)
      out.push({ ...s, endMs: cut }, { ...s, startMs: cut })
    } else out.push({ ...s })
    at = end
  }
  return out
}

/** Removes edited [a, b). */
export function deleteRange(segs: readonly Segment[], a: number, b: number): Segment[] {
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  if (hi - lo < 1) throw new EditError('select a range to delete')
  const parts = splitAt(splitAt(segs, lo), hi)
  const out: Segment[] = []
  let at = 0
  for (const s of parts) {
    const mid = at + len(s) / 2
    if (!(mid > lo && mid < hi)) out.push(s)
    at += len(s)
  }
  return check(out)
}

/** Keeps only edited [a, b): the trim handles. */
export function trim(segs: readonly Segment[], a: number, b: number): Segment[] {
  const total = editedDuration(segs)
  const lo = Math.max(0, Math.min(a, b))
  const hi = Math.min(total, Math.max(a, b))
  if (hi - lo < MIN_MS) throw new EditError('the trimmed recording would be empty')
  let out: Segment[] = [...segs]
  if (hi < total - 0.5) out = deleteRange(out, hi, total)
  if (lo > 0.5) out = deleteRange(out, 0, lo)
  return check(out)
}

/** Inserts a span at the start, the end or an edited time (splitting there). */
export function insert(segs: readonly Segment[], at: 'start' | 'end' | number, seg: Segment): Segment[] {
  if (len(seg) < MIN_MS) throw new EditError('the clip is too short')
  if (at === 'start') return check([seg, ...segs])
  if (at === 'end') return check([...segs, seg])
  const parts = splitAt(segs, at)
  const out: Segment[] = []
  let t = 0
  let placed = false
  for (const s of parts) {
    if (!placed && t >= at - 0.5) { out.push(seg); placed = true }
    out.push(s)
    t += len(s)
  }
  if (!placed) out.push(seg)
  return check(out)
}

export function move(segs: readonly Segment[], index: number, to: number): Segment[] {
  if (index < 0 || index >= segs.length) throw new EditError(`there is no clip ${index}`)
  const target = Math.max(0, Math.min(segs.length - 1, to))
  const out = [...segs]
  const [item] = out.splice(index, 1)
  out.splice(target, 0, item!)
  return check(out)
}

export function removeSegment(segs: readonly Segment[], index: number): Segment[] {
  if (index < 0 || index >= segs.length) throw new EditError(`there is no clip ${index}`)
  return check(segs.filter((_, i) => i !== index))
}

export interface Range { startMs: number; endMs: number }

/** Sorted, merged ranges. */
export function mergeRanges(ranges: readonly Range[], joinMs = 0): Range[] {
  const sorted = ranges.filter((r) => r.endMs > r.startMs).map((r) => ({ ...r })).sort((a, b) => a.startMs - b.startMs)
  const out: Range[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.startMs <= last.endMs + joinMs) last.endMs = Math.max(last.endMs, r.endMs)
    else out.push(r)
  }
  return out
}

/** Removes spans of the recording's own timeline (fillers, silences, words) from every kept span. */
export function cutSource(segs: readonly Segment[], ranges: readonly Range[]): Segment[] {
  const cuts = mergeRanges(ranges)
  if (cuts.length === 0) return [...segs]
  const out: Segment[] = []
  for (const s of segs) {
    if (s.source !== 'self') { out.push(s); continue }
    let start = s.startMs
    for (const c of cuts) {
      if (c.endMs <= start || c.startMs >= s.endMs) continue
      if (c.startMs > start) out.push({ ...s, startMs: start, endMs: c.startMs })
      start = Math.max(start, c.endMs)
    }
    if (start < s.endMs) out.push({ ...s, startMs: start, endMs: s.endMs })
  }
  return check(out)
}

/** Where source time ms of this recording is on the edited timeline, or undefined when it was cut. */
export function sourceToEdited(segs: readonly Segment[], ms: number): number | undefined {
  let at = 0
  for (const s of segs) {
    if (s.source === 'self' && ms >= s.startMs && ms < s.endMs) return at + (ms - s.startMs)
    at += len(s)
  }
  return undefined
}

/** The span under edited time t and the matching time inside its source. */
export function editedToSource(segs: readonly Segment[], t: number): { index: number; segment: Segment; sourceMs: number } | undefined {
  let at = 0
  for (const [index, s] of segs.entries()) {
    if (t >= at && t < at + len(s)) return { index, segment: s, sourceMs: s.startMs + (t - at) }
    at += len(s)
  }
  return undefined
}

export interface Cue { startMs: number; endMs: number; text: string }

/** Captions on the source timeline, placed on the edited timeline (a cue split by a cut appears in each kept part). */
export function mapCues(segs: readonly Segment[], cues: readonly Cue[]): Cue[] {
  const out: Cue[] = []
  let at = 0
  for (const s of segs) {
    if (s.source === 'self') {
      for (const c of cues) {
        const a = Math.max(c.startMs, s.startMs)
        const b = Math.min(c.endMs, s.endMs)
        if (b - a >= 200) out.push({ startMs: at + (a - s.startMs), endMs: at + (b - s.startMs), text: c.text })
      }
    }
    at += len(s)
  }
  return out.sort((x, y) => x.startMs - y.startMs)
}

/** True when the list is the recording as it was recorded. */
export function isOriginal(segs: readonly Segment[], durationMs: number): boolean {
  return segs.length === 1 && segs[0]!.source === 'self' && segs[0]!.startMs <= 1 && Math.abs(segs[0]!.endMs - durationMs) <= 1
}

// Fillers (R2-06): what the transcript marks, and the common English hesitations.
const FILLERS = new Set(['um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'ah', 'ahh', 'hmm', 'hm', 'mm', 'mhm', 'eh'])
const norm = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '')

export interface Suggestion extends Range { kind: 'filler' | 'repeat' | 'silence'; text: string }

/**
 * Filler words and, with `repeats`, a word said twice in a row ("the the"): the first of the pair is cut. A cut runs
 * to the next word when the gap is short, so no breath is left behind.
 */
export function fillerSuggestions(words: readonly Word[], opts: { repeats?: boolean } = {}): Suggestion[] {
  const out: Suggestion[] = []
  for (const [i, w] of words.entries()) {
    const next = words[i + 1]
    const text = norm(w.text)
    const end = next && next.startMs - w.endMs < 300 ? next.startMs : w.endMs
    if (w.filler === true || FILLERS.has(text)) out.push({ kind: 'filler', startMs: w.startMs, endMs: end, text: w.text.trim() })
    else if (opts.repeats && next && text.length > 0 && norm(next.text) === text && next.startMs - w.endMs < 600) {
      out.push({ kind: 'repeat', startMs: w.startMs, endMs: next.startMs, text: w.text.trim() })
    }
  }
  return out.filter((s) => s.endMs > s.startMs)
}

/** Pauses longer than minMs from silencedetect, cut leaving padMs of quiet on each side (R2-07). */
export function silenceSuggestions(silences: readonly Range[], opts: { minMs?: number; padMs?: number } = {}): Suggestion[] {
  const minMs = opts.minMs ?? 1200
  const padMs = opts.padMs ?? 250
  return silences
    .filter((s) => s.endMs - s.startMs >= minMs)
    .map((s) => ({ kind: 'silence' as const, startMs: s.startMs + padMs, endMs: s.endMs - padMs, text: `${((s.endMs - s.startMs) / 1000).toFixed(1)} s pause` }))
    .filter((s) => s.endMs - s.startMs >= MIN_MS)
}

/** silencedetect's lines on stderr, as ranges in ms (an unterminated last silence runs to durationMs). */
export function parseSilences(stderr: string, durationMs: number): Range[] {
  const out: Range[] = []
  let open: number | undefined
  for (const line of stderr.split('\n')) {
    const start = /silence_start:\s*(-?[\d.]+)/.exec(line)
    const end = /silence_end:\s*([\d.]+)/.exec(line)
    if (start) open = Math.max(0, Number(start[1]) * 1000)
    if (end && open !== undefined) { out.push({ startMs: Math.round(open), endMs: Math.round(Number(end[1]) * 1000) }); open = undefined }
  }
  if (open !== undefined && durationMs > open) out.push({ startMs: Math.round(open), endMs: Math.round(durationMs) })
  return out
}

/** Captions as SRT text. */
export function srt(cues: readonly Cue[]): string {
  const time = (t: number): string => {
    const v = Math.max(0, Math.round(t))
    const hh = String(Math.floor(v / 3600_000)).padStart(2, '0')
    const mm = String(Math.floor((v % 3600_000) / 60_000)).padStart(2, '0')
    const ss = String(Math.floor((v % 60_000) / 1000)).padStart(2, '0')
    return `${hh}:${mm}:${ss},${String(v % 1000).padStart(3, '0')}`
  }
  return cues.map((c, i) => `${i + 1}\n${time(c.startMs)} --> ${time(c.endMs)}\n${c.text.replace(/\r/g, '').trim()}\n`).join('\n')
}

/** Cues from WebVTT text (captions.vtt). */
export function parseVtt(text: string): Cue[] {
  const out: Cue[] = []
  const toMs = (s: string): number => {
    const p = s.trim().split(':').map(Number)
    const [hh, mm, ss] = p.length === 3 ? p : [0, p[0] ?? 0, p[1] ?? 0]
    return Math.round(((hh ?? 0) * 3600 + (mm ?? 0) * 60 + (ss ?? 0)) * 1000)
  }
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n')
    const i = lines.findIndex((l) => l.includes('-->'))
    if (i < 0) continue
    const [a, b] = lines[i]!.split('-->')
    const body = lines.slice(i + 1).join('\n').trim()
    if (a && b && body) out.push({ startMs: toMs(a), endMs: toMs(b.trim().split(/\s/)[0] ?? ''), text: body })
  }
  return out
}

/** Cues from a transcript: its segments when they carry times, else its words grouped into short lines. */
export function transcriptCues(t: { words: readonly Word[]; segments: readonly { text?: string; startMs?: number; endMs?: number }[] }): Cue[] {
  const timed = t.segments.filter((s) => typeof s.startMs === 'number' && typeof s.endMs === 'number' && s.text)
  if (timed.length > 0) return timed.map((s) => ({ startMs: s.startMs!, endMs: s.endMs!, text: s.text!.trim() }))
  const out: Cue[] = []
  let line: Word[] = []
  const flush = (): void => {
    if (line.length) out.push({ startMs: line[0]!.startMs, endMs: line[line.length - 1]!.endMs, text: line.map((w) => w.text.trim()).join(' ') })
    line = []
  }
  for (const w of t.words) {
    const prev = line[line.length - 1]
    if (prev && (line.length >= 8 || w.startMs - prev.endMs > 700)) flush()
    line.push(w)
  }
  flush()
  return out
}

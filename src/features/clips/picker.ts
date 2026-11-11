/**
 * Which parts of a recording make good short clips. Pure functions over what FormRec already knows: the transcript's
 * words and their times, the chapter starts, and the viewers' heatmap (engage). Two pickers:
 * - the heuristic, a stated rule (HEURISTIC_RULE) that needs no model and no network, and
 * - the AI picker, which asks the provider chosen in Settings, AI to choose from numbered sentences; what it answers is
 *   checked, snapped to sentence ends, and dropped for the heuristic's picks when it is unusable.
 * Every clip starts at the start of a sentence and ends at the end of one, and lasts 15 to 60 seconds.
 */
import type { Chapter } from '../../model/recording.js'
import { MAX_MS, MIN_MS, type Highlight } from './schema.js'

export interface PickWord { text: string; startMs: number; endMs: number }
export interface Sentence { startMs: number; endMs: number; text: string; words: number; terminal: boolean }
export interface PickInput {
  sentences: readonly Sentence[]
  chapters: readonly Pick<Chapter, 'title' | 'startMs' | 'endMs'>[]
  /** Viewers per equal slice of the recording (engage insights `heatmap`), empty when nobody has watched. */
  heatmap: readonly number[]
  durationMs: number
}
export interface PickOptions { count: number; minMs: number; maxMs: number }

export const HEURISTIC_RULE =
  'Sentences end at . ! ? or a pause of 0.9 s. Every run of whole sentences lasting the minimum to the maximum is scored: '
  + '35% how much viewers watched it (the heatmap; left out and the rest counted up when nobody has watched), '
  + '25% whether it starts where a chapter starts (or contains a chapter start), 20% how dense the speech is (words per second, full marks at 3.5), '
  + '10% how close it is to 30 seconds, 10% whether its last sentence ends with . ! or ?. The best runs that do not overlap are kept, in time order.'

const PAUSE_MS = 900
const LEAD_MS = 150
const TAIL_MS = 300

/** Sentences from timed words: a sentence ends at . ! ? (also inside quotes or brackets) or before a pause of 0.9 s. */
export function sentencesOf(words: readonly PickWord[]): Sentence[] {
  const out: Sentence[] = []
  let run: PickWord[] = []
  const flush = (terminal: boolean): void => {
    if (run.length === 0) return
    out.push({ startMs: run[0]!.startMs, endMs: run[run.length - 1]!.endMs, text: run.map((w) => w.text.trim()).join(' '), words: run.length, terminal })
    run = []
  }
  for (const [i, w] of words.entries()) {
    run.push(w)
    const next = words[i + 1]
    const ends = /[.!?]["')\]]*$/.test(w.text.trim())
    if (ends) flush(true)
    else if (next && next.startMs - w.endMs >= PAUSE_MS) flush(false)
  }
  flush(/[.!?]["')\]]*$/.test(words[words.length - 1]?.text.trim() ?? ''))
  return out
}

/** With no transcript, a chapter is one sentence (its title and what it says). */
export function sentencesFromChapters(chapters: readonly Pick<Chapter, 'title' | 'say' | 'startMs' | 'endMs'>[]): Sentence[] {
  return chapters.filter((c) => c.endMs > c.startMs).map((c) => ({ startMs: c.startMs, endMs: c.endMs, text: (c.say || c.title).trim(), words: Math.max(1, (c.say || c.title).trim().split(/\s+/).length), terminal: true }))
}

interface Run { i: number; j: number; startMs: number; endMs: number }

/** Every run of whole sentences from i to j lasting minMs to maxMs (the start and end are the sentences' own). */
export function runs(sentences: readonly Sentence[], minMs: number, maxMs: number): Run[] {
  const out: Run[] = []
  for (let i = 0; i < sentences.length; i++) {
    for (let j = i; j < sentences.length; j++) {
      const span = sentences[j]!.endMs - sentences[i]!.startMs
      if (span > maxMs) break
      if (span >= minMs) out.push({ i, j, startMs: sentences[i]!.startMs, endMs: sentences[j]!.endMs })
    }
  }
  return out
}

/** The share of the maximum bucket, averaged over the span (0 to 1); undefined when nobody has watched. */
export function watched(heatmap: readonly number[], durationMs: number, startMs: number, endMs: number): number | undefined {
  const max = Math.max(0, ...heatmap)
  if (max <= 0 || heatmap.length === 0 || durationMs <= 0) return undefined
  const at = (ms: number): number => Math.min(heatmap.length - 1, Math.max(0, Math.floor((ms / durationMs) * heatmap.length)))
  let sum = 0
  let n = 0
  for (let b = at(startMs); b <= at(Math.max(startMs, endMs - 1)); b++) { sum += heatmap[b]! / max; n += 1 }
  return n ? sum / n : undefined
}

function score(input: PickInput, run: Run): { score: number; why: string[] } {
  const s = input.sentences
  const dur = run.endMs - run.startMs
  const words = s.slice(run.i, run.j + 1).reduce((n, x) => n + x.words, 0)
  const eng = watched(input.heatmap, input.durationMs, run.startMs, run.endMs)
  const chapter = input.chapters.find((c) => c.startMs >= run.startMs - 1000 && c.startMs <= run.endMs - 5000)
  const aligned = chapter !== undefined && Math.abs(chapter.startMs - run.startMs) <= 4000
  const chap = chapter ? (aligned ? 1 : 0.5) : 0
  const density = Math.min(1, words / (dur / 1000) / 3.5)
  const fit = Math.max(0, 1 - Math.abs(dur - 30_000) / 30_000)
  const end = s[run.j]!.terminal ? 1 : 0.4
  const parts: [number, number | undefined][] = [[0.35, eng], [0.25, chap], [0.2, density], [0.1, fit], [0.1, end]]
  const used = parts.filter(([, v]) => v !== undefined)
  const total = used.reduce((n, [w]) => n + w, 0)
  const value = used.reduce((n, [w, v]) => n + w * (v ?? 0), 0) / total
  const why: string[] = []
  if (eng !== undefined && eng >= 0.6) why.push('viewers watched this part more than most')
  if (chapter) why.push(aligned ? `starts the chapter "${chapter.title}"` : `contains the start of the chapter "${chapter.title}"`)
  if (density >= 0.6) why.push('steady speech')
  if (why.length === 0) why.push('a complete stretch of whole sentences of a good length')
  return { score: Math.round(value * 1000) / 1000, why }
}

const cap = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= max ? one : `${one.slice(0, max - 3).replace(/[\s,;:.]+$/, '')}...`
}

/** The span a run is cut at: a little before its first word and after its last, never into the neighbouring sentences. */
export function snapSpan(sentences: readonly Sentence[], i: number, j: number, durationMs: number): { startMs: number; endMs: number } {
  const prev = sentences[i - 1]
  const next = sentences[j + 1]
  const startMs = Math.max(prev ? Math.min(prev.endMs + 50, sentences[i]!.startMs) : 0, sentences[i]!.startMs - LEAD_MS)
  const endMs = Math.min(next ? Math.max(next.startMs - 50, sentences[j]!.endMs) : durationMs, sentences[j]!.endMs + TAIL_MS, durationMs)
  return { startMs: Math.max(0, Math.round(startMs)), endMs: Math.round(endMs) }
}

/** The best non-overlapping runs, by the stated rule, in time order. */
export function pickHeuristic(input: PickInput, opts: PickOptions): Highlight[] {
  const all = runs(input.sentences, opts.minMs + LEAD_MS + TAIL_MS, opts.maxMs - LEAD_MS - TAIL_MS).map((r) => ({ r, ...score(input, r) }))
  all.sort((a, b) => b.score - a.score || a.r.startMs - b.r.startMs)
  const chosen: typeof all = []
  for (const c of all) {
    if (chosen.length >= opts.count) break
    if (chosen.every((k) => c.r.endMs <= k.r.startMs || c.r.startMs >= k.r.endMs)) chosen.push(c)
  }
  return chosen.sort((a, b) => a.r.startMs - b.r.startMs).map(({ r, score: value, why }) => {
    const span = snapSpan(input.sentences, r.i, r.j, input.durationMs)
    const chapter = input.chapters.find((c) => Math.abs(c.startMs - r.startMs) <= 4000)
    return { ...span, title: cap(chapter?.title ?? input.sentences[r.i]!.text, 70), why: why.join('; '), score: value }
  })
}

/** The span of a person's or agent's own pick, moved outward to the sentence edges and into 15 to 60 seconds. */
export function snapPick(input: PickInput, pick: { startMs: number; endMs: number; title?: string }, opts: Pick<PickOptions, 'minMs' | 'maxMs'>): Highlight {
  const s = input.sentences
  if (s.length === 0) throw new Error('there are no sentences to cut at: make a transcript first')
  let i = s.findIndex((x) => x.endMs > pick.startMs)
  if (i < 0) throw new Error(`the span starts at ${Math.round(pick.startMs / 1000)} s, after the last sentence of the recording (${Math.round(input.durationMs / 1000)} s long); nothing to cut there`)
  let j = s.length - 1
  for (let k = i; k < s.length; k++) { if (s[k]!.endMs >= pick.endMs) { j = k; break } }
  const top = opts.maxMs - LEAD_MS - TAIL_MS
  while (s[j]!.endMs - s[i]!.startMs > top && j > i) j -= 1
  while (s[j]!.endMs - s[i]!.startMs < opts.minMs + LEAD_MS + TAIL_MS && (j < s.length - 1 || i > 0)) {
    if (j < s.length - 1 && (i === 0 || s[j + 1]!.endMs - s[i]!.startMs <= top)) j += 1
    else if (i > 0 && s[j]!.endMs - s[i - 1]!.startMs <= top) i -= 1
    else break
  }
  const span = snapSpan(s, i, j, input.durationMs)
  if (span.endMs - span.startMs < opts.minMs) throw new Error(`there is not enough speech around ${Math.round(pick.startMs / 1000)} s for a clip of ${Math.round(opts.minMs / 1000)} seconds`)
  return { ...span, title: cap(pick.title ?? s[i]!.text, 70), why: 'chosen by you or your agent, moved to sentence ends', score: 1 }
}

const clock = (ms: number): string => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

/** The prompt the AI picker sends: the sentences, numbered, with how much viewers watched each when that is known. */
export function aiPrompt(input: PickInput, opts: PickOptions): string {
  const lines = input.sentences.slice(0, 600).map((s, n) => {
    const heat = watched(input.heatmap, input.durationMs, s.startMs, s.endMs)
    return `[${n}] ${clock(s.startMs)} ${cap(s.text, 220)}${heat === undefined ? '' : ` (watched ${Math.round(heat * 100)}%)`}`
  })
  const chapters = input.chapters.map((c) => `${clock(c.startMs)} ${c.title}`).join('\n')
  return [
    `Choose the ${opts.count} best moments of this recording to share as short clips, the ones that make sense alone and would make a person want to watch the whole recording.`,
    `Each clip is whole sentences from sentence number "from" to sentence number "to" (inclusive) and lasts ${opts.minMs / 1000} to ${opts.maxMs / 1000} seconds. Clips must not overlap.`,
    'Answer with a JSON array and nothing else: [{"from": 4, "to": 9, "title": "at most 70 characters", "why": "one short reason"}].',
    chapters ? `Chapters:\n${chapters}` : '',
    `Sentences:\n${lines.join('\n')}`,
  ].filter(Boolean).join('\n\n')
}

/** What the provider answered, checked: unusable entries are dropped, the rest snapped to sentence ends. */
export function parseAiPicks(text: string, input: PickInput, opts: PickOptions): Highlight[] {
  const json = /\[[\s\S]*\]/.exec(text)?.[0]
  if (!json) return []
  let raw: unknown
  try { raw = JSON.parse(json) } catch { return [] }
  if (!Array.isArray(raw)) return []
  const out: Highlight[] = []
  for (const item of raw as { from?: unknown; to?: unknown; title?: unknown; why?: unknown }[]) {
    if (typeof item?.from !== 'number' || typeof item.to !== 'number') continue
    const a = input.sentences[Math.min(item.from, item.to)]
    const b = input.sentences[Math.max(item.from, item.to)]
    if (!a || !b) continue
    try {
      const h = snapPick(input, { startMs: a.startMs, endMs: b.endMs, title: typeof item.title === 'string' && item.title.trim() ? item.title : undefined }, opts)
      if (out.every((k) => h.endMs <= k.startMs || h.startMs >= k.endMs)) {
        out.push({ ...h, why: typeof item.why === 'string' && item.why.trim() ? cap(item.why, 160) : 'chosen by the AI provider', score: 1 })
      }
    } catch { /* a pick that cannot be a clip is left out */ }
    if (out.length >= opts.count) break
  }
  return out.sort((x, y) => x.startMs - y.startMs)
}

export { MAX_MS, MIN_MS }

/**
 * What the edit feature may cut and the viewer may skip: filler words (R2-06) and long silences (R2-07, R3-42),
 * marked in the transcript data. Detection only; nothing here changes the media.
 */
import type { Silence, Word } from './schema.js'

/** Sounds that are only filler, in the languages whisper writes them in (English first, as Loom does). */
const FILLERS = new Set([
  'um', 'umm', 'ummm', 'uh', 'uhh', 'uhm', 'uhhm', 'er', 'err', 'erm', 'ah', 'ahh', 'eh', 'hmm', 'hm', 'hmmm', 'mm', 'mmm', 'mhm',
  // German, French, Spanish, Dutch hesitations whisper writes.
  'äh', 'ähm', 'öhm', 'euh', 'heu', 'eh', 'ehm', 'este', 'eeh', 'uhm',
])
/** Real doubled words, never marked as a stutter. */
const DOUBLES = new Set(['that', 'had', 'is', 'do', 'very', 'so', 'no', 'bye', 'yes', 'yeah', 'ha', 'now', 'well', 'really'])

export function bare(text: string): string {
  return text.toLowerCase().normalize('NFC').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
}

export function isFiller(text: string): boolean {
  return FILLERS.has(bare(text))
}

/**
 * Mark fillers: filler sounds, and the first of a stuttered pair ("I- I", "the the"). A word a person already marked
 * (filler: false or true from an edit) keeps that mark when `keep` is set.
 */
export function markFillers(words: readonly Word[], opts: { keep?: boolean } = {}): Word[] {
  return words.map((w, i) => {
    if (opts.keep && w.filler !== undefined) return w
    const next = words[i + 1]
    const word = bare(w.text)
    const stutter = next !== undefined && word !== '' && word === bare(next.text) && word.length <= 6 && !DOUBLES.has(word)
      && next.startMs - w.endMs < 700 && w.speaker === next.speaker
    const cut = /-$/.test(w.text.trim()) && next !== undefined && bare(next.text).startsWith(word) && word !== ''
    const filler = isFiller(w.text) || stutter || cut
    const { filler: _old, ...rest } = w
    return filler ? { ...rest, filler: true } : rest
  })
}

/**
 * Silences: gaps between words (and before the first, after the last when the length is known) of at least minMs.
 * Each keeps `padMs` of quiet on both sides so a cut or skip never clips a word.
 */
export function findSilences(words: readonly Word[], opts: { minMs?: number; padMs?: number; durationMs?: number } = {}): Silence[] {
  const minMs = opts.minMs ?? 1500
  const padMs = opts.padMs ?? 250
  const sorted = [...words].sort((a, b) => a.startMs - b.startMs)
  const out: Silence[] = []
  const gap = (from: number, to: number, lead: boolean, tail: boolean): void => {
    const start = lead ? from : from + padMs
    const end = tail ? to : to - padMs
    if (to - from >= minMs && end - start >= minMs - 2 * padMs && end > start) out.push({ startMs: Math.round(start), endMs: Math.round(end) })
  }
  if (sorted.length === 0) return out
  gap(0, sorted[0]!.startMs, true, false)
  let reach = sorted[0]!.endMs
  for (const w of sorted.slice(1)) {
    if (w.startMs > reach) gap(reach, w.startMs, false, false)
    reach = Math.max(reach, w.endMs)
  }
  if (opts.durationMs !== undefined && opts.durationMs > reach) gap(reach, opts.durationMs, false, true)
  return out
}

/** Where playback should jump to if `ms` is inside a silence, else undefined (the viewer's skip silences, R3-42). */
export function skipTarget(silences: readonly Silence[], ms: number): number | undefined {
  const hit = silences.find((s) => ms >= s.startMs && ms < s.endMs - 50)
  return hit?.endMs
}

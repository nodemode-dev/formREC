/**
 * The edit's client logic that needs no browser: playing an edit decision list on the original media (skipping cut
 * spans), and mapping between the edited timeline and the recording's own. Tested in tests/edit-web.test.ts.
 */

export type Segment =
  | { source: 'self'; startMs: number; endMs: number }
  | { source: 'recording'; recordingId: string; title?: string; startMs: number; endMs: number }
  | { source: 'file'; file: string; name?: string; startMs: number; endMs: number }

/** How close to a span's end a jump is made, so the cut is never heard. */
export const LEAD_MS = 40

export const segLength = (s: Segment): number => s.endMs - s.startMs
export const total = (segs: readonly Segment[]): number => segs.reduce((n, s) => n + segLength(s), 0)

/**
 * Where playback of the original media should go next. `index` is the span being played (-1 at first). Returns the
 * span now playing, and a source time to jump to, or `end` when the edit is over. Spans from other recordings or files
 * cannot play on this media; they are skipped here (the export has them).
 */
export function follow(segs: readonly Segment[], index: number, ms: number): { index: number; seekTo?: number; end?: boolean } {
  const cur = segs[index]
  if (cur && cur.source === 'self' && ms >= cur.startMs - LEAD_MS && ms < cur.endMs - LEAD_MS) return { index }
  if (cur && cur.source === 'self' && ms >= cur.endMs - LEAD_MS && ms < cur.endMs + 500) {
    const next = segs.findIndex((s, i) => i > index && s.source === 'self')
    return next < 0 ? { index, end: true } : { index: next, seekTo: segs[next]!.startMs }
  }
  // A seek elsewhere: the span holding ms, else the first span after it.
  const holding = segs.findIndex((s) => s.source === 'self' && ms >= s.startMs && ms < s.endMs - LEAD_MS)
  if (holding >= 0) return { index: holding }
  let best = -1
  for (const [i, s] of segs.entries()) if (s.source === 'self' && s.startMs > ms && (best < 0 || s.startMs < segs[best]!.startMs)) best = i
  return best < 0 ? { index, end: true } : { index: best, seekTo: segs[best]!.startMs }
}

/** The recording's own time for edited time t, or undefined in a clip from elsewhere. */
export function toSource(segs: readonly Segment[], t: number): { index: number; ms?: number } {
  let at = 0
  for (const [index, s] of segs.entries()) {
    if (t < at + segLength(s) || index === segs.length - 1) return { index, ms: s.source === 'self' ? s.startMs + Math.min(t - at, segLength(s)) : undefined }
    at += segLength(s)
  }
  return { index: -1 }
}

/** Edited time for the recording's own time ms while playing span index (or any span holding it). */
export function toEdited(segs: readonly Segment[], ms: number, index = -1): number | undefined {
  let at = 0
  for (const [i, s] of segs.entries()) {
    if (s.source === 'self' && (index < 0 || i === index) && ms >= s.startMs && ms <= s.endMs) return at + (ms - s.startMs)
    at += segLength(s)
  }
  return index >= 0 ? toEdited(segs, ms, -1) : undefined
}

/** Where each span starts on the edited timeline. */
export function starts(segs: readonly Segment[]): number[] {
  const out: number[] = []
  let at = 0
  for (const s of segs) { out.push(at); at += segLength(s) }
  return out
}

/** Whether a word (source times) survives the edit: its middle is inside a kept span of this recording. */
export function kept(segs: readonly Segment[], startMs: number, endMs: number): boolean {
  const mid = (startMs + endMs) / 2
  return segs.some((s) => s.source === 'self' && mid >= s.startMs && mid < s.endMs)
}

export function clockMs(ms: number): string {
  const v = Math.max(0, Math.round(ms / 100) / 10)
  const m = Math.floor(v / 60)
  const s = v - m * 60
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

/**
 * The Privacy panel's logic without the DOM: the shapes the redact routes answer with (src/features/redact/index.ts)
 * and the words the panel shows for them. They carry kinds, places and times, never text that was found. Pure, so
 * tests can check it in node.
 */
export type Kind = 'email' | 'card' | 'phone' | 'key'

export interface Finding { id: string; kind: Kind; where: 'transcript' | 'captions' | 'translation' | 'ai' | 'chapters' | 'comments' | 'documents'; label: string; startMs?: number; endMs?: number }
export interface Suggestion { id: string; kind: Kind; startMs: number; endMs: number; box: { x: number; y: number; w: number; h: number }; applied: boolean }
export interface Overview {
  transcript: Finding[]
  frames: { tesseract: boolean; note?: string; scannedAt?: string; frames: number; suggestions: Suggestion[] }
  scanning: { done: number; total: number } | null
  applied: number
}

export const KIND_WORDS: Record<Kind, string> = { email: 'Email address', card: 'Card number', phone: 'Phone number', key: 'Key or token' }

/** One row of the list: a finding in words or a blur in the picture. */
export interface Row { id: string; kind: Kind; source: 'words' | 'picture'; label: string; startMs?: number; endMs?: number; applied: boolean }

export function rowsOf(o: Overview): Row[] {
  const words: Row[] = o.transcript.map((f) => ({ id: f.id, kind: f.kind, source: 'words', label: f.label, startMs: f.startMs, endMs: f.endMs, applied: false }))
  const pictures: Row[] = o.frames.suggestions.map((s) => ({ id: s.id, kind: s.kind, source: 'picture', label: 'Picture', startMs: s.startMs, endMs: s.endMs, applied: s.applied }))
  return [...words, ...pictures].sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity))
}

/** What is left to apply. */
export function pending(rows: readonly Row[]): number {
  return rows.filter((r) => !r.applied).length
}

export function summaryLine(o: Overview): string {
  const rows = rowsOf(o)
  const left = pending(rows)
  if (o.scanning) return `Scanning the picture: ${o.scanning.done} of ${o.scanning.total || '...'} frames read.`
  if (rows.length === 0) return o.frames.scannedAt ? 'Nothing that looks secret was found in the words or in the picture.' : 'Nothing that looks secret was found in the words. Scan the picture to look there too.'
  return left === 0 ? 'Everything found has been removed.' : `${left} ${left === 1 ? 'thing looks' : 'things look'} secret. Applying replaces words and blurs the picture; the video file is not changed.`
}

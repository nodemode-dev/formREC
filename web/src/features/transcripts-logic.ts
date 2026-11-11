/**
 * The transcripts feature's client logic that needs no DOM: the transcript's shape (src/features/transcripts/schema.ts),
 * finding the word and line at a time, search inside a transcript, skipping silences, caption positions, and reading a
 * WebVTT file for demos (which have captions but no library). Tested in tests/transcripts-web.test.ts.
 */
export interface Word { text: string; startMs: number; endMs: number; speaker?: string; filler?: boolean }
export interface Segment { startMs: number; endMs: number; text: string; speaker?: string }
export interface Silence { startMs: number; endMs: number }
export interface Transcript {
  language: string; engine: string; words: Word[]; segments: Segment[]; edited: boolean
  translations?: Record<string, Segment[]>; silences?: Silence[]
  /** Live captions kept until the full pass replaces them; speaker names a person gave. */
  draft?: boolean; speakerNames?: Record<string, string>
}

/** The speakers of a transcript in the order they first speak. */
export function speakersOf(words: readonly Word[]): string[] {
  const seen = new Set<string>()
  for (const w of words) if (w.speaker) seen.add(w.speaker)
  return [...seen]
}

/** The last item whose start is at or before ms (items sorted by startMs), or -1. */
export function indexAt(items: readonly { startMs: number; endMs: number }[], ms: number): number {
  let lo = 0
  let hi = items.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (items[mid]!.startMs <= ms) { found = mid; lo = mid + 1 } else hi = mid - 1
  }
  return found
}

/** The item playing at ms: started, and not yet ended (with a little grace so a caption does not blink between words). */
export function activeAt(items: readonly { startMs: number; endMs: number }[], ms: number, graceMs = 0): number {
  const i = indexAt(items, ms)
  if (i < 0) return -1
  return ms < items[i]!.endMs + graceMs ? i : -1
}

/** Which segment each word belongs to: the segment whose span holds the word's start (words and segments sorted). */
export function wordsBySegment(words: readonly Word[], segments: readonly Segment[]): number[][] {
  const out: number[][] = segments.map(() => [])
  words.forEach((w, i) => {
    let s = indexAt(segments, w.startMs + 1)
    if (s < 0) s = 0
    out[s]?.push(i)
  })
  return out
}

function fold(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}\s'-]/gu, '')
}

/** Indices of words matching a query: every word of a phrase, in order, as a run. */
export function findWords(words: readonly Word[], query: string): number[] {
  const terms = fold(query).split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []
  const folded = words.map((w) => fold(w.text))
  const out: number[] = []
  for (let i = 0; i + terms.length <= folded.length; i++) {
    const last = terms.length - 1
    const ok = terms.every((t, k) => (k === last ? folded[i + k]!.startsWith(t) : k === 0 ? folded[i + k]!.endsWith(t) : folded[i + k] === t))
    if (ok) for (let k = 0; k < terms.length; k++) out.push(i + k)
  }
  return [...new Set(out)]
}

/** Where playback should jump to if ms is inside a silence (the viewer's skip silences). */
export function skipTarget(silences: readonly Silence[], ms: number): number | undefined {
  const hit = silences.find((s) => ms >= s.startMs && ms < s.endMs - 50)
  return hit?.endMs
}

/** A caption position as fractions of the stage, kept inside it. */
export function clampPosition(x: number, y: number): { x: number; y: number } {
  const c = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : (lo + hi) / 2)
  return { x: c(x, 0.1, 0.9), y: c(y, 0.08, 0.94) }
}

export const CAPTION_STYLES = ['classic', 'color', 'outline', 'large'] as const
export type CaptionStyle = (typeof CAPTION_STYLES)[number]

export interface ViewerPrefs { captions: boolean; style: CaptionStyle; x: number; y: number; skip: boolean; language: string }
/** Captions sit low on the picture by default, the bottom of their two lines just above its lower edge. */
export const DEFAULT_PREFS: ViewerPrefs = { captions: true, style: 'classic', x: 0.5, y: 0.87, skip: false, language: '' }
/** The default before 0.7.0, which every other pref change also stored: read as "never moved", so as the default. */
const OLD_DEFAULT = { x: 0.5, y: 0.8 }

/** Prefs read back from storage, every field checked (storage is not trusted to hold what we wrote). */
export function readPrefs(raw: string | null): ViewerPrefs {
  try {
    const v = JSON.parse(raw ?? '{}') as Partial<ViewerPrefs>
    const untouched = v.x === OLD_DEFAULT.x && v.y === OLD_DEFAULT.y
    const pos = untouched ? { x: DEFAULT_PREFS.x, y: DEFAULT_PREFS.y } : clampPosition(Number(v.x ?? DEFAULT_PREFS.x), Number(v.y ?? DEFAULT_PREFS.y))
    return {
      captions: typeof v.captions === 'boolean' ? v.captions : DEFAULT_PREFS.captions,
      style: CAPTION_STYLES.includes(v.style as CaptionStyle) ? (v.style as CaptionStyle) : DEFAULT_PREFS.style,
      x: pos.x, y: pos.y,
      skip: typeof v.skip === 'boolean' ? v.skip : DEFAULT_PREFS.skip,
      language: typeof v.language === 'string' && /^([a-z]{2,3}(-[a-z0-9]{2,8})?)?$/.test(v.language) ? v.language : '',
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

/** A word list with one word's text changed, or removed (empty text), or every same word changed ("Correct all"). */
export function correctWords(words: readonly Word[], index: number, text: string, all = false): Word[] {
  const target = words[index]
  if (!target) return [...words]
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 200)
  const same = (w: Word): boolean => w.text.toLowerCase() === target.text.toLowerCase()
  return words.flatMap((w, i) => {
    if (i !== index && !(all && same(w))) return [w]
    if (!clean) return []
    const { filler: _f, ...rest } = w
    return [{ ...rest, text: clean, ...(w.filler === undefined ? {} : { filler: false }) }]
  })
}

/** "1:05" or "1:02:05". */
export function stamp(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Plain text for the clipboard: a [m:ss] stamp per line, the speaker when it changes. */
export function plainText(segments: readonly Segment[]): string {
  let last: string | undefined
  return segments.filter((s) => s.text.trim()).map((s) => {
    const who = s.speaker && s.speaker !== last ? `${s.speaker}: ` : ''
    last = s.speaker ?? last
    return `[${stamp(s.startMs)}] ${who}${s.text.replace(/\s+/g, ' ').trim()}`
  }).join('\n')
}

function vttMs(t: string): number | undefined {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(t.trim())
  return m ? Number(m[1] ?? 0) * 3_600_000 + Number(m[2]) * 60_000 + Number(m[3]) * 1000 + Number(m[4]!.padEnd(3, '0')) : undefined
}

/** A demo's captions.vtt as a transcript, each cue's time shared out over its words by their length. Tags dropped. */
export function transcriptFromVtt(text: string): Transcript {
  const segments: Segment[] = []
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at < 0) continue
    const [a, b] = lines[at]!.split('-->')
    const startMs = vttMs(a ?? '')
    const endMs = vttMs((b ?? '').trim().split(/\s+/)[0] ?? '')
    const body = lines.slice(at + 1).join(' ').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
    if (startMs === undefined || endMs === undefined || endMs <= startMs || !body) continue
    segments.push({ startMs, endMs, text: body })
  }
  const words: Word[] = []
  for (const s of segments) {
    const tokens = s.text.split(' ')
    const total = tokens.reduce((n, t) => n + t.length + 1, 0)
    let at = s.startMs
    tokens.forEach((t, i) => {
      const startMs = Math.round(at)
      at += ((s.endMs - s.startMs) * (t.length + 1)) / total
      words.push({ text: t, startMs, endMs: i === tokens.length - 1 ? s.endMs : Math.round(at) })
    })
  }
  return { language: 'en', engine: 'walkthrough captions', words, segments, edited: false, silences: [] }
}

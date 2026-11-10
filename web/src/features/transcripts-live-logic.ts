/**
 * Live captions' logic that needs no browser (tested in tests/transcripts-whisper-live.test.ts): the rolling window of
 * the microphone as 16 kHz mono 16-bit PCM, resampling, joining the words of overlapping windows into one draft, and
 * the text the caption strip shows. The studio side is transcripts-live.ts.
 */

export const LIVE_RATE = 16_000
/** How much sound each request carries, and how often one is sent. */
export const WINDOW_MS = 8000
export const EVERY_MS = 3000
/** The caption strip shows at most this many characters (the end of the sentence being said). */
export const STRIP_CHARS = 110

export interface LiveWord { text: string; startMs: number; endMs: number }

/** Linear resampling for a browser that would not make a 16 kHz context (none needed when the rates are equal). */
export function resample(input: Float32Array, from: number, to = LIVE_RATE): Float32Array {
  if (from === to) return input
  const n = Math.floor((input.length * to) / from)
  const out = new Float32Array(n)
  const ratio = from / to
  for (let i = 0; i < n; i += 1) {
    const at = i * ratio
    const a = Math.floor(at)
    const b = Math.min(input.length - 1, a + 1)
    out[i] = input[a]! + (input[b]! - input[a]!) * (at - a)
  }
  return out
}

export function toInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length)
  for (let i = 0; i < input.length; i += 1) {
    const s = Math.max(-1, Math.min(1, input[i]!))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

/** The last WINDOW_MS of sound, kept in a ring; `elapsedMs` counts only what was pushed (a pause pushes nothing). */
export class SoundWindow {
  private ring: Int16Array
  private end = 0
  private total = 0

  constructor(private readonly maxMs = WINDOW_MS) {
    this.ring = new Int16Array(Math.ceil((maxMs * LIVE_RATE) / 1000))
  }

  push(samples: Int16Array): void {
    for (let i = 0; i < samples.length; i += 1) {
      this.ring[this.end] = samples[i]!
      this.end = (this.end + 1) % this.ring.length
    }
    this.total += samples.length
  }

  get elapsedMs(): number {
    return Math.round((this.total * 1000) / LIVE_RATE)
  }

  /** The sound of the last `ms` (all of it when less has been heard), oldest first, and where it starts on the timeline. */
  last(ms = this.maxMs): { pcm: Int16Array; startMs: number } {
    const want = Math.min(this.total, this.ring.length, Math.round((ms * LIVE_RATE) / 1000))
    const out = new Int16Array(want)
    for (let i = 0; i < want; i += 1) out[i] = this.ring[(this.end - want + i + this.ring.length * 2) % this.ring.length]!
    return { pcm: out, startMs: Math.round(((this.total - want) * 1000) / LIVE_RATE) }
  }
}

/** The bytes of PCM as the server reads them (little endian 16-bit). */
export function pcmBytes(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm.length * 2)
  const view = new DataView(out.buffer)
  pcm.forEach((s, i) => view.setInt16(i * 2, s, true))
  return out
}

/**
 * Words of a new window joined to the draft so far. Windows overlap, so words that start before the end of what is
 * already kept are the same words heard again and are dropped (a small tolerance keeps a word that starts a hair early).
 */
export function mergeWindow(kept: readonly LiveWord[], window: readonly LiveWord[], windowStartMs: number): LiveWord[] {
  const lastEnd = kept.length ? kept[kept.length - 1]!.endMs : 0
  const fresh = window
    .map((w) => ({ text: w.text, startMs: w.startMs + windowStartMs, endMs: w.endMs + windowStartMs }))
    .filter((w) => w.startMs >= lastEnd - 150 && w.text.trim() !== '')
  return [...kept, ...fresh]
}

/** The caption: the words of the newest window, ending at the newest, cut to the strip's room from the front. */
export function stripText(words: readonly { text: string }[], max = STRIP_CHARS): string {
  const text = words.map((w) => w.text).join(' ').replace(/\s+([,.;:!?])/g, '$1').trim()
  return text.length <= max ? text : `…${text.slice(text.length - max + 1).replace(/^\S*\s/, '')}`
}

/** Lines from whisper-stream, which has no word times: each new line's words are spread over the time since the last. */
export function wordsFromLine(line: string, startMs: number, endMs: number): LiveWord[] {
  const tokens = line.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []
  const span = Math.max(tokens.length * 150, endMs - startMs)
  return tokens.map((text, i) => ({ text, startMs: Math.round(startMs + (span * i) / tokens.length), endMs: Math.round(startMs + (span * (i + 1)) / tokens.length) }))
}

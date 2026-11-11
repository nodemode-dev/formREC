/**
 * Captions for a clip, in short lines made from the transcript's word timings: at most four words and 28 characters a
 * line, a new line after a sentence end or a pause, each shown from its first word to its last (and at least 0.7 s).
 * A transcript with no words (it never has none: a walkthrough's captions are turned into words) gives no captions.
 */
import type { Cue } from '../edit/ops.js'
import type { PickWord } from './picker.js'

const MAX_WORDS = 4
const MAX_CHARS = 28
const PAUSE_MS = 450
const MIN_SHOWN_MS = 700

/** The force_style of the subtitles filter: white, bold, outlined, low in the picture. Sizes are in libass's 288-line units. */
export const CAPTION_STYLE = 'FontName=DejaVu Sans,FontSize=12,Bold=1,BorderStyle=1,Outline=1.4,Shadow=0,Alignment=2,MarginV=18,PrimaryColour=&H00FFFFFF&,OutlineColour=&H00000000&'

/** Word-timed cues for the words inside a span of the recording's own timeline, on that timeline. */
export function wordCues(words: readonly PickWord[], span: { startMs: number; endMs: number }): Cue[] {
  const inside = words.filter((w) => w.endMs > span.startMs && w.startMs < span.endMs && w.text.trim() !== '')
  const cues: Cue[] = []
  let line: PickWord[] = []
  const flush = (): void => {
    if (line.length === 0) return
    const startMs = line[0]!.startMs
    cues.push({ startMs, endMs: Math.max(line[line.length - 1]!.endMs, startMs + MIN_SHOWN_MS), text: line.map((w) => w.text.trim()).join(' ') })
    line = []
  }
  for (const w of inside) {
    const prev = line[line.length - 1]
    const text = [...line, w].map((x) => x.text.trim()).join(' ')
    if (prev && (line.length >= MAX_WORDS || text.length > MAX_CHARS || w.startMs - prev.endMs > PAUSE_MS || /[.!?]["')\]]*$/.test(prev.text.trim()))) flush()
    line.push(w)
  }
  flush()
  // A line never runs into the next one.
  return cues.map((c, i) => ({ ...c, endMs: Math.min(c.endMs, cues[i + 1]?.startMs ?? c.endMs) }))
}

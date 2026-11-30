/**
 * Script mode's decisions, with no page in them: a script (Markdown or plain text) split into paragraphs, a chapter
 * title for each, and the walk through them. Each Space marks the shown paragraph done; the chapter of the next one
 * starts at that moment, so every paragraph's words sit on its own span of the timeline (for training data and for
 * editing). A value: each step returns the next state and the mark to add. tests/script-logic.test.ts covers it.
 */

export interface ScriptMark { title: string; say: string; atMs: number }

export interface ScriptState {
  paragraphs: readonly string[]
  /** The paragraph on screen; paragraphs.length once the last is done. */
  at: number
  /** True once the first paragraph's chapter has been placed (the take started reading). */
  started: boolean
}

/** Markdown's block markers that are not words: heading hashes, quotes, list bullets and numbers, emphasis marks. */
function plain(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/(\*\*|__|\*|_|`)(.+?)\1/g, '$2')
    .trim()
}

/** Paragraphs are separated by blank lines; code fences, rules and front matter are not read aloud, so they are left out. */
export function parseScript(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let current: string[] = []
  let fenced = false
  const flush = (): void => {
    const joined = current.join(' ').replace(/\s+/g, ' ').trim()
    if (joined) out.push(joined.slice(0, 2000))
    current = []
  }
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { flush(); fenced = !fenced; continue }
    if (fenced) continue
    if (/^\s*$/.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); continue }
    // A heading is its own paragraph.
    if (/^\s{0,3}#{1,6}\s/.test(line)) { flush(); current.push(plain(line)); flush(); continue }
    current.push(plain(line))
  }
  flush()
  return out.slice(0, 500)
}

/** A chapter title: the paragraph's first words, cut at a word under 60 characters. */
export function paragraphTitle(paragraph: string, max = 60): string {
  const text = paragraph.trim()
  if (text.length <= max) return text || 'Paragraph'
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}...`
}

export function startScript(paragraphs: readonly string[]): ScriptState {
  return { paragraphs, at: 0, started: false }
}

const markFor = (state: ScriptState, index: number, atMs: number): ScriptMark => ({
  title: `${index + 1}. ${paragraphTitle(state.paragraphs[index]!, 54)}`,
  say: state.paragraphs[index]!,
  atMs: Math.max(0, Math.round(atMs)),
})

/** The take began reading at atMs (Record, or the end of room tone): the first paragraph's chapter starts there. */
export function beginReading(state: ScriptState, atMs: number): { state: ScriptState; mark?: ScriptMark } {
  if (state.started || state.paragraphs.length === 0) return { state }
  return { state: { ...state, started: true }, mark: markFor(state, 0, atMs) }
}

/**
 * Space at atMs: the shown paragraph is done. The next paragraph's chapter starts now; after the last one a closing
 * chapter "End of script" starts, so the last paragraph's span ends where it was read. Nothing after that.
 */
export function advance(state: ScriptState, atMs: number): { state: ScriptState; mark?: ScriptMark } {
  if (!state.started || state.at >= state.paragraphs.length) return { state }
  const next = state.at + 1
  const moved = { ...state, at: next }
  if (next < state.paragraphs.length) return { state: moved, mark: markFor(state, next, atMs) }
  return { state: moved, mark: { title: 'End of script', say: '', atMs: Math.max(0, Math.round(atMs)) } }
}

/** "3 of 12", or "Done" past the last paragraph. */
export function progressText(state: ScriptState): string {
  if (state.paragraphs.length === 0) return 'No script'
  if (state.at >= state.paragraphs.length) return 'Done'
  return `${state.at + 1} of ${state.paragraphs.length}`
}

/** Script mode (web/src/script-logic.ts): paragraphs from Markdown or text, and the chapter each Space drops. */
import { describe, expect, it } from 'vitest'
import { advance, beginReading, paragraphTitle, parseScript, progressText, startScript, type ScriptMark } from '../web/src/script-logic.js'

const SCRIPT = [
  '---',
  '# Welcome',
  '',
  'This is the **first** paragraph,',
  'over two lines.',
  '',
  '- a point to make',
  '',
  '```',
  'const code = "not read aloud"',
  '```',
  '',
  'The last paragraph.',
  '',
].join('\n')

describe('parsing a script', () => {
  it('splits on blank lines, keeps headings as their own paragraph and drops code and rules', () => {
    expect(parseScript(SCRIPT)).toEqual(['Welcome', 'This is the first paragraph, over two lines.', 'a point to make', 'The last paragraph.'])
  })

  it('reads plain text and Windows line ends', () => {
    expect(parseScript('One.\r\n\r\nTwo\r\nand more.')).toEqual(['One.', 'Two and more.'])
    expect(parseScript('   \n\n')).toEqual([])
  })

  it('titles a paragraph by its first words', () => {
    expect(paragraphTitle('Short one.')).toBe('Short one.')
    const long = 'This paragraph is far too long to be a chapter title as it stands, so it is cut at a word.'
    const title = paragraphTitle(long)
    expect(title.length).toBeLessThanOrEqual(63)
    expect(title.endsWith('...')).toBe(true)
    expect(long.startsWith(title.slice(0, -3))).toBe(true)
  })
})

describe('reading through it', () => {
  it('drops a chapter at the start, at each Space, and closes after the last paragraph', () => {
    const marks: ScriptMark[] = []
    let state = startScript(['First.', 'Second.', 'Third.'])
    expect(advance(state, 100).mark).toBeUndefined()
    let step = beginReading(state, 8000)
    state = step.state
    marks.push(step.mark!)
    expect(beginReading(state, 9000).mark).toBeUndefined()
    for (const at of [15_000, 22_500, 30_000, 31_000]) {
      step = advance(state, at)
      state = step.state
      if (step.mark) marks.push(step.mark)
    }
    expect(marks).toEqual([
      { title: '1. First.', say: 'First.', atMs: 8000 },
      { title: '2. Second.', say: 'Second.', atMs: 15_000 },
      { title: '3. Third.', say: 'Third.', atMs: 22_500 },
      { title: 'End of script', say: '', atMs: 30_000 },
    ])
    expect(progressText(state)).toBe('Done')
  })

  it('says where the reader is', () => {
    expect(progressText(startScript([]))).toBe('No script')
    expect(progressText(startScript(['a', 'b']))).toBe('1 of 2')
    expect(beginReading(startScript([]), 0).mark).toBeUndefined()
  })
})

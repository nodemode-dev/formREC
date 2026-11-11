/** The transcripts client's logic that needs no browser. */
import { describe, expect, it } from 'vitest'
import {
  activeAt, clampPosition, correctWords, DEFAULT_PREFS, findWords, indexAt, plainText, readPrefs, skipTarget, stamp, transcriptFromVtt,
  wordsBySegment, type Word,
} from '../web/src/features/transcripts-logic.js'

const w = (text: string, startMs: number, endMs: number, extra: Partial<Word> = {}): Word => ({ text, startMs, endMs, ...extra })
const words = [w('Hello', 0, 400), w('um,', 450, 600, { filler: true }), w('the', 700, 800), w('Library', 800, 1200), w('view.', 1200, 1500), w('Next', 5000, 5400)]

describe('finding by time', () => {
  it('finds the last item started and the one playing', () => {
    expect(indexAt(words, -1)).toBe(-1)
    expect(indexAt(words, 750)).toBe(2)
    expect(indexAt(words, 99_999)).toBe(5)
    expect(activeAt(words, 1600)).toBe(-1)
    expect(activeAt(words, 1600, 200)).toBe(4)
    expect(activeAt([], 10)).toBe(-1)
  })
  it('groups words by segment', () => {
    const segs = [{ startMs: 0, endMs: 1500, text: '' }, { startMs: 5000, endMs: 5400, text: '' }]
    expect(wordsBySegment(words, segs)).toEqual([[0, 1, 2, 3, 4], [5]])
  })
})

describe('search inside a transcript', () => {
  it('matches words ignoring case, accents and punctuation, and phrases as runs', () => {
    expect(findWords(words, 'library')).toEqual([3])
    expect(findWords(words, 'the libr')).toEqual([2, 3])
    expect(findWords(words, 'view next')).toEqual([4, 5])
    expect(findWords(words, 'next view')).toEqual([])
    expect(findWords([w('Café', 0, 1)], 'cafe')).toEqual([0])
    expect(findWords(words, '  ')).toEqual([])
  })
})

describe('viewer controls', () => {
  it('skips silences only from inside one', () => {
    expect(skipTarget([{ startMs: 2000, endMs: 4000 }], 2500)).toBe(4000)
    expect(skipTarget([{ startMs: 2000, endMs: 4000 }], 4000)).toBeUndefined()
  })
  it('keeps captions on the stage and reads stored prefs defensively', () => {
    expect(clampPosition(-3, 9)).toEqual({ x: 0.1, y: 0.94 })
    expect(clampPosition(Number.NaN, 0.5)).toEqual({ x: 0.5, y: 0.5 })
    expect(readPrefs(null)).toEqual(DEFAULT_PREFS)
    expect(readPrefs('not json')).toEqual(DEFAULT_PREFS)
    expect(readPrefs(JSON.stringify({ captions: false, style: 'color', x: 0.2, y: 0.3, skip: true, language: 'es' }))).toEqual({ captions: false, style: 'color', x: 0.2, y: 0.3, skip: true, language: 'es' })
    expect(readPrefs(JSON.stringify({ style: '<script>', language: '../x', captions: 'yes' }))).toEqual(DEFAULT_PREFS)
  })
})

describe('corrections', () => {
  it('corrects one word, every same word, or deletes one', () => {
    const list = [w('form', 0, 1), w('rec', 1, 2), w('Form', 2, 3, { filler: true })]
    expect(correctWords(list, 0, ' FormRec ').map((x) => x.text)).toEqual(['FormRec', 'rec', 'Form'])
    const all = correctWords(list, 0, 'FormRec', true)
    expect(all.map((x) => x.text)).toEqual(['FormRec', 'rec', 'FormRec'])
    expect(all[2]!.filler).toBe(false)
    expect(correctWords(list, 1, '').map((x) => x.text)).toEqual(['form', 'Form'])
    expect(correctWords(list, 9, 'x')).toEqual(list)
  })
})

describe('text for the clipboard and demos', () => {
  it('stamps lines and names speakers when they change', () => {
    expect(stamp(3_725_000)).toBe('1:02:05')
    expect(plainText([{ startMs: 0, endMs: 1, text: 'Hi', speaker: 'Ana' }, { startMs: 61_000, endMs: 62_000, text: 'Again\nnow', speaker: 'Ana' }, { startMs: 62_000, endMs: 63_000, text: ' ' }]))
      .toBe('[0:00] Ana: Hi\n[1:01] Again now')
  })
  it('reads a demo\'s captions.vtt into timed words', () => {
    const t = transcriptFromVtt('WEBVTT\n\nstep-1\n00:00:01.000 --> 00:00:03.000 align:center\nOpen <b>the</b> Library\n\nbad\n00:00:05.000 --> 00:00:04.000\nno\n')
    expect(t.segments).toEqual([{ startMs: 1000, endMs: 3000, text: 'Open the Library' }])
    expect(t.words.map((x) => x.text)).toEqual(['Open', 'the', 'Library'])
    expect(t.words[0]!.startMs).toBe(1000)
    expect(t.words[2]!.endMs).toBe(3000)
  })
})

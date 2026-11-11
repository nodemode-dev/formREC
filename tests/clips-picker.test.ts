/**
 * The clips picker and the caption lines, as pure functions: sentences from word times, runs of whole sentences of
 * 15 to 60 seconds, the heuristic's signals (viewers, chapters, speech density), spans that never overlap, a person's
 * own span moved to sentence edges, the AI answer checked, and word-timed caption lines.
 */
import { describe, expect, it } from 'vitest'
import { wordCues } from '../src/features/clips/captions.js'
import {
  aiPrompt, parseAiPicks, pickHeuristic, runs, sentencesFromChapters, sentencesOf, snapPick, watched, type PickInput, type PickWord,
} from '../src/features/clips/picker.js'

/** n sentences of eight words, each lasting `len` ms, with `gap` ms between them. */
function talk(n: number, len = 5000, gap = 800): PickWord[] {
  const words: PickWord[] = []
  let t = 0
  for (let s = 0; s < n; s++) {
    for (let w = 0; w < 8; w++) words.push({ text: w === 7 ? `end${s}.` : `w${s}x${w}`, startMs: Math.round(t + (w * len) / 8), endMs: Math.round(t + ((w + 0.9) * len) / 8) })
    t += len + gap
  }
  return words
}

const OPTS = { count: 3, minMs: 15_000, maxMs: 60_000 }
const input = (words: PickWord[], extra: Partial<PickInput> = {}): PickInput => ({
  sentences: sentencesOf(words), chapters: [], heatmap: [], durationMs: (words[words.length - 1]?.endMs ?? 0) + 500, ...extra,
})

describe('sentences and runs', () => {
  it('ends a sentence at . ! ? or after a pause, and keeps the words', () => {
    const w: PickWord[] = [
      { text: 'Hello', startMs: 0, endMs: 300 }, { text: 'there!', startMs: 350, endMs: 700 },
      { text: 'no', startMs: 800, endMs: 1000 }, { text: 'full', startMs: 1050, endMs: 1300 }, { text: 'stop', startMs: 3000, endMs: 3300 },
    ]
    const s = sentencesOf(w)
    expect(s.map((x) => x.text)).toEqual(['Hello there!', 'no full', 'stop'])
    expect(s[0]!.terminal).toBe(true)
    expect(s[1]!.terminal).toBe(false)
    expect(s[0]).toMatchObject({ startMs: 0, endMs: 700, words: 2 })
  })

  it('gives only runs of whole sentences inside the limits', () => {
    const s = sentencesOf(talk(30))
    const all = runs(s, 15_000, 60_000)
    expect(all.length).toBeGreaterThan(50)
    for (const r of all) {
      expect(r.endMs - r.startMs).toBeGreaterThanOrEqual(15_000)
      expect(r.endMs - r.startMs).toBeLessThanOrEqual(60_000)
      expect(s.some((x) => x.startMs === r.startMs)).toBe(true)
      expect(s.some((x) => x.endMs === r.endMs)).toBe(true)
    }
  })

  it('uses chapters as the sentences when there are no words', () => {
    const s = sentencesFromChapters([{ title: 'A', say: 'First part.', startMs: 0, endMs: 20_000 }, { title: 'B', say: '', startMs: 20_000, endMs: 50_000 }])
    expect(s.map((x) => [x.startMs, x.endMs, x.text])).toEqual([[0, 20_000, 'First part.'], [20_000, 50_000, 'B']])
  })
})

describe('the heuristic', () => {
  it('keeps clips of 15 to 60 seconds that start and end at sentence edges and never overlap, in time order', () => {
    const w = talk(40)
    const picks = pickHeuristic(input(w), { ...OPTS, count: 4 })
    expect(picks).toHaveLength(4)
    const s = sentencesOf(w)
    for (const [i, p] of picks.entries()) {
      const d = p.endMs - p.startMs
      expect(d).toBeGreaterThanOrEqual(15_000)
      expect(d).toBeLessThanOrEqual(60_000)
      expect(s.some((x) => p.startMs <= x.startMs && x.startMs - p.startMs <= 160)).toBe(true)
      expect(s.some((x) => p.endMs >= x.endMs && p.endMs - x.endMs <= 310)).toBe(true)
      if (i > 0) expect(p.startMs).toBeGreaterThanOrEqual(picks[i - 1]!.endMs)
      expect(p.why.length).toBeGreaterThan(5)
    }
  })

  it('goes where viewers watched', () => {
    const w = talk(40)
    const duration = w[w.length - 1]!.endMs + 500
    const heat = new Array<number>(40).fill(0)
    for (let b = 30; b < 35; b++) heat[b] = 9
    for (let b = 0; b < 30; b++) heat[b] = 1
    const [pick] = pickHeuristic(input(w, { heatmap: heat }), { ...OPTS, count: 1 })
    const hot = { from: (30 / 40) * duration, to: (35 / 40) * duration }
    expect(pick!.startMs).toBeGreaterThan(hot.from - 25_000)
    expect(pick!.endMs).toBeLessThan(hot.to + 25_000)
    expect(pick!.why).toMatch(/viewers watched/)
    expect(watched(heat, duration, hot.from + 1000, hot.to - 1000)).toBeCloseTo(1, 5)
    expect(watched([], duration, 0, 1000)).toBeUndefined()
  })

  it('likes a run that starts where a chapter starts, and titles it with the chapter', () => {
    const w = talk(40)
    const s = sentencesOf(w)
    const at = s[20]!.startMs
    const picks = pickHeuristic(input(w, { chapters: [{ title: 'Pricing', startMs: at, endMs: at + 40_000 }] }), { ...OPTS, count: 1 })
    expect(picks[0]!.title).toBe('Pricing')
    expect(Math.abs(picks[0]!.startMs - at)).toBeLessThanOrEqual(160)
    expect(picks[0]!.why).toMatch(/chapter "Pricing"/)
  })

  it('prefers dense speech over sparse speech', () => {
    const dense = talk(10, 4000, 600)
    const offset = dense[dense.length - 1]!.endMs + 2000
    const sparse = talk(10, 9000, 600).map((x) => ({ ...x, startMs: x.startMs + offset, endMs: x.endMs + offset }))
    const [pick] = pickHeuristic(input([...dense, ...sparse]), { ...OPTS, count: 1 })
    expect(pick!.startMs).toBeLessThan(offset)
  })

  it('says it cannot make a clip when there is not enough speech', () => {
    expect(pickHeuristic(input(talk(2)), OPTS)).toEqual([])
  })
})

describe('a given span', () => {
  it('moves outward to sentence edges and into the limits', () => {
    const w = talk(30)
    const i = input(w)
    const p = snapPick(i, { startMs: 12_000, endMs: 30_000, title: 'Mine' }, OPTS)
    expect(p.title).toBe('Mine')
    expect(p.startMs).toBeLessThanOrEqual(12_000)
    expect(p.endMs - p.startMs).toBeGreaterThanOrEqual(15_000)
    const long = snapPick(i, { startMs: 0, endMs: 200_000 }, OPTS)
    expect(long.endMs - long.startMs).toBeLessThanOrEqual(60_000)
    const short = snapPick(i, { startMs: 20_000, endMs: 21_000 }, OPTS)
    expect(short.endMs - short.startMs).toBeGreaterThanOrEqual(15_000)
  })

  it('refuses a recording with too little speech', () => {
    expect(() => snapPick(input(talk(2)), { startMs: 0, endMs: 5000 }, OPTS)).toThrow(/not enough speech/)
  })
})

describe('the AI answer', () => {
  const i = input(talk(30))

  it('sends numbered sentences and the limits', () => {
    const text = aiPrompt(i, OPTS)
    expect(text).toContain('[0] 0:00 ')
    expect(text).toContain('15 to 60 seconds')
    expect(text).toContain('"from"')
  })

  it('uses valid picks, drops overlaps and bad numbers, and widens a single sentence to 15 seconds', () => {
    const answer = 'Here you go: [{"from":2,"to":6,"title":"One","why":"good"},{"from":5,"to":9,"title":"Overlaps"},{"from":99,"to":120},{"from":12,"to":12,"title":"Short"},{"from":14,"to":18,"title":"Two"}]'
    const out = parseAiPicks(answer, i, { ...OPTS, count: 3 })
    expect(out.map((x) => x.title)).toEqual(['One', 'Short'])
    for (const x of out) expect(x.endMs - x.startMs).toBeGreaterThanOrEqual(15_000)
    expect(parseAiPicks('no json here', i, OPTS)).toEqual([])
    expect(parseAiPicks('[1, 2', i, OPTS)).toEqual([])
  })
})

describe('caption lines', () => {
  it('makes short lines from word times, breaking at sentence ends and pauses, inside the span', () => {
    const w: PickWord[] = [
      ...'This is the first line of words.'.split(' ').map((text, k) => ({ text, startMs: 1000 + k * 300, endMs: 1250 + k * 300 })),
      ...'And then a new one starts here'.split(' ').map((text, k) => ({ text, startMs: 5000 + k * 300, endMs: 5250 + k * 300 })),
    ]
    const cues = wordCues(w, { startMs: 900, endMs: 8000 })
    expect(cues.length).toBeGreaterThanOrEqual(4)
    for (const c of cues) {
      expect(c.text.split(' ').length).toBeLessThanOrEqual(4)
      expect(c.text.length).toBeLessThanOrEqual(28)
      expect(c.endMs).toBeGreaterThan(c.startMs)
    }
    expect(cues[0]!.startMs).toBe(1000)
    expect(cues.map((c) => c.text).join(' ')).toBe('This is the first line of words. And then a new one starts here')
    const sentenceEnd = cues.find((c) => c.text.endsWith('words.'))!
    expect(cues[cues.indexOf(sentenceEnd) + 1]!.text.startsWith('And')).toBe(true)
    for (let k = 1; k < cues.length; k++) expect(cues[k]!.startMs).toBeGreaterThanOrEqual(cues[k - 1]!.endMs)
    expect(wordCues(w, { startMs: 5000, endMs: 8000 })[0]!.text).toBe('And then a new')
    expect(wordCues([], { startMs: 0, endMs: 1000 })).toEqual([])
  })
})

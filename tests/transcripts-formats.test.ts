/** Transcripts without a server: the schema, the VTT, SRT and TXT writers and readers, filler and silence detection, search. */
import { describe, expect, it } from 'vitest'
import { TranscriptSchema, type Word } from '../src/features/transcripts/schema.js'
import { parseCues, parsePlain, segmentsFromWords, sniff, spreadWords, srtTime, toSrt, toText, toVtt, transcriptFiles, vttTime } from '../src/features/transcripts/formats.js'
import { findSilences, isFiller, markFillers, skipTarget } from '../src/features/transcripts/detect.js'
import { parseWhisperJson } from '../src/features/transcripts/engine.js'
import { finish, fromCaptions, searchTranscripts, writeTranscript, readTranscript, FILES } from '../src/features/transcripts/store.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

const w = (text: string, startMs: number, endMs: number, extra: Partial<Word> = {}): Word => ({ text, startMs, endMs, ...extra })

describe('transcript schema', () => {
  it('accepts the shape the edit feature codes against and refuses bad values', () => {
    const t = { language: 'en', engine: 'whisper.cpp base', words: [w('Hi', 0, 300, { speaker: 'Ana', filler: false })], segments: [{ startMs: 0, endMs: 300, text: 'Hi' }], edited: false, translations: { es: [{ startMs: 0, endMs: 300, text: 'Hola' }] } }
    expect(TranscriptSchema.parse(t)).toEqual(t)
    expect(TranscriptSchema.safeParse({ ...t, language: 'English' }).success).toBe(false)
    expect(TranscriptSchema.safeParse({ ...t, words: [w('', 0, 1)] }).success).toBe(false)
    expect(TranscriptSchema.safeParse({ ...t, translations: { '../x': [] } }).success).toBe(false)
    expect(TranscriptSchema.safeParse({ ...t, edited: undefined }).success).toBe(false)
  })
})

describe('writers', () => {
  const segments = [
    { startMs: 0, endMs: 1500, text: 'Hello <b>there</b> & welcome', speaker: 'Ana' },
    { startMs: 1500, endMs: 3_725_042, text: 'Line --> two\n\nthree' },
    { startMs: 5, endMs: 5, text: 'empty span' },
  ]
  it('formats times as each format wants', () => {
    expect(vttTime(3_725_042)).toBe('01:02:05.042')
    expect(srtTime(3_725_042)).toBe('01:02:05,042')
    expect(vttTime(-5)).toBe('00:00:00.000')
  })
  it('writes WebVTT with voice spans and escaped text', () => {
    const vtt = toVtt(segments)
    expect(vtt.startsWith('WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.500\n<v Ana>Hello &lt;b&gt;there&lt;/b&gt; &amp; welcome')).toBe(true)
    expect(vtt).toContain('Line -&gt; two\nthree')
    expect(vtt).not.toContain('empty span')
  })
  it('writes SubRip numbered from 1 with commas', () => {
    expect(toSrt(segments)).toBe('1\n00:00:00,000 --> 00:00:01,500\nAna: Hello <b>there</b> & welcome\n\n2\n00:00:01,500 --> 01:02:05,042\nLine -> two\nthree\n')
  })
  it('writes text with stamps and the speaker when it changes', () => {
    expect(toText(segments)).toBe('[0:00] Ana: Hello <b>there</b> & welcome\n[0:01] Line -> two three\n')
    expect(toText(segments, { times: false })).toBe('Ana: Hello <b>there</b> & welcome\nLine -> two three\n')
  })
  it('round-trips through the readers', () => {
    const back = parseCues(toVtt(segments))
    expect(back[0]).toEqual({ startMs: 0, endMs: 1500, text: 'Hello <b>there</b> & welcome', speaker: 'Ana' })
    expect(parseCues(toSrt(segments))[1]).toEqual({ startMs: 1500, endMs: 3_725_042, text: 'Line -> two three' })
    expect(sniff(toVtt(segments))).toBe('vtt')
    expect(sniff(toSrt(segments))).toBe('srt')
    expect(sniff('just words')).toBe('txt')
  })
  it('drops tags from imported cues and skips broken ones', () => {
    const cues = parseCues('WEBVTT\n\nNOTE x\n\n00:01.000 --> 00:02.500\n<i>soft</i> <script>x</script>words\n\n00:05.000 --> 00:04.000\nbackwards\n\nbad --> times\nno')
    expect(cues).toEqual([{ startMs: 1000, endMs: 2500, text: 'soft xwords' }])
  })
  it('reads plain text with stamps, or shares the length out without them', () => {
    expect(parsePlain('[0:00] one\n[0:04] two', 10_000)).toEqual([{ startMs: 0, endMs: 4000, text: 'one' }, { startMs: 4000, endMs: 10_000, text: 'two' }])
    const even = parsePlain('aaa\nbbb', 8000)
    expect(even).toEqual([{ startMs: 0, endMs: 4000, text: 'aaa' }, { startMs: 4000, endMs: 8000, text: 'bbb' }])
  })
  it('spreads a cue over its words by length, ending on the cue end', () => {
    const words = spreadWords({ startMs: 1000, endMs: 2000, text: 'a bbb' })
    expect(words.map((x) => [x.text, x.startMs, x.endMs])).toEqual([['a', 1000, 1333], ['bbb', 1333, 2000]])
  })
  it('groups words into segments at sentence ends, pauses and speaker changes', () => {
    const words = [w('This', 0, 200), w('is', 200, 300), w('a', 300, 400), w('long', 400, 500), w('sentence', 500, 600), w('here.', 600, 700), w('Next', 800, 900), w('after', 3000, 3100), w('Bo', 3100, 3200, { speaker: 'B' })]
    expect(segmentsFromWords(words).map((s) => s.text)).toEqual(['This is a long sentence here.', 'Next', 'after', 'Bo'])
  })
  it('makes VTT, SRT and TXT, and a VTT and SRT per translation, all names the media route allows', () => {
    const t = finish({ language: 'en', engine: 'x', words: [w('Hi.', 0, 500)], edited: false })
    const files = transcriptFiles({ ...t, translations: { 'pt-br': [{ startMs: 0, endMs: 500, text: 'Oi.' }] } })
    expect(Object.keys(files).sort()).toEqual(['transcript-pt-br.srt', 'transcript-pt-br.vtt', 'transcript.srt', 'transcript.txt', 'transcript.vtt'])
    for (const name of Object.keys(files)) expect(FILES.test(name), name).toBe(true)
    for (const bad of ['transcript.json', 'transcripts.json', '../transcript.vtt', 'transcript-EN.vtt', 'transcript-x.vtt']) expect(FILES.test(bad), bad).toBe(false)
  })
})

describe('filler and silence detection', () => {
  it('marks filler sounds and stutters, not real doubles', () => {
    expect(isFiller('Um,')).toBe(true)
    expect(isFiller('umbrella')).toBe(false)
    const marked = markFillers([w('So', 0, 100), w('um,', 100, 300), w('I', 300, 400), w('I', 450, 500), w('had', 500, 600), w('had', 600, 700), w('wa-', 800, 900), w('wanted', 900, 1200)])
    expect(marked.filter((x) => x.filler).map((x) => x.text)).toEqual(['um,', 'I', 'wa-'])
    expect(marked[0]).not.toHaveProperty('filler')
  })
  it('keeps a person\'s own marks when asked', () => {
    expect(markFillers([w('um', 0, 1, { filler: false })], { keep: true })[0]!.filler).toBe(false)
    expect(markFillers([w('um', 0, 1, { filler: false })])[0]!.filler).toBe(true)
  })
  it('finds long gaps with padding, before, between and after the words', () => {
    const words = [w('a', 2000, 2500), w('b', 2600, 3000), w('c', 6000, 6500)]
    expect(findSilences(words, { durationMs: 9000 })).toEqual([{ startMs: 0, endMs: 1750 }, { startMs: 3250, endMs: 5750 }, { startMs: 6750, endMs: 9000 }])
    expect(findSilences(words, { minMs: 5000 })).toEqual([])
    expect(findSilences([])).toEqual([])
  })
  it('tells the player where to jump inside a silence', () => {
    const s = [{ startMs: 1000, endMs: 3000 }]
    expect(skipTarget(s, 1500)).toBe(3000)
    expect(skipTarget(s, 2990)).toBeUndefined()
    expect(skipTarget(s, 500)).toBeUndefined()
  })
  it('a finished transcript carries both', () => {
    const t = finish({ language: 'en', engine: 'x', words: [w('uh', 0, 200), w('hello', 4000, 4500)], edited: false })
    expect(t.words[0]!.filler).toBe(true)
    expect(t.silences).toEqual([{ startMs: 450, endMs: 3750 }])
  })
})

describe('whisper.cpp output', () => {
  it('reads word entries, joins punctuation, drops markers', () => {
    const r = parseWhisperJson({ result: { language: 'de' }, transcription: [
      { offsets: { from: 0, to: 300 }, text: ' Hallo' }, { offsets: { from: 300, to: 320 }, text: ',' },
      { offsets: { from: 400, to: 900 }, text: ' Welt' }, { offsets: { from: 900, to: 1900 }, text: '[BLANK_AUDIO]' }, { text: 'no offsets' },
    ] })
    expect(r).toEqual({ language: 'de', words: [w('Hallo,', 0, 320), w('Welt', 400, 900)] })
    expect(parseWhisperJson({}).language).toBe('en')
  })
})

describe('captions and search', () => {
  it('turns a walkthrough\'s captions into timed words and searches every transcript', async () => {
    const library = new Library(await tempDir())
    const base = { formrec: 1 as const, summary: '', createdAt: '2026-11-10T10:00:00.000Z', durationMs: 9000 }
    await library.save({ ...base, id: 'tour', title: 'The tour', source: 'agent', chapters: [
      { stepId: 'a', title: 'A', say: 'Open the Library view.', startMs: 0, endMs: 3000, code: [] },
      { stepId: 'b', title: 'B', say: '', startMs: 3000, endMs: 4000, code: [] },
      { stepId: 'c', title: 'C', say: 'Café crème is served.', startMs: 4000, endMs: 8000, code: [] },
    ] })
    await library.save({ ...base, id: 'other', title: 'Other', source: 'person', chapters: [] })
    const made = fromCaptions((await library.get('tour'))!)!
    expect(made.engine).toBe('walkthrough captions')
    expect(made.words[0]).toMatchObject({ text: 'Open', startMs: 0 })
    expect(made.words.at(-1)).toMatchObject({ text: 'served.', endMs: 8000 })
    await writeTranscript(library, 'tour', made)
    expect((await readTranscript(library, 'tour'))?.segments.length).toBeGreaterThan(0)
    expect(fromCaptions((await library.get('other'))!)).toBeUndefined()
    expect((await searchTranscripts(library, 'library')).map((h) => h.id)).toEqual(['tour'])
    expect((await searchTranscripts(library, 'cafe CREME'))[0]!.hits[0]!.startMs).toBe(4000)
    expect(await searchTranscripts(library, '"served open"')).toEqual([])
    expect((await searchTranscripts(library, 'other')).map((h) => h.id)).toEqual(['other'])
    expect(await searchTranscripts(library, '   ')).toEqual([])
    // An edit is seen by the next search (the cache follows the file).
    await writeTranscript(library, 'tour', finish({ language: 'en', engine: 'x', words: [w('Renamed', 0, 400)], edited: true }))
    expect(await searchTranscripts(library, 'library')).toEqual([])
    expect((await searchTranscripts(library, 'renamed')).map((h) => h.id)).toEqual(['tour'])
  })
})

/**
 * Translated demos: the shown steps' titles and words, the demo's title and the end card's words in a language the
 * recording's transcript has a translation for. The translating is the transcripts feature's (translateLines: the ai
 * provider, or none, which answers "not configured" cleanly); this file only chooses the lines and keeps the answer in
 * interactive.json beside the key of the words each line came from, so an edit to the original is not shown beside an
 * old translation (public.ts leaves such a line out). Hidden steps are never sent to a provider and never stored.
 */
import type { Library } from '../../store/library.js'
import { readTranscript } from '../transcripts/store.js'
import { NotConfigured, translateLines, translatorReady } from '../transcripts/translate.js'
import { InteractiveError, sourceKey, visibleSteps, type Demo, type Translation } from './model.js'
import { readDemo, writeDemo } from './store.js'

export interface LanguageState {
  code: string
  /** The demo has words in this language. */
  translated: boolean
  /** Some of those words no longer match the original (it was edited since). */
  stale: boolean
}

export interface TranslationState { language?: string; translatorReady: boolean; languages: LanguageState[] }

const keyOf = (s: { title: string; text: string }): string => sourceKey(s.title, s.text)

/** The languages the transcript has translations for, and what the demo has of each. */
export async function translationState(library: Library, id: string, demo: Demo | null): Promise<TranslationState> {
  const transcript = await readTranscript(library, id).catch(() => undefined)
  const codes = Object.keys(transcript?.translations ?? {}).sort()
  const shown = demo ? visibleSteps(demo) : []
  const languages = codes.map((code): LanguageState => {
    const t = demo?.translations?.[code]
    const stale = Boolean(t) && (shown.some((s) => t!.steps[s.id]?.src !== keyOf(s)) || Boolean(demo?.end && t!.end?.src !== keyOf(demo.end)))
    return { code, translated: Boolean(t), stale }
  })
  return { ...(transcript?.language ? { language: transcript.language } : {}), translatorReady: await translatorReady(), languages }
}

/** Make (or make again) the demo's words in `lang`, which the recording's transcript must already have. */
export async function translateDemo(library: Library, dataDir: string, id: string, lang: string): Promise<Demo> {
  const demo = await readDemo(library, id)
  if (!demo) throw new InteractiveError(404, 'this recording has no interactive demo yet; build it first')
  const transcript = await readTranscript(library, id).catch(() => undefined)
  if (!transcript?.translations || !Object.hasOwn(transcript.translations, lang)) {
    throw new InteractiveError(409, `the transcript has no translation into ${lang}; translate the transcript first (Transcript, Translate)`)
  }
  const shown = visibleSteps(demo)
  const lines: string[] = [demo.title]
  for (const s of shown) lines.push(s.title, s.text)
  if (demo.end) lines.push(demo.end.title, demo.end.text, demo.end.cta?.label ?? '')
  const asked = lines.map((l, i) => ({ l, i })).filter((x) => x.l.trim() !== '')
  let answers: string[]
  try {
    answers = await translateLines(asked.map((x) => x.l), lang, { dataDir, from: transcript.language })
  } catch (error) {
    if (error instanceof NotConfigured) throw new InteractiveError(409, error.message)
    throw error
  }
  const got = new Map(asked.map((x, k) => [x.i, answers[k]!]))
  const at = (i: number, fallback: string): string => got.get(i) ?? fallback
  let n = 1
  const steps: Translation['steps'] = {}
  for (const s of shown) {
    steps[s.id] = { title: at(n, s.title).slice(0, 200), text: at(n + 1, s.text).slice(0, 2000), src: keyOf(s) }
    n += 2
  }
  const end = demo.end
    ? { title: at(n, demo.end.title).slice(0, 200), text: at(n + 1, demo.end.text).slice(0, 2000), ...(demo.end.cta ? { cta: at(n + 2, demo.end.cta.label).slice(0, 60) } : {}), src: keyOf(demo.end) }
    : undefined
  const made: Translation = { title: at(0, demo.title).slice(0, 300), steps, ...(end ? { end } : {}), at: new Date().toISOString() }
  return writeDemo(library, id, { ...demo, language: transcript.language, translations: { ...(demo.translations ?? {}), [lang]: made } })
}

/** Take a language's words away. */
export async function dropTranslation(library: Library, id: string, lang: string): Promise<Demo> {
  const demo = await readDemo(library, id)
  if (!demo) throw new InteractiveError(404, 'this recording has no interactive demo yet; build it first')
  const { [lang]: _gone, ...rest } = demo.translations ?? {}
  const next: Demo = { ...demo }
  if (Object.keys(rest).length > 0) next.translations = rest
  else delete next.translations
  return writeDemo(library, id, next)
}

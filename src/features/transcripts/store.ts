/**
 * Where transcripts live: transcripts.json beside recording.json (the sidecar), and the files made from it
 * (transcript.vtt, transcript.srt, transcript.txt, transcript-<lang>.vtt/.srt) in the same folder, all written
 * atomically and privately. Settings in <data>/transcripts/settings.json. Search reads every sidecar, cached by mtime.
 */
import { readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite, type Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readFeatureJson, readSidecar, sidecarPath, writeFeatureJson, writeSidecar } from '../store.js'
import { videoSettings } from '../workspace/video-settings.js'
import { findSilences, markFillers } from './detect.js'
import { segmentsFromWords, spreadWords, transcriptFiles } from './formats.js'
import { SettingsSchema, TranscriptSchema, type Segment, type Settings, type Transcript, type Word } from './schema.js'

export const FEATURE = 'transcripts'
/** The files this feature adds to the media route (src/features/index.ts featureFile). */
export const FILES = /^transcript(-[a-z]{2,3}(-[a-z0-9]{2,8})?)?\.(vtt|srt|txt)$/

export async function readTranscript(library: Library, id: string): Promise<Transcript | undefined> {
  return readSidecar(library, id, FEATURE, TranscriptSchema)
}

/**
 * Build a whole transcript from words: fillers and silences marked, words sorted, segments grouped. Segments given
 * are kept (an import's cues, a walkthrough's captions) unless the words were edited.
 */
export function finish(input: {
  language: string
  engine: string
  words: readonly Word[]
  segments?: readonly Segment[]
  edited: boolean
  durationMs?: number
  translations?: Transcript['translations']
  keepFillerMarks?: boolean
}): Transcript {
  const sorted = [...input.words]
    .map((w) => ({ ...w, text: w.text.trim(), endMs: Math.max(w.startMs, w.endMs) }))
    .filter((w) => w.text !== '')
    .sort((a, b) => a.startMs - b.startMs)
  const words = markFillers(sorted, { keep: input.keepFillerMarks })
  const segments = input.segments ? [...input.segments] : segmentsFromWords(words)
  return TranscriptSchema.parse({
    language: input.language,
    engine: input.engine,
    words,
    segments,
    edited: input.edited,
    ...(input.translations && Object.keys(input.translations).length ? { translations: input.translations } : {}),
    silences: findSilences(words, { durationMs: input.durationMs }),
  })
}

/** Save the sidecar, then the files made from it; files of translations that are gone are removed. */
export async function writeTranscript(library: Library, id: string, t: Transcript): Promise<Transcript> {
  const saved = await writeSidecar(library, id, FEATURE, TranscriptSchema, t)
  const dir = library.folder(id)
  const files = transcriptFiles(saved)
  for (const [name, text] of Object.entries(files)) await atomicWrite(path.join(dir, name), text)
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (FILES.test(name) && !(name in files)) await rm(path.join(dir, name), { force: true })
  }
  searchCache.delete(id)
  return saved
}

export async function removeTranscript(library: Library, id: string): Promise<void> {
  const dir = library.folder(id)
  await rm(sidecarPath(library, id, FEATURE), { force: true })
  for (const name of await readdir(dir).catch(() => [] as string[])) if (FILES.test(name)) await rm(path.join(dir, name), { force: true })
  searchCache.delete(id)
}

/**
 * An agent's walkthrough already has its captions: each chapter's `say`, timed. Those become the transcript, with
 * word timings spread across each caption. Undefined when there is nothing said.
 */
export function fromCaptions(rec: Recording): Transcript | undefined {
  const cues = rec.chapters.filter((c) => c.say.trim() !== '' && c.endMs > c.startMs)
  if (cues.length === 0) return undefined
  // Long captions are split by sentence so each segment reads as a caption.
  const words = cues.flatMap((c) => spreadWords({ startMs: c.startMs, endMs: c.endMs, text: c.say.replace(/\s+/g, ' ').trim() }))
  return finish({ language: 'en', engine: 'walkthrough captions', words, edited: false, durationMs: rec.durationMs })
}

/** Apply a person's corrections: new words, with segments regrouped and translations dropped (they no longer match). */
export function corrected(old: Transcript | undefined, words: readonly Word[], opts: { language?: string; durationMs?: number } = {}): Transcript {
  return finish({
    language: opts.language ?? old?.language ?? 'en',
    engine: old?.engine ?? 'edited',
    words,
    edited: true,
    durationMs: opts.durationMs,
    keepFillerMarks: true,
  })
}

/**
 * Rename a speaker everywhere in one transcript: words, segments and every translation. The names are also kept
 * (`speakerNames`) so a new transcription of the recording gives the same names again. Renaming to a name another
 * speaker already has merges the two. Does not count as a correction (`edited` stays as it was).
 */
export function renameSpeaker(t: Transcript, from: string, to: string): Transcript {
  const swap = <T extends { speaker?: string }>(items: readonly T[]): T[] => items.map((x) => (x.speaker === from ? { ...x, speaker: to } : x))
  const names = { ...(t.speakerNames ?? {}) }
  const keys = Object.keys(names).filter((k) => names[k] === from)
  for (const k of keys.length ? keys : [from]) names[k] = to
  return TranscriptSchema.parse({
    ...t,
    words: swap(t.words),
    segments: swap(t.segments),
    ...(t.translations ? { translations: Object.fromEntries(Object.entries(t.translations).map(([lang, segs]) => [lang, swap(segs)])) } : {}),
    speakerNames: names,
  })
}

/** The speakers named in a transcript, in the order they first speak, with how many words each said. */
export function speakersOf(t: Transcript): { name: string; words: number }[] {
  const counts = new Map<string, number>()
  for (const w of t.words) if (w.speaker) counts.set(w.speaker, (counts.get(w.speaker) ?? 0) + 1)
  return [...counts].map(([name, words]) => ({ name, words }))
}

/** Words said while recording (live captions) as a draft transcript, until the full pass after saving replaces it. */
export function draftFrom(words: readonly Word[], opts: { language: string; durationMs?: number }): Transcript {
  return { ...finish({ language: opts.language, engine: 'live captions (draft)', words, edited: false, durationMs: opts.durationMs }), draft: true }
}

export async function readSettings(dataDir: string): Promise<Settings> {
  return (await readFeatureJson(dataDir, FEATURE, 'settings', SettingsSchema).catch(() => undefined)) ?? SettingsSchema.parse({})
}

export async function writeSettings(dataDir: string, value: Settings): Promise<Settings> {
  return writeFeatureJson(dataDir, FEATURE, 'settings', SettingsSchema, value)
}

/**
 * Whether this recording's transcript is hidden from viewers (share pages and embeds ask this). The setting is the
 * recording's own, taken from the workspace's default when it was saved (workspace/video-settings.ts, transcriptShown).
 */
export async function transcriptHidden(library: Library, id: string): Promise<boolean> {
  return !(await videoSettings(library, id)).transcriptShown
}

export interface SearchHit { id: string; title: string; hits: { startMs: number; text: string }[] }

const searchCache = new Map<string, { mtimeMs: number; t: Transcript }>()

function fold(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
}

/**
 * Recordings whose transcript (or translation) holds every word of the query, or the exact phrase in quotes, with up
 * to `perRecording` matching segments each. Titles match too, so this is the library's whole search when it wants.
 */
export async function searchTranscripts(library: Library, query: string, opts: { limit?: number; perRecording?: number } = {}): Promise<SearchHit[]> {
  const q = fold(query.trim()).slice(0, 200)
  if (!q) return []
  const phrase = /^"(.+)"$/.exec(q)?.[1]
  const terms = phrase ? [phrase] : q.split(/\s+/).filter(Boolean)
  const limit = opts.limit ?? 50
  const per = opts.perRecording ?? 5
  const out: SearchHit[] = []
  for (const rec of await library.list()) {
    let t: Transcript | undefined
    try {
      const file = sidecarPath(library, rec.id, FEATURE)
      const info = await stat(file).catch(() => undefined)
      if (info) {
        const cached = searchCache.get(rec.id)
        if (cached && cached.mtimeMs === info.mtimeMs) t = cached.t
        else {
          t = await readTranscript(library, rec.id)
          if (t) searchCache.set(rec.id, { mtimeMs: info.mtimeMs, t })
        }
      }
    } catch {
      t = undefined
    }
    const segments = [...(t?.segments ?? []), ...Object.values(t?.translations ?? {}).flat()]
    const all = fold([rec.title, ...segments.map((s) => s.text)].join('\n'))
    if (!terms.every((term) => all.includes(term))) continue
    const hits = segments
      .filter((s) => terms.some((term) => fold(s.text).includes(term)))
      .slice(0, per)
      .map((s) => ({ startMs: s.startMs, text: s.text }))
    out.push({ id: rec.id, title: rec.title, hits })
    if (out.length >= limit) break
  }
  return out
}

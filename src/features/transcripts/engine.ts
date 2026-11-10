/**
 * The local transcription engine: whisper.cpp, found at run time (FORMREC_WHISPER, or `whisper-cli`, `whisper-cpp` or
 * `main` on PATH), with FFmpeg turning a track into the 16 kHz mono WAV whisper reads. Models live in
 * <data>/transcripts/models and are downloaded only when the person asks, checked against a pinned SHA-256.
 * Nothing here talks to a network except the opt-in model download.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, constants, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { planDevice, probeCapabilities, threadsFor, type Capabilities, type Device } from './capabilities.js'
import { spreadWords } from './formats.js'
import { MODELS, MODEL_NAMES, modelUrl, type ModelName, type ModelSpec } from './models.js'
import type { Word } from './schema.js'
import { isKept, loadKeptRanges, type Span } from '../../studio/meta.js'
import type { Library } from '../../store/library.js'

/**
 * The words that stay in a transcript: those said in the recording's kept ranges (src/studio/meta.ts keptRanges).
 * Footage trimmed with Live Rewind is kept on disk but skipped by the player and left out of every copy, so what was
 * said there is not in the transcript (or its captions, search and the AI material built on it). Times stay on the
 * recording's timeline, where the player shows them.
 */
export function keptWords<W extends { startMs: number; endMs: number }>(words: readonly W[], kept: readonly Span[]): W[] {
  return words.filter((w) => isKept(kept, w.startMs, w.endMs))
}

/** keptWords for a recording in the library (reads its studio.json). */
export async function keptWordsOf<W extends { startMs: number; endMs: number }>(library: Library, rec: { id: string; durationMs: number }, words: readonly W[]): Promise<W[]> {
  return keptWords(words, await loadKeptRanges(library, rec))
}

/** The pinned models (models.ts): every size from tiny to large-v3-turbo, the .en variants and small.en-tdrz. */
export { MODELS, MODEL_NAMES, isModelName, type ModelName } from './models.js'
export const MODEL_URL = modelUrl

/** The languages whisper transcribes (its own list, with names people read). */
export const LANGUAGES: [string, string][] = [
  ['en', 'English'], ['zh', 'Chinese'], ['de', 'German'], ['es', 'Spanish'], ['ru', 'Russian'], ['ko', 'Korean'], ['fr', 'French'],
  ['ja', 'Japanese'], ['pt', 'Portuguese'], ['tr', 'Turkish'], ['pl', 'Polish'], ['ca', 'Catalan'], ['nl', 'Dutch'], ['ar', 'Arabic'],
  ['sv', 'Swedish'], ['it', 'Italian'], ['id', 'Indonesian'], ['hi', 'Hindi'], ['fi', 'Finnish'], ['vi', 'Vietnamese'], ['he', 'Hebrew'],
  ['uk', 'Ukrainian'], ['el', 'Greek'], ['ms', 'Malay'], ['cs', 'Czech'], ['ro', 'Romanian'], ['da', 'Danish'], ['hu', 'Hungarian'],
  ['ta', 'Tamil'], ['no', 'Norwegian'], ['th', 'Thai'], ['ur', 'Urdu'], ['hr', 'Croatian'], ['bg', 'Bulgarian'], ['lt', 'Lithuanian'],
  ['la', 'Latin'], ['mi', 'Maori'], ['ml', 'Malayalam'], ['cy', 'Welsh'], ['sk', 'Slovak'], ['te', 'Telugu'], ['fa', 'Persian'],
  ['lv', 'Latvian'], ['bn', 'Bengali'], ['sr', 'Serbian'], ['az', 'Azerbaijani'], ['sl', 'Slovenian'], ['kn', 'Kannada'],
  ['et', 'Estonian'], ['mk', 'Macedonian'], ['br', 'Breton'], ['eu', 'Basque'], ['is', 'Icelandic'], ['hy', 'Armenian'],
  ['ne', 'Nepali'], ['mn', 'Mongolian'], ['bs', 'Bosnian'], ['kk', 'Kazakh'], ['sq', 'Albanian'], ['sw', 'Swahili'],
  ['gl', 'Galician'], ['mr', 'Marathi'], ['pa', 'Punjabi'], ['si', 'Sinhala'], ['km', 'Khmer'], ['yo', 'Yoruba'], ['so', 'Somali'],
  ['af', 'Afrikaans'], ['ka', 'Georgian'], ['be', 'Belarusian'], ['tg', 'Tajik'], ['gu', 'Gujarati'], ['am', 'Amharic'],
  ['lo', 'Lao'], ['uz', 'Uzbek'], ['ps', 'Pashto'], ['mt', 'Maltese'], ['my', 'Burmese'], ['tl', 'Tagalog'], ['yue', 'Cantonese'],
]

export interface EngineResult { language: string; words: Word[]; /** What the device choice came to, when it needs saying. */ note?: string }
/** How one transcription runs (Settings, Transcripts): the GPU choice, threads, translation, tinydiarize. */
export interface RunOptions { language: string; model: ModelName; signal?: AbortSignal; device?: Device; threads?: number; translate?: boolean; tdrz?: boolean }
export interface Engine {
  /** "whisper.cpp" or a test's name; written to the transcript's `engine`. */
  name: string
  /** Turn one media file into timed words. `onProgress` gets 0..1. */
  transcribe(media: string, opts: RunOptions, onProgress: (p: number) => void): Promise<EngineResult>
}

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK)
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/** The whisper.cpp command line, if this computer has one. */
export async function findWhisper(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const named = env['FORMREC_WHISPER']
  if (named) return (await executable(named)) ? named : undefined
  const dirs = (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)
  const ext = os.platform() === 'win32' ? ['.exe', ''] : ['']
  for (const name of ['whisper-cli', 'whisper-cpp', 'main']) {
    for (const dir of dirs) {
      for (const e of ext) {
        const file = path.join(dir, name + e)
        if (!(await executable(file))) continue
        // `main` is a common name: only take it from a folder that looks like whisper.cpp's.
        if (name === 'main' && !/whisper/i.test(dir)) continue
        return file
      }
    }
  }
  return undefined
}

/** whisper.cpp's streaming binary (examples/stream; it listens to a microphone itself), if this computer has one. */
export async function findWhisperStream(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const named = env['FORMREC_WHISPER_STREAM']
  if (named) return (await executable(named)) ? named : undefined
  const ext = os.platform() === 'win32' ? ['.exe', ''] : ['']
  for (const dir of (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)) {
    for (const e of ext) {
      const file = path.join(dir, `whisper-stream${e}`)
      if (await executable(file)) return file
    }
  }
  return undefined
}

export async function findFfmpeg(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const named = env['FORMREC_FFMPEG']
  if (named) return (await executable(named)) ? named : undefined
  for (const dir of (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)) {
    for (const e of os.platform() === 'win32' ? ['.exe'] : ['']) {
      const file = path.join(dir, `ffmpeg${e}`)
      if (await executable(file)) return file
    }
  }
  return undefined
}

export function modelsDir(dataDir: string): string {
  return path.join(dataDir, 'transcripts', 'models')
}

export async function modelPresent(dataDir: string, name: ModelName): Promise<boolean> {
  const info = await stat(path.join(modelsDir(dataDir), MODELS[name].file)).catch(() => undefined)
  return info?.isFile() === true && info.size === MODELS[name].bytes
}

/** The downloaded models, smallest first. */
export async function presentModels(dataDir: string): Promise<ModelName[]> {
  const present: ModelName[] = []
  for (const name of MODEL_NAMES) if (await modelPresent(dataDir, name)) present.push(name)
  return present.sort((a, b) => MODELS[a].bytes - MODELS[b].bytes)
}

/** What the installed build can do: read by running it once with the smallest downloaded model (unknown without one). */
export async function capabilitiesFor(dataDir: string, whisper: string): Promise<Capabilities> {
  const smallest = (await presentModels(dataDir))[0]
  return probeCapabilities(whisper, smallest ? path.join(modelsDir(dataDir), MODELS[smallest].file) : undefined)
}

/** Bytes of an unfinished download (the .part file), 0 when there is none. */
export async function modelPartial(dataDir: string, name: ModelName): Promise<number> {
  const info = await stat(`${path.join(modelsDir(dataDir), MODELS[name].file)}.part`).catch(() => undefined)
  return info?.isFile() === true ? info.size : 0
}

/** Delete a downloaded model (and any unfinished download of it); false when there was nothing to delete. */
export async function deleteModel(dataDir: string, name: ModelName): Promise<boolean> {
  const file = path.join(modelsDir(dataDir), MODELS[name].file)
  const had = (await stat(file).catch(() => undefined)) !== undefined || (await modelPartial(dataDir, name)) > 0
  await rm(file, { force: true })
  await rm(`${file}.part`, { force: true })
  return had
}

async function digests(file: string): Promise<{ sha1: string; sha256: string }> {
  const one = createHash('sha1')
  const two = createHash('sha256')
  for await (const chunk of createReadStream(file)) {
    one.update(chunk as Buffer)
    two.update(chunk as Buffer)
  }
  return { sha1: one.digest('hex'), sha256: two.digest('hex') }
}

export async function sha256(file: string): Promise<string> {
  return (await digests(file)).sha256
}

/** The model is not the one pinned: its .part is deleted (a cut connection keeps it, to be resumed). */
class ModelRejected extends Error {}

/** What a download must come to: its size, and the checksums the project publishes (either or both). */
export interface Pinned { bytes: number; sha256?: string; sha1?: string }

/**
 * Download a model into the data folder: to a .part file, then checked for size, SHA-1 (whisper.cpp's models README)
 * and SHA-256 (Hugging Face's LFS id) and renamed. A cut connection keeps the .part file, and the next call asks the
 * host for the rest with a Range header (a host that sends everything again starts over). A file that is too large
 * or does not match is deleted and the download fails. `fetchImpl` is for tests.
 */
export async function downloadModel(
  dataDir: string,
  name: ModelName,
  onProgress: (p: number) => void,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal; expect?: Pinned; url?: string } = {},
): Promise<string> {
  const want: Pinned = opts.expect ?? MODELS[name]
  const dir = modelsDir(dataDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const final = path.join(dir, MODELS[name].file)
  const part = `${final}.part`
  let have = await modelPartial(dataDir, name)
  if (have > want.bytes) {
    await rm(part, { force: true })
    have = 0
  }
  try {
    if (have < want.bytes) {
      const res = await (opts.fetchImpl ?? fetch)(opts.url ?? modelUrl(name), {
        signal: opts.signal,
        redirect: 'follow',
        ...(have > 0 ? { headers: { Range: `bytes=${have}-` } } : {}),
      })
      if (res.status === 416) throw new ModelRejected('the host would not resume the download; it starts again next time')
      if (!res.ok || !res.body) throw new Error(`the model download failed (${res.status})`)
      // 206 is the rest of the file; 200 is all of it again.
      const resumed = res.status === 206 && have > 0
      let seen = resumed ? have : 0
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          seen += chunk.byteLength
          if (seen > want.bytes) {
            ctl.error(new ModelRejected('the model is larger than expected'))
            return
          }
          onProgress(Math.min(0.99, seen / want.bytes))
          ctl.enqueue(chunk)
        },
      })
      await pipeline(
        Readable.fromWeb(res.body.pipeThrough(counter) as import('node:stream/web').ReadableStream),
        createWriteStream(part, { mode: 0o600, flags: resumed ? 'a' : 'w' }),
      )
    }
    const size = (await stat(part)).size
    if (size < want.bytes) throw new Error(`the download stopped at ${size} of ${want.bytes} bytes; start it again to continue`)
    if (size !== want.bytes) throw new ModelRejected(`the model has ${size} bytes, not ${want.bytes}`)
    const sums = await digests(part)
    if (want.sha1 && sums.sha1 !== want.sha1) throw new ModelRejected(`the model's checksum (SHA-1) ${sums.sha1} is not the pinned ${want.sha1}`)
    if (want.sha256 && sums.sha256 !== want.sha256) throw new ModelRejected(`the model's checksum ${sums.sha256} is not the pinned ${want.sha256}`)
    await rename(part, final)
  } catch (error) {
    if (error instanceof ModelRejected) await rm(part, { force: true })
    throw error
  }
  onProgress(1)
  return final
}

export function run(cmd: string, args: string[], opts: { signal?: AbortSignal; onStderr?: (line: string) => void }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], signal: opts.signal })
    let tail = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      tail = (tail + chunk).slice(-4000)
      for (const line of chunk.split(/\r?\n|\r/)) if (line) opts.onStderr?.(line)
    })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited with ${code}: ${tail.trim().split('\n').slice(-3).join(' ')}`))))
  })
}

/** whisper.cpp's JSON (-oj with -ml 1 -sow: one word per entry) to words. */
export function parseWhisperJson(json: unknown, opts: { tdrz?: boolean } = {}): EngineResult {
  const data = json as { result?: { language?: string }; transcription?: { offsets?: { from?: number; to?: number }; text?: string; speaker_turn_next?: boolean }[] }
  const words: Word[] = []
  // tinydiarize: segments (not words) carry `speaker_turn_next`; the speaker changes after such a segment.
  let speaker = 1
  for (const item of data.transcription ?? []) {
    const text = (item.text ?? '').trim()
    const from = item.offsets?.from
    const to = item.offsets?.to
    if (!text || typeof from !== 'number' || typeof to !== 'number') continue
    if (opts.tdrz) {
      const spoken = text.replace(/\[SPEAKER_TURN\]/g, '').trim()
      if (spoken && !/^\[[^\]]*\]$|^\([^)]*\)$/.test(spoken)) {
        words.push(...spreadWords({ startMs: Math.max(0, from), endMs: Math.max(from, to), text: spoken, speaker: `Speaker ${speaker}` }))
      }
      if (item.speaker_turn_next === true || /\[SPEAKER_TURN\]/.test(text)) speaker = speaker === 1 ? 2 : 1
      continue
    }
    // Whisper's markers ([BLANK_AUDIO], [Music]) are not words.
    if (/^\[[^\]]*\]$|^\([^)]*\)$/.test(text)) continue
    const prev = words[words.length - 1]
    // A piece that starts with punctuation belongs to the word before it.
    if (prev && /^[,.;:!?%)'"]/.test(text) && !/\s/.test(text)) {
      words[words.length - 1] = { ...prev, text: (prev.text + text).slice(0, 200), endMs: Math.max(prev.endMs, to) }
      continue
    }
    words.push({ text: text.slice(0, 200), startMs: Math.max(0, from), endMs: Math.max(from, to) })
  }
  const language = (data.result?.language ?? 'en').toLowerCase()
  return { language: /^[a-z]{2,3}$/.test(language) ? language : 'en', words }
}

/** whisper.cpp through FFmpeg: the real engine. */
export function whisperEngine(dataDir: string, env: NodeJS.ProcessEnv = process.env): Engine {
  return {
    name: 'whisper.cpp',
    async transcribe(media, opts, onProgress) {
      const whisper = await findWhisper(env)
      if (!whisper) throw new Error('whisper.cpp is not installed: install whisper-cli (for example `brew install whisper-cpp`) or set FORMREC_WHISPER')
      const ffmpeg = await findFfmpeg(env)
      if (!ffmpeg) throw new Error('FFmpeg is not installed: whisper.cpp needs it to read the recording')
      const model = path.join(modelsDir(dataDir), MODELS[opts.model].file)
      if (!(await modelPresent(dataDir, opts.model))) throw new Error(`the ${opts.model} model is not downloaded: download it in Settings, Transcripts`)
      const spec: ModelSpec = MODELS[opts.model]
      if (opts.translate && spec.englishOnly) throw new Error(`the ${opts.model} model only knows English, so it cannot translate: choose a model without ".en" in Settings, Transcripts`)
      if (opts.tdrz && !spec.tdrz) throw new Error('speaker turns need the small.en-tdrz model: download it in Settings, Transcripts')
      const work = await mkdtemp(path.join(os.tmpdir(), 'formrec-whisper-'))
      try {
        const wav = path.join(work, 'audio.wav')
        await run(ffmpeg, ['-nostdin', '-v', 'error', '-y', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], { signal: opts.signal })
        onProgress(0.05)
        const out = path.join(work, 'out')
        const plan = planDevice(await capabilitiesFor(dataDir, whisper), opts.device ?? 'auto', threadsFor(opts.threads ?? 0))
        const language = spec.englishOnly ? 'en' : opts.language
        const args = [
          '-m', model, '-f', wav, '-l', language, '-oj', '-of', out, '-pp', ...plan.args,
          // Words one by one for the editor; tinydiarize keeps whisper's own segments, where it marks the turns.
          ...(opts.tdrz ? ['-tdrz'] : ['-ml', '1', '-sow']),
          ...(opts.translate ? ['-tr'] : []),
        ]
        await run(whisper, args, {
          signal: opts.signal,
          onStderr: (line) => {
            const m = /progress\s*=\s*(\d+)%/.exec(line)
            if (m) onProgress(0.05 + (Number(m[1]) / 100) * 0.9)
          },
        })
        const result = parseWhisperJson(JSON.parse(await readFile(`${out}.json`, 'utf8')), { tdrz: opts.tdrz })
        onProgress(1)
        return plan.note ? { ...result, note: plan.note } : result
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
  }
}

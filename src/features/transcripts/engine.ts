/**
 * The local transcription engine: whisper.cpp, found at run time (FORMREC_WHISPER, or `whisper-cli`, `whisper-cpp` or
 * `main` on PATH), with FFmpeg turning a track into the 16 kHz mono WAV whisper reads. Models live in
 * <data>/transcripts/models and are downloaded only when the person asks, checked against a pinned SHA-256.
 * Nothing here talks to a network except the opt-in model download.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, constants, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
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

/**
 * The multilingual ggml models from the whisper.cpp project (MIT), pinned by size and SHA-256 (the Git LFS object id
 * Hugging Face reports for ggerganov/whisper.cpp, checked on 2026-11-10).
 */
export const MODELS = {
  tiny: { file: 'ggml-tiny.bin', bytes: 77_691_713, sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21' },
  base: { file: 'ggml-base.bin', bytes: 147_951_465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe' },
} as const
export type ModelName = keyof typeof MODELS
export const MODEL_URL = (name: ModelName): string => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODELS[name].file}`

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

export interface EngineResult { language: string; words: Word[] }
export interface Engine {
  /** "whisper.cpp" or a test's name; written to the transcript's `engine`. */
  name: string
  /** Turn one media file into timed words. `onProgress` gets 0..1. */
  transcribe(media: string, opts: { language: string; model: ModelName; signal?: AbortSignal }, onProgress: (p: number) => void): Promise<EngineResult>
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

export async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

/**
 * Download a model into the data folder: to a .part file, checked for size and SHA-256, then renamed. A file that does
 * not match is deleted and the download fails. `fetchImpl` is for tests.
 */
export async function downloadModel(
  dataDir: string,
  name: ModelName,
  onProgress: (p: number) => void,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal; expect?: { bytes: number; sha256: string }; url?: string } = {},
): Promise<string> {
  const want = opts.expect ?? MODELS[name]
  const dir = modelsDir(dataDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const final = path.join(dir, MODELS[name].file)
  const part = `${final}.part`
  const res = await (opts.fetchImpl ?? fetch)(opts.url ?? MODEL_URL(name), { signal: opts.signal, redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`the model download failed (${res.status})`)
  let seen = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      seen += chunk.byteLength
      if (seen > want.bytes) {
        ctl.error(new Error('the model is larger than expected'))
        return
      }
      onProgress(Math.min(0.99, seen / want.bytes))
      ctl.enqueue(chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter) as import('node:stream/web').ReadableStream), createWriteStream(part, { mode: 0o600 }))
    const size = (await stat(part)).size
    if (size !== want.bytes) throw new Error(`the model has ${size} bytes, not ${want.bytes}`)
    const sum = await sha256(part)
    if (sum !== want.sha256) throw new Error(`the model's checksum ${sum} is not the pinned ${want.sha256}`)
    await rename(part, final)
  } catch (error) {
    await rm(part, { force: true })
    throw error
  }
  onProgress(1)
  return final
}

function run(cmd: string, args: string[], opts: { signal?: AbortSignal; onStderr?: (line: string) => void }): Promise<void> {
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
export function parseWhisperJson(json: unknown): EngineResult {
  const data = json as { result?: { language?: string }; transcription?: { offsets?: { from?: number; to?: number }; text?: string }[] }
  const words: Word[] = []
  for (const item of data.transcription ?? []) {
    const text = (item.text ?? '').trim()
    const from = item.offsets?.from
    const to = item.offsets?.to
    if (!text || typeof from !== 'number' || typeof to !== 'number') continue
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
      const work = await import('node:fs/promises').then((fs) => fs.mkdtemp(path.join(os.tmpdir(), 'formrec-whisper-')))
      try {
        const wav = path.join(work, 'audio.wav')
        await run(ffmpeg, ['-nostdin', '-v', 'error', '-y', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], { signal: opts.signal })
        onProgress(0.05)
        const out = path.join(work, 'out')
        const threads = String(Math.max(1, Math.min(8, os.cpus().length - 1)))
        await run(whisper, ['-m', model, '-f', wav, '-l', opts.language, '-oj', '-of', out, '-ml', '1', '-sow', '-pp', '-t', threads], {
          signal: opts.signal,
          onStderr: (line) => {
            const m = /progress\s*=\s*(\d+)%/.exec(line)
            if (m) onProgress(0.05 + (Number(m[1]) / 100) * 0.9)
          },
        })
        const result = parseWhisperJson(JSON.parse(await readFile(`${out}.json`, 'utf8')))
        onProgress(1)
        return result
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
  }
}

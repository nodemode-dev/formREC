/**
 * Live captions while recording (the studio's toggle). Two ways, in this order:
 *  1. whisper.cpp's streaming binary (`whisper-stream`, FORMREC_WHISPER_STREAM), when it is installed: started here, it
 *     listens to the computer's own microphone (SDL), and its lines are read back by polling;
 *  2. chunks: about every 3 seconds the studio posts the last ~8 seconds of the microphone as 16 kHz mono PCM
 *     (signed 16-bit little endian) and whisper-cli reads it, so the studio's own chosen microphone is what is heard.
 * With neither a whisper.cpp binary nor a downloaded model there are no live captions, and `liveStatus` says why in
 * words. Everything runs on this computer; the routes are on the loopback server behind the token.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { capabilitiesFor, findWhisper, findWhisperStream, modelsDir, parseWhisperJson, presentModels, run, type EngineResult } from './engine.js'
import { UNKNOWN_CAPABILITIES, planDevice, threadsFor } from './capabilities.js'
import { MODELS, QUICK_ORDER, type ModelName } from './models.js'
import type { Settings } from './schema.js'

export const LIVE_RATE = 16_000
/** The most audio one chunk may hold: 12 s of 16-bit mono (the studio sends about 8 s). */
export const LIVE_MAX_BYTES = 12 * LIVE_RATE * 2

export interface LiveStatus {
  /** stream: whisper-stream; chunked: whisper-cli on posted audio; none: no live captions on this computer. */
  mode: 'stream' | 'chunked' | 'none'
  model?: ModelName
  /** What to tell the person (always set when mode is none). */
  message: string
}

/** The model for live captions: the one chosen in Settings, else the smallest quick model that is downloaded. */
export function liveModel(settings: Pick<Settings, 'liveModel'>, present: readonly ModelName[]): ModelName | undefined {
  if (settings.liveModel !== 'auto' && present.includes(settings.liveModel as ModelName)) return settings.liveModel as ModelName
  return QUICK_ORDER.find((m) => present.includes(m)) ?? present.find((m) => !MODELS[m].tdrz)
}

export async function liveStatus(dataDir: string, settings: Settings, env: NodeJS.ProcessEnv = process.env): Promise<LiveStatus> {
  const [whisper, stream, present] = await Promise.all([findWhisper(env), findWhisperStream(env), presentModels(dataDir)])
  const model = liveModel(settings, present)
  if (!whisper && !stream) {
    return { mode: 'none', message: 'Live captions need whisper.cpp, which is not installed on this computer. Install whisper-cli (for example brew install whisper-cpp) and download a model in Settings, Transcripts.' }
  }
  if (!model) return { mode: 'none', message: 'Live captions need a whisper.cpp model: download Tiny or Base in Settings, Transcripts.' }
  if (stream) return { mode: 'stream', model, message: 'Live captions use whisper-stream and the computer\'s default microphone.' }
  return { mode: 'chunked', model, message: 'Live captions are made every few seconds from the last few seconds of your microphone.' }
}

/** A WAV file around 16 kHz mono 16-bit PCM, which is what whisper-cli reads. */
export function wavFromPcm(pcm: Buffer, rate = LIVE_RATE): Buffer {
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + pcm.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([head, pcm])
}

const busy = new Set<string>()

export class LiveBusy extends Error {}

/**
 * Words in one posted chunk, with times from the chunk's start. One chunk at a time per data folder: a chunk that
 * arrives while the last is still being read is refused (LiveBusy) rather than queued behind it, so captions never
 * fall behind the speaker.
 */
export async function transcribeChunk(
  dataDir: string,
  settings: Settings,
  pcm: Buffer,
  opts: { language: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<EngineResult & { model: ModelName }> {
  const env = opts.env ?? process.env
  const status = await liveStatus(dataDir, settings, env)
  if (status.mode === 'none' || !status.model) throw new Error(status.message)
  const whisper = await findWhisper(env)
  if (!whisper) throw new Error('Live captions with posted audio need whisper-cli, which was not found.')
  if (pcm.length < LIVE_RATE) throw new Error('that is less than half a second of sound')
  if (pcm.length > LIVE_MAX_BYTES) throw new Error('that is more than 12 seconds of sound')
  if (busy.has(dataDir)) throw new LiveBusy('still reading the last chunk')
  busy.add(dataDir)
  const work = await mkdtemp(path.join(os.tmpdir(), 'formrec-live-'))
  try {
    const wav = path.join(work, 'chunk.wav')
    await writeFile(wav, wavFromPcm(pcm), { mode: 0o600 })
    const model = status.model
    const spec = MODELS[model]
    const plan = planDevice(await capabilitiesFor(dataDir, whisper), settings.device, threadsFor(settings.threads))
    const out = path.join(work, 'out')
    const language = spec.englishOnly ? 'en' : opts.language
    await run(whisper, ['-m', path.join(modelsDir(dataDir), spec.file), '-f', wav, '-l', language, '-oj', '-of', out, '-ml', '1', '-sow', ...plan.args], { signal: opts.signal })
    return { ...parseWhisperJson(JSON.parse(await readFile(`${out}.json`, 'utf8'))), model }
  } finally {
    busy.delete(dataDir)
    await rm(work, { recursive: true, force: true })
  }
}

/** Strip the terminal codes whisper-stream draws its updating line with, and whisper's markers. */
export function cleanStreamText(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\[(?:BLANK_AUDIO|Music|MUSIC)\]/g, '').replace(/\s+/g, ' ').trim()
}

/** One running whisper-stream: its finished lines, and the line it is still working on. */
export class LiveStream {
  lines: string[] = []
  current = ''
  exited: string | undefined
  private buffer = ''
  private child: ChildProcess | undefined

  constructor(readonly id: string) {}

  start(binary: string, args: string[]): void {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    this.child = child
    child.stdout?.setEncoding('utf8')
    // whisper-stream redraws the line it is on with "\r" and ends a finished line with "\n".
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      for (let cut = this.buffer.search(/[\r\n]/); cut >= 0; cut = this.buffer.search(/[\r\n]/)) {
        const piece = cleanStreamText(this.buffer.slice(0, cut))
        const end = this.buffer[cut]
        this.buffer = this.buffer.slice(cut + 1)
        if (end === '\n') {
          if (piece) this.lines.push(piece)
          this.current = ''
        } else if (piece) this.current = piece
      }
    })
    child.on('error', (error) => { this.exited = error.message })
    child.on('close', (code) => { this.exited = `whisper-stream stopped (${code})` })
  }

  stop(): void {
    this.child?.kill()
  }
}

const streams = new Map<string, LiveStream>()

export async function startStream(dataDir: string, settings: Settings, opts: { language: string; env?: NodeJS.ProcessEnv }): Promise<LiveStream> {
  const env = opts.env ?? process.env
  const binary = await findWhisperStream(env)
  const status = await liveStatus(dataDir, settings, env)
  if (!binary || status.mode !== 'stream' || !status.model) throw new Error(status.message)
  const spec = MODELS[status.model]
  const stream = new LiveStream(randomBytes(8).toString('hex'))
  const plan = planDevice(UNKNOWN_CAPABILITIES, settings.device === 'cpu' ? 'cpu' : 'auto', threadsFor(settings.threads))
  stream.start(binary, ['-m', path.join(modelsDir(dataDir), spec.file), '-l', spec.englishOnly ? 'en' : opts.language, '--step', '3000', '--length', '8000', ...plan.args])
  streams.set(stream.id, stream)
  return stream
}

export function streamById(id: string): LiveStream | undefined {
  return streams.get(id)
}

export function stopStream(id: string): boolean {
  const s = streams.get(id)
  if (!s) return false
  s.stop()
  streams.delete(id)
  return true
}

export function stopAllStreams(): void {
  for (const id of [...streams.keys()]) stopStream(id)
}

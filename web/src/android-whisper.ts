/**
 * Transcripts on Android, in the window: Whisper through transformers.js (Apache-2.0) on onnxruntime-web (MIT), with
 * WebGPU when the WebView has it and WebAssembly otherwise. Loaded only on Android and only when a transcript is asked
 * for: setup/build_android stages the two libraries under /vendor/transformers/ in the APK, and the speech model is
 * fetched from huggingface.co on first use, after the person agrees, then kept in the window's cache. The desktop
 * keeps whisper.cpp in its engine and never loads this.
 */
import { api, type Recording } from './api.js'

const VENDOR = '/vendor/transformers/'
const MODEL = 'onnx-community/whisper-base'
const AGREED = 'formrec.whisperModel'
const RATE = 16_000

export interface Word { text: string; startMs: number; endMs: number }
export interface Made { words: Word[]; segments: { startMs: number; endMs: number; text: string }[]; language: string; engine: string }

interface Chunk { text: string; timestamp: [number, number | null] }
type Asr = (audio: Float32Array, options: Record<string, unknown>) => Promise<{ text: string; chunks?: Chunk[] }>
interface Transformers {
  env: { allowLocalModels: boolean; backends: { onnx: { wasm: { wasmPaths: string; numThreads: number } } } }
  pipeline(task: string, model: string, options: Record<string, unknown>): Promise<Asr>
}

let asr: Promise<Asr> | null = null

function consent(): boolean {
  try { if (localStorage.getItem(AGREED) === '1') return true } catch { return false }
  const yes = confirm('Transcribing on this device uses the Whisper base speech model, about 80 MB, downloaded once from huggingface.co and kept on this device. Download it now?')
  if (yes) try { localStorage.setItem(AGREED, '1') } catch { return yes }
  return yes
}

function load(say: (text: string) => void): Promise<Asr> {
  asr ??= (async () => {
    const tf = (await import(`${VENDOR}transformers.min.js`)) as Transformers
    tf.env.allowLocalModels = false
    tf.env.backends.onnx.wasm.wasmPaths = VENDOR
    tf.env.backends.onnx.wasm.numThreads = 1
    const gpu = 'gpu' in navigator && !!(await (navigator as unknown as { gpu: { requestAdapter(): Promise<unknown> } }).gpu.requestAdapter().catch(() => null))
    say(gpu ? 'Loading the speech model (WebGPU)' : 'Loading the speech model')
    return tf.pipeline('automatic-speech-recognition', MODEL, {
      device: gpu ? 'webgpu' : 'wasm',
      dtype: gpu ? 'fp32' : 'q8',
      progress_callback: (p: { status?: string; progress?: number; file?: string }) => {
        if (p.status === 'progress' && typeof p.progress === 'number') say(`Downloading the speech model: ${Math.round(p.progress)}%`)
      },
    })
  })()
  asr.catch(() => { asr = null })
  return asr
}

/** The take's sound at 16 kHz mono: the first track whose file has an audio stream. */
async function sound(rec: Recording): Promise<Float32Array> {
  const files = [rec.video, ...(rec.tracks ?? []).map((t) => t.file)].filter((f, i, all): f is string => !!f && all.indexOf(f) === i)
  for (const file of files) {
    const data = await (await fetch(api.media(rec.id, file))).arrayBuffer()
    try {
      const buffer = await new OfflineAudioContext(1, RATE, RATE).decodeAudioData(data)
      const out = new Float32Array(buffer.length)
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const ch = buffer.getChannelData(c)
        for (let i = 0; i < ch.length; i++) out[i]! += ch[i]! / buffer.numberOfChannels
      }
      if (out.length > 0) return out
    } catch {
      continue
    }
  }
  throw new Error('This recording has no sound to transcribe.')
}

function segments(words: Word[]): Made['segments'] {
  const out: Made['segments'] = []
  let run: Word[] = []
  const flush = (): void => {
    if (run.length) out.push({ startMs: run[0]!.startMs, endMs: run[run.length - 1]!.endMs, text: run.map((w) => w.text).join(' ') })
    run = []
  }
  for (const w of words) {
    run.push(w)
    if (/[.!?]$/.test(w.text) || run.length >= 14) flush()
  }
  flush()
  return out
}

/** Transcribes a recording in this window; the caller saves the result with PUT /api/transcripts/:id. */
export async function transcribeHere(rec: Recording, say: (text: string) => void): Promise<Made> {
  if (!consent()) throw new Error('Not transcribed: the speech model was not downloaded.')
  const run = await load(say)
  say('Reading the sound')
  const audio = await sound(rec)
  say('Transcribing on this device')
  const out = await run(audio, { return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5 })
  const words: Word[] = (out.chunks ?? [])
    .map((c) => ({ text: c.text.trim(), startMs: Math.round(c.timestamp[0] * 1000), endMs: Math.round((c.timestamp[1] ?? c.timestamp[0] + 0.3) * 1000) }))
    .filter((w) => w.text.length > 0)
  if (words.length === 0) throw new Error('No speech was found in this recording.')
  const language = (navigator.language || 'en').slice(0, 2).toLowerCase()
  return { words, segments: segments(words), language: /^[a-z]{2}$/.test(language) ? language : 'en', engine: `whisper-base (transformers.js, ${MODEL})` }
}

/**
 * The person's own text-to-speech service for a voice-over (Loom R2-45), through the AI feature's settings. Two
 * documented APIs, called with the key and URL the person configured in Settings, AI (nothing is sent anywhere else):
 *
 * - OpenAI-compatible: POST <base>/v1/audio/speech with `Authorization: Bearer <key>` and the JSON body
 *   { model, input, voice, response_format: "wav", speed? }; the answer is the audio file. `input` is at most 4096
 *   characters, so a longer script goes in sentences-sized pieces that are joined. Works with OpenAI and with any server
 *   that implements the same endpoint (a local one included). https://platform.openai.com/docs/api-reference/audio/createSpeech
 * - ElevenLabs: POST <base>/v1/text-to-speech/<voice_id>?output_format=pcm_24000 with the header `xi-api-key` and the
 *   JSON body { text, model_id }; the answer is raw 16-bit little-endian PCM at 24 kHz, which is wrapped as a WAV.
 *   https://elevenlabs.io/docs/api-reference/text-to-speech/convert
 *
 * Every answer ends up as one WAV (ai-voice.wav), which the avatar's lip sync reads. A server that answers in another
 * format (mp3) is converted with FFmpeg when it is installed, and refused with a clear message when it is not.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ffmpegPath } from '../../studio/remux.js'
import { concatWav, readWav, wavFromPcm, WavError } from './avatar.js'
import { ProviderError, type Fetch } from './provider.js'

const run = promisify(execFile)

export const OPENAI_BASE = 'https://api.openai.com'
export const ELEVENLABS_BASE = 'https://api.elevenlabs.io'
export const OPENAI_DEFAULTS = { model: 'gpt-4o-mini-tts', voice: 'alloy' } as const
export const ELEVENLABS_DEFAULTS = { model: 'eleven_multilingual_v2', format: 'pcm_24000', rate: 24000 } as const
/** OpenAI's documented limit on `input`; ElevenLabs takes more, but one size keeps requests short. */
export const CHUNK = 4000
const MAX_AUDIO = 96 * 1024 * 1024

export interface TtsConfig {
  engine: 'openai' | 'elevenlabs'
  url?: string
  model?: string
  voice?: string
  speed?: number
  key?: string
}

/** Pieces of at most `max` characters, cut at sentence ends (then at spaces) so no word is split. */
export function chunks(text: string, max = CHUNK): string[] {
  const out: string[] = []
  let rest = text.replace(/\s+/g, ' ').trim()
  while (rest.length > max) {
    const window = rest.slice(0, max)
    let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '), window.lastIndexOf('; '))
    if (cut < max * 0.4) cut = window.lastIndexOf(' ')
    if (cut < 1) cut = max - 1
    out.push(rest.slice(0, cut + 1).trim())
    rest = rest.slice(cut + 1).trim()
  }
  if (rest) out.push(rest)
  return out
}

/** The speech endpoint of an OpenAI-compatible base URL, with or without its /v1. */
export function openaiEndpoint(base = OPENAI_BASE): string {
  const b = base.replace(/\/+$/, '')
  return b.endsWith('/v1') ? `${b}/audio/speech` : `${b}/v1/audio/speech`
}

export function elevenlabsEndpoint(base = ELEVENLABS_BASE, voice: string, format = ELEVENLABS_DEFAULTS.format): string {
  return `${base.replace(/\/+$/, '')}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=${format}`
}

async function ask(fetcher: Fetch, url: string, init: RequestInit, who: string): Promise<Buffer> {
  let res: Response
  try {
    res = await fetcher(url, { ...init, signal: AbortSignal.timeout(180_000) })
  } catch (error) {
    throw new ProviderError(`${who} could not be reached: ${(error as Error).message}`)
  }
  if (!res.ok) {
    const said = (await res.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ')
    throw new ProviderError(`${who} answered ${res.status}${said ? `: ${said}` : ''}`, res.status === 401 || res.status === 403 ? 401 : 502)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length === 0) throw new ProviderError(`${who} answered with no audio`)
  if (buf.length > MAX_AUDIO) throw new ProviderError(`${who} answered with more than ${MAX_AUDIO / 1024 / 1024} MB of audio`)
  return buf
}

/** Any audio file to a WAV with FFmpeg (for a service that ignores response_format). */
async function convertToWav(audio: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-tts-'))
  try {
    const input = path.join(dir, 'in.bin')
    const output = path.join(dir, 'out.wav')
    await writeFile(input, audio, { mode: 0o600 })
    await run(ffmpegPath(), ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', input, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', output], { timeout: 120_000 })
    return await readFile(output)
  } catch {
    throw new ProviderError('The service answered in a format other than WAV and FFmpeg is not available to convert it. Choose WAV as its output, or install FFmpeg.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function asWav(audio: Buffer): Promise<Buffer> {
  if (audio.subarray(0, 4).toString('ascii') === 'RIFF') {
    try {
      readWav(audio)
      return audio
    } catch (error) {
      if (!(error instanceof WavError)) throw error
    }
  }
  return convertToWav(audio)
}

/** One piece of text spoken by an OpenAI-compatible service. */
export async function speakOpenAi(cfg: TtsConfig, text: string, fetcher: Fetch = fetch): Promise<Buffer> {
  const body = {
    model: cfg.model ?? OPENAI_DEFAULTS.model,
    input: text,
    voice: cfg.voice ?? OPENAI_DEFAULTS.voice,
    response_format: 'wav',
    ...(cfg.speed !== undefined ? { speed: cfg.speed } : {}),
  }
  const audio = await ask(fetcher, openaiEndpoint(cfg.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) },
    body: JSON.stringify(body),
  }, 'The speech service')
  return asWav(audio)
}

/** One piece of text spoken by ElevenLabs, as a WAV. */
export async function speakElevenLabs(cfg: TtsConfig, text: string, fetcher: Fetch = fetch): Promise<Buffer> {
  if (!cfg.voice) throw new ProviderError('ElevenLabs needs a voice id (Settings, AI, Voice).', 400)
  if (!cfg.key) throw new ProviderError('ElevenLabs needs your API key (Settings, AI, Voice).', 400)
  const pcm = await ask(fetcher, elevenlabsEndpoint(cfg.url, cfg.voice), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'xi-api-key': cfg.key },
    body: JSON.stringify({ text, model_id: cfg.model ?? ELEVENLABS_DEFAULTS.model }),
  }, 'ElevenLabs')
  return wavFromPcm(pcm, ELEVENLABS_DEFAULTS.rate, 1, 16)
}

/** The whole script spoken as one WAV, a piece at a time. */
export async function speak(cfg: TtsConfig, script: string, fetcher: Fetch = fetch): Promise<Buffer> {
  const pieces = chunks(script)
  if (pieces.length === 0) throw new ProviderError('There is nothing to speak.', 400)
  const parts: Buffer[] = []
  for (const piece of pieces) parts.push(await (cfg.engine === 'elevenlabs' ? speakElevenLabs(cfg, piece, fetcher) : speakOpenAi(cfg, piece, fetcher)))
  try {
    return concatWav(parts)
  } catch (error) {
    throw new ProviderError(`The service's pieces could not be joined: ${(error as Error).message}`)
  }
}

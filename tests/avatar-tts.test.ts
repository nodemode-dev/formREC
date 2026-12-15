/**
 * The avatar's voice (ai/tts.ts) against local fake servers that check the exact requests the vendors document:
 * OpenAI's POST /v1/audio/speech (Authorization: Bearer, JSON { model, input, voice, response_format }, input at most
 * 4096 characters) and ElevenLabs' POST /v1/text-to-speech/{voice_id}?output_format=pcm_24000 (header xi-api-key, JSON
 * { text, model_id }, raw PCM back). Then the engine end to end: the voice-over is written, the lip sync is read from
 * it, the voice becomes an audio track of a studio recording, and the key is kept private.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Library } from '../src/store/library.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { readWav, wavDurationMs } from '../src/features/ai/avatar.js'
import { chunks, elevenlabsEndpoint, openaiEndpoint, speak, speakElevenLabs, speakOpenAi } from '../src/features/ai/tts.js'
import { ProviderError } from '../src/features/ai/provider.js'
import { has } from '../src/features/ai/media.js'
import { decode } from '../shared/avatar-visemes.js'
import { pcm16, speech, wavOf } from './avatar-helpers.js'
import { tempDir } from './helpers.js'

interface Seen { method?: string; url?: string; headers: IncomingMessage['headers']; body: any }
const seen: Seen[] = []
let mode: 'ok' | 'denied' | 'mp3' = 'ok'
let server: http.Server
let base: string

const RATE = 24000
const voice = speech(RATE)

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = []
  for await (const c of req) parts.push(c as Buffer)
  return Buffer.concat(parts).toString('utf8')
}

beforeAll(async () => {
  server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const text = await readBody(req)
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined })
    if (mode === 'denied') return void res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'bad key' } }))
    if (req.url?.startsWith('/v1/audio/speech')) {
      if (mode === 'mp3') return void res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.from('ID3\u0003\u0000not really audio'))
      return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(wavOf(voice, RATE))
    }
    if (req.url?.startsWith('/v1/text-to-speech/')) return void res.writeHead(200, { 'content-type': 'audio/pcm' }).end(pcm16(voice))
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

describe('OpenAI-compatible speech', () => {
  it('sends the documented request', async () => {
    seen.length = 0
    const wav = await speakOpenAi({ engine: 'openai', url: base, key: 'sk-test-key', model: 'gpt-4o-mini-tts', voice: 'coral', speed: 1.1 }, 'Hello from FormRec.')
    expect(readWav(wav).rate).toBe(RATE)
    expect(seen).toHaveLength(1)
    const r = seen[0]!
    expect(r.method).toBe('POST')
    expect(r.url).toBe('/v1/audio/speech')
    expect(r.headers['authorization']).toBe('Bearer sk-test-key')
    expect(r.headers['content-type']).toBe('application/json')
    expect(r.body).toEqual({ model: 'gpt-4o-mini-tts', input: 'Hello from FormRec.', voice: 'coral', response_format: 'wav', speed: 1.1 })
  })

  it('uses the defaults and the right endpoint with or without /v1 in the base', async () => {
    seen.length = 0
    await speakOpenAi({ engine: 'openai', url: `${base}/v1/` }, 'Hi.')
    expect(seen[0]!.url).toBe('/v1/audio/speech')
    expect(seen[0]!.headers['authorization']).toBeUndefined()
    expect(seen[0]!.body).toMatchObject({ model: 'gpt-4o-mini-tts', voice: 'alloy', response_format: 'wav' })
    expect(openaiEndpoint()).toBe('https://api.openai.com/v1/audio/speech')
    expect(openaiEndpoint('http://localhost:8000')).toBe('http://localhost:8000/v1/audio/speech')
  })

  it('speaks a long script in pieces of at most 4096 characters and joins them', async () => {
    seen.length = 0
    const sentence = 'This sentence is part of a very long voice-over script. '
    const script = sentence.repeat(Math.ceil(9000 / sentence.length))
    const wav = await speak({ engine: 'openai', url: base, key: 'sk-test-key' }, script)
    expect(seen.length).toBeGreaterThanOrEqual(3)
    for (const r of seen) expect(r.body.input.length).toBeLessThanOrEqual(4096)
    expect(seen.map((r) => r.body.input).join(' ').replace(/\s+/g, ' ')).toBe(script.replace(/\s+/g, ' ').trim())
    expect(wavDurationMs(wav)).toBeGreaterThan(seen.length * 2900)
  })

  it('reports a refused key and a service that answers in another format', async () => {
    mode = 'denied'
    await expect(speakOpenAi({ engine: 'openai', url: base, key: 'wrong-key-123' }, 'Hi.')).rejects.toMatchObject({ status: 401, message: expect.stringContaining('401') })
    mode = 'mp3'
    // Not audio at all: FFmpeg cannot convert it (or is missing), and the message says what to do.
    await expect(speakOpenAi({ engine: 'openai', url: base }, 'Hi.')).rejects.toBeInstanceOf(ProviderError)
    mode = 'ok'
    await expect(speakOpenAi({ engine: 'openai', url: 'http://127.0.0.1:1' }, 'Hi.')).rejects.toThrow(/could not be reached/)
  })
})

describe('ElevenLabs speech', () => {
  it('sends the documented request and wraps the PCM it gets back', async () => {
    seen.length = 0
    const wav = await speakElevenLabs({ engine: 'elevenlabs', url: base, key: 'xi-test-key', voice: 'JBFqnCBsd6RMkjVDRZzb', model: 'eleven_turbo_v2_5' }, 'Hello from FormRec.')
    const r = seen[0]!
    expect(r.method).toBe('POST')
    expect(r.url).toBe('/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=pcm_24000')
    expect(r.headers['xi-api-key']).toBe('xi-test-key')
    expect(r.headers['content-type']).toBe('application/json')
    expect(r.body).toEqual({ text: 'Hello from FormRec.', model_id: 'eleven_turbo_v2_5' })
    expect(readWav(wav)).toMatchObject({ rate: 24000, channels: 1, bits: 16 })
    expect(wavDurationMs(wav)).toBe(3000)
    expect(elevenlabsEndpoint(undefined, 'a b')).toBe('https://api.elevenlabs.io/v1/text-to-speech/a%20b?output_format=pcm_24000')
  })

  it('defaults the model and refuses to call without a voice or a key', async () => {
    seen.length = 0
    await speakElevenLabs({ engine: 'elevenlabs', url: base, key: 'xi-test-key', voice: 'v1' }, 'Hi.')
    expect(seen[0]!.body.model_id).toBe('eleven_multilingual_v2')
    await expect(speakElevenLabs({ engine: 'elevenlabs', url: base, key: 'xi-test-key' }, 'Hi.')).rejects.toMatchObject({ status: 400 })
    await expect(speakElevenLabs({ engine: 'elevenlabs', url: base, voice: 'v1' }, 'Hi.')).rejects.toMatchObject({ status: 400 })
  })
})

describe('chunks', () => {
  it('cuts at sentence ends and never splits a word', () => {
    expect(chunks('Short one.')).toEqual(['Short one.'])
    const out = chunks('Alpha beta gamma. Delta epsilon zeta. Eta theta iota.', 20)
    expect(out.every((c) => c.length <= 20)).toBe(true)
    expect(out.join(' ')).toBe('Alpha beta gamma. Delta epsilon zeta. Eta theta iota.')
    expect(chunks('x'.repeat(50), 20).every((c) => c.length <= 20)).toBe(true)
    expect(chunks('   ')).toEqual([])
  })
})

describe('the engine with a TTS service', () => {
  it('writes the voice-over, reads the lip sync from it, keeps the key private, and makes the voice a track', async () => {
    const dir = await tempDir('formrec-avatar-tts-')
    const lib = new Library(dir)
    await lib.save({
      formrec: 1, id: 'take', title: 'Take', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', durationMs: 5000, chapters: [],
      video: 'track-screen.webm', tracks: [{ id: 'screen', kind: 'screen', person: 'Host', host: true, file: 'track-screen.webm', offsetMs: 0, durationMs: 5000, bytes: 1, complete: true }],
    })
    const engine = new AiEngine({ library: lib, dataDir: dir })
    seen.length = 0
    await engine.setSettings({ tts: { engine: 'openai', url: base, voice: 'sage', model: 'tts-1' }, ttsKey: 'sk-private-key-1' })
    const settings = await engine.settings()
    expect(settings.tts).toMatchObject({ engine: 'openai', url: base, voice: 'sage' })
    expect(settings.hasTtsKey).toBe(true)
    expect(JSON.stringify(settings)).not.toContain('sk-private-key-1')
    await expect(stat(path.join(dir, 'ai', 'tts-key.json'))).rejects.toThrow()
    if (settings.keyStore.startsWith('encrypted file')) expect((await stat(path.join(dir, 'secrets.sealed'))).mode & 0o777).toBe(0o600)

    const spoken = await engine.voice('take', 'Hello there, this is the AI voice.')
    expect(seen[0]!.headers['authorization']).toBe('Bearer sk-private-key-1')
    expect(seen[0]!.body).toMatchObject({ model: 'tts-1', voice: 'sage', input: 'Hello there, this is the AI voice.' })
    expect(spoken.voice).toMatchObject({ engine: 'openai', file: 'ai-voice.wav' })
    expect(readWav(await (await import('node:fs/promises')).readFile(path.join(lib.folder('take'), 'ai-voice.wav'))).rate).toBe(RATE)

    const on = await engine.avatar('take', true)
    const frames = decode(on.avatar!.visemes!)
    expect(frames.length).toBeGreaterThan(290)
    expect(frames.slice(0, 40).every((f) => f.viseme === 'rest')).toBe(true)
    expect(frames.slice(80, 140).filter((f) => f.viseme === 'ah').length).toBeGreaterThan(40)
    expect(frames.slice(180, 240).filter((f) => f.viseme === 'oo').length).toBeGreaterThan(40)
    expect(on.avatar).toMatchObject({ on: true, look: 'classic', fps: 25 })

    if (await has('ffmpeg')) {
      expect(spoken.voice?.track).toBe(true)
      const rec = (await lib.get('take'))!
      expect(rec.tracks.find((t) => t.id === 'ai-voice')).toMatchObject({ kind: 'mic', person: 'AI voice (synthesised)', file: 'track-ai-voice.webm', complete: true })
      expect((await stat(lib.trackFile('take', 'ai-voice'))).size).toBeGreaterThan(500)
    }

    // The key can be forgotten.
    expect((await engine.setSettings({ ttsKey: null })).hasTtsKey).toBe(false)
  })

  it('names what is missing when the service is not set up', async () => {
    const dir = await tempDir('formrec-avatar-tts-')
    const lib = new Library(dir)
    await lib.save({ formrec: 1, id: 'solo', title: 'Solo', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', durationMs: 5000, chapters: [] })
    const engine = new AiEngine({ library: lib, dataDir: dir })
    await engine.setSettings({ tts: { engine: 'elevenlabs', url: base } })
    await expect(engine.voice('solo', 'Hi there.')).rejects.toThrow(/voice id/)
    await engine.setSettings({ tts: { engine: 'openai', url: 'http://127.0.0.1:1' } })
    await expect(engine.voice('solo', 'Hi there.')).rejects.toThrow(/could not be reached/)
  })
})

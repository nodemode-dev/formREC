/**
 * Live captions: the loopback routes with a fake whisper-cli (posted PCM becomes words; one chunk at a time; a clear
 * message when there is no binary or no model), the streaming binary path with a fake whisper-stream, the draft
 * transcript the live words become and the full pass that replaces it, and the client's window logic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { LIVE_MAX_BYTES, wavFromPcm } from '../src/features/transcripts/live.js'
import { queueFor, useEngine } from '../src/features/transcripts/index.js'
import { EVERY_MS, mergeWindow, pcmBytes, resample, SoundWindow, stripText, toInt16, wordsFromLine, WINDOW_MS } from '../web/src/features/transcripts-live-logic.js'
import { arg, forgetFake, installFake, placeModel, readRuns, transcribing, useFake } from './support/whisper-kit.js'
import { tempDir } from './helpers.js'

const TOKEN = 'l'.repeat(40)
let app: App
let base: string
let dataDir: string
let log: string

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => null) }
}
/** n seconds of 16 kHz mono 16-bit silence. */
const pcm = (seconds: number): Buffer => Buffer.alloc(seconds * 32_000)
const chunk = async (seconds: number, query = ''): Promise<{ status: number; json: any }> => {
  const res = await fetch(`${base}/api/transcripts/live/chunk${query}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream' }, body: pcm(seconds) })
  return { status: res.status, json: await res.json().catch(() => null) }
}

beforeAll(async () => {
  dataDir = await tempDir()
  log = path.join(await tempDir(), 'runs.log')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await app?.close()
  useEngine(undefined)
  forgetFake()
})

describe('without a binary or a model', () => {
  it('says why in words, and refuses the chunk with a 409 the studio shows', async () => {
    process.env['FORMREC_WHISPER'] = path.join(dataDir, 'no-such-whisper')
    const none = (await call('/api/transcripts/live/status')).json
    expect(none.mode).toBe('none')
    expect(none.message).toMatch(/whisper\.cpp, which is not installed/)
    const refused = await chunk(4)
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ code: 'unavailable', error: expect.stringMatching(/not installed/) })
    expect((await call('/api/transcripts/status')).json.live.mode).toBe('none')

    useFake(await installFake(), log, {})
    const noModel = (await call('/api/transcripts/live/status')).json
    expect(noModel).toMatchObject({ mode: 'none', message: expect.stringMatching(/download Tiny or Base/) })
  })
})

describe('chunks of the microphone', () => {
  it('runs whisper-cli on the posted audio, as a WAV, with the smallest quick model, and answers with timed words', async () => {
    await placeModel(dataDir, 'base')
    await placeModel(dataDir, 'tiny.en')
    useFake(await installFake(), log, { '8': [{ text: 'Live words as they are said', from: 500, to: 3000 }], '4': [{ text: 'Short window', from: 0, to: 1000 }] })
    expect((await call('/api/transcripts/live/status')).json).toMatchObject({ mode: 'chunked', model: 'tiny.en' })
    const got = await chunk(8, '?language=de')
    expect(got.status).toBe(200)
    expect(got.json).toMatchObject({ model: 'tiny.en', language: 'en', text: 'Live words as they are said' })
    expect(got.json.words[0]).toEqual({ text: 'Live', startMs: 500, endMs: 917 })
    const run = transcribing(await readRuns(log)).at(-1)!
    // tiny.en knows English only, so whatever language was asked, it is run as English.
    expect(arg(run, '-l')).toBe('en')
    expect(path.basename(arg(run, '-m')!)).toBe('ggml-tiny.en.bin')
    expect(path.basename(arg(run, '-f')!)).toBe('chunk.wav')
    expect(run.argv).toEqual(expect.arrayContaining(['-oj', '-ml', '1', '-sow']))
    expect((await chunk(4)).json.text).toBe('Short window')
  })

  it('takes the live model from Settings when it is downloaded', async () => {
    expect((await call('/api/transcripts/settings', 'PUT', { liveModel: 'base' })).json.liveModel).toBe('base')
    expect((await call('/api/transcripts/live/status')).json).toMatchObject({ mode: 'chunked', model: 'base' })
    expect((await chunk(4, '?language=fr')).status).toBe(200)
    expect(arg(transcribing(await readRuns(log)).at(-1)!, '-l')).toBe('fr')
    expect((await chunk(4, '?language=%3Cx%3E')).status).toBe(400)
    await call('/api/transcripts/settings', 'PUT', { liveModel: 'auto' })
  })

  it('reads one chunk at a time (a second answers 429 rather than falling behind) and refuses too little or too much sound', async () => {
    process.env['FAKE_WHISPER_DELAY_MS'] = '4000'
    const first = chunk(4)
    await new Promise((r) => setTimeout(r, 120))
    const second = await chunk(4)
    expect(second.status).toBe(429)
    expect(second.json).toMatchObject({ busy: true })
    expect((await first).status).toBe(200)
    delete process.env['FAKE_WHISPER_DELAY_MS']
    const tiny = await fetch(`${base}/api/transcripts/live/chunk`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: Buffer.alloc(1000) })
    expect(tiny.status).toBe(400)
    const huge = await fetch(`${base}/api/transcripts/live/chunk`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: Buffer.alloc(LIVE_MAX_BYTES + 5000) })
    expect(huge.status).toBeGreaterThanOrEqual(400)
    expect((await fetch(`${base}/api/transcripts/live/chunk`, { method: 'POST', body: pcm(4) })).status).toBe(401)
  })

  it('makes a WAV whisper-cli can read', () => {
    const wav = wavFromPcm(Buffer.alloc(32_000))
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.subarray(8, 16).toString()).toBe('WAVEfmt ')
    expect(wav.readUInt32LE(24)).toBe(16_000)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(40)).toBe(32_000)
    expect(wav.length).toBe(44 + 32_000)
  })
})

describe('whisper.cpp\'s streaming binary', () => {
  it('is used when installed: lines are read by polling and the stream is stopped on request', async () => {
    process.env['FORMREC_WHISPER_STREAM'] = await installFake('whisper-stream')
    expect((await call('/api/transcripts/live/status')).json).toMatchObject({ mode: 'stream', model: 'tiny.en' })
    const started = await call('/api/transcripts/live/stream?language=en', 'POST')
    expect(started.status).toBe(200)
    const id = started.json.id as string
    await expect.poll(async () => (await call(`/api/transcripts/live/stream/${id}`)).json.lines, { timeout: 8000 }).toEqual(['Hello from the stream.', 'Second line.'])
    const run = (await readRuns(log)).filter((r) => r.bin === 'whisper-stream').at(-1)!
    expect(arg(run, '--step')).toBe('3000')
    expect(arg(run, '--length')).toBe('8000')
    expect(path.basename(arg(run, '-m')!)).toBe('ggml-tiny.en.bin')
    expect((await call(`/api/transcripts/live/stream/${id}`, 'DELETE')).json.stopped).toBe(true)
    expect((await call(`/api/transcripts/live/stream/${id}`)).status).toBe(404)
    expect((await call('/api/transcripts/live/stream/not-an-id')).status).toBe(404)
    delete process.env['FORMREC_WHISPER_STREAM']
  })

  it('cannot start without the binary, and says so', async () => {
    const refused = await call('/api/transcripts/live/stream', 'POST')
    expect(refused.status).toBe(409)
    expect(refused.json.code).toBe('unavailable')
  })
})

describe('the draft transcript', () => {
  it('keeps the live words as a draft, queues the full pass, and the full pass replaces it', async () => {
    const library = app.features.library
    await library.prepare('live-take')
    await writeFile(path.join(library.folder('live-take'), 'video.webm'), 'webm')
    await library.save({ formrec: 1, id: 'live-take', title: 'Live', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 5000, video: 'video.webm', chapters: [] })
    useEngine({
      name: 'full-pass',
      async transcribe() {
        return { language: 'en', words: [{ text: 'Complete', startMs: 0, endMs: 500 }, { text: 'transcript.', startMs: 500, endMs: 1100 }] }
      },
    })
    const live = [{ text: 'Rough', startMs: 0, endMs: 400 }, { text: 'live', startMs: 400, endMs: 700 }, { text: 'text', startMs: 700, endMs: 1000 }]
    const put = await call('/api/transcripts/live-take/draft', 'PUT', { words: live, language: 'en' })
    expect(put.status).toBe(200)
    expect(put.json.transcript).toMatchObject({ draft: true, engine: 'live captions (draft)', edited: false, segments: [{ text: 'Rough live text' }] })
    expect(put.json.job).toMatchObject({ kind: 'transcribe' })
    await queueFor(library, dataDir).idle()
    const full = (await call('/api/transcripts/live-take')).json.transcript
    expect(full.draft).toBeUndefined()
    expect(full).toMatchObject({ engine: 'full-pass base', segments: [{ text: 'Complete transcript.' }] })
    // A recording that already has a real transcript does not take a draft.
    expect((await call('/api/transcripts/live-take/draft', 'PUT', { words: live })).status).toBe(409)
    expect((await call('/api/transcripts/live-take/draft', 'PUT', { words: [] })).status).toBe(400)
    expect((await call('/api/transcripts/no-such/draft', 'PUT', { words: live })).status).toBe(404)
    expect(await readFile(path.join(library.folder('live-take'), 'transcript.vtt'), 'utf8')).toContain('Complete transcript.')
  })
})

describe('the client\'s window logic', () => {
  it('keeps the last 8 seconds of 16 kHz sound and counts only what was pushed', () => {
    const w = new SoundWindow()
    expect(w.last().pcm.length).toBe(0)
    w.push(toInt16(new Float32Array(16_000 * 3).fill(0.5)))
    expect(w.elapsedMs).toBe(3000)
    expect(w.last()).toMatchObject({ startMs: 0 })
    expect(w.last().pcm.length).toBe(48_000)
    w.push(toInt16(new Float32Array(16_000 * 7).fill(-0.5)))
    const last = w.last()
    expect(last.pcm.length).toBe(16_000 * (WINDOW_MS / 1000))
    expect(last.startMs).toBe(2000)
    expect(last.pcm[0]).toBeGreaterThan(0)
    expect(last.pcm[last.pcm.length - 1]).toBeLessThan(0)
    expect(w.last(1000).pcm.length).toBe(16_000)
    expect(EVERY_MS).toBe(3000)
  })

  it('writes little-endian 16-bit bytes and resamples other rates', () => {
    expect([...pcmBytes(Int16Array.from([1, -2, 0x7fff]))]).toEqual([1, 0, 0xfe, 0xff, 0xff, 0x7f])
    const down = resample(Float32Array.from({ length: 480 }, (_, i) => i / 480), 48_000)
    expect(down.length).toBe(160)
    expect(down[0]).toBe(0)
    expect(resample(new Float32Array(10), 16_000).length).toBe(10)
    expect(toInt16(Float32Array.from([2, -2, 0]))).toEqual(Int16Array.from([32767, -32768, 0]))
  })

  it('joins overlapping windows without saying a word twice, and cuts the strip to its room', () => {
    const one = mergeWindow([], [{ text: 'Hello', startMs: 0, endMs: 400 }, { text: 'there', startMs: 400, endMs: 800 }], 0)
    // The next window starts at 600 ms and hears "there" again, then new words.
    const two = mergeWindow(one, [{ text: 'there', startMs: 0, endMs: 200 }, { text: 'friend', startMs: 300, endMs: 700 }], 500)
    expect(two.map((x) => x.text)).toEqual(['Hello', 'there', 'friend'])
    expect(two[2]).toEqual({ text: 'friend', startMs: 800, endMs: 1200 })
    expect(stripText([{ text: 'Hello' }, { text: 'there,' }, { text: 'friend.' }])).toBe('Hello there, friend.')
    const long = stripText(Array.from({ length: 60 }, (_, i) => ({ text: `word${i}` })))
    expect(long.length).toBeLessThanOrEqual(110)
    expect(long.startsWith('…')).toBe(true)
    expect(long.endsWith('word59')).toBe(true)
    const spread = wordsFromLine('one two three', 1000, 2200)
    expect(spread.map((x) => x.text)).toEqual(['one', 'two', 'three'])
    expect(spread[0]!.startMs).toBe(1000)
    expect(spread[2]!.endMs).toBe(2200)
  })
})

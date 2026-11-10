/**
 * The transcripts feature through the real app: routes behind the token, the background queue, import, correction,
 * translation through the ai provider contract, search, auto-transcribe on save, the MCP tools, the model download's
 * checksum, and the whisper.cpp runner. whisper.cpp is not installed on the machine these tests were written on, so the
 * queue runs a fake engine, and the runner is driven against a fake `whisper-cli` script that writes whisper's JSON
 * (FFmpeg, when present, is real).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmod, mkdir, readFile, stat, truncate, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { queueFor, useEngine } from '../src/features/transcripts/index.js'
import { setTranslator } from '../src/features/transcripts/translate.js'
import { downloadModel, findFfmpeg, MODELS, modelsDir, whisperEngine, type Engine } from '../src/features/transcripts/engine.js'
import { tempDir } from './helpers.js'

const TOKEN = 'r'.repeat(40)
let app: App
let base: string
let dataDir: string
const calls: string[] = []

const fake: Engine = {
  name: 'fake-engine',
  async transcribe(media, opts, onProgress) {
    calls.push(`${path.basename(media)}:${opts.language}:${opts.model}`)
    onProgress(0.5)
    return { language: 'en', words: [
      { text: 'Hello', startMs: 0, endMs: 400 }, { text: 'um', startMs: 450, endMs: 600 }, { text: 'world.', startMs: 650, endMs: 1000 },
      { text: 'Later', startMs: 4000, endMs: 4400 }, { text: 'words', startMs: 4400, endMs: 4800 },
    ] }
  },
}

beforeAll(async () => {
  useEngine(fake)
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  setTranslator(undefined)
  await app?.close()
  useEngine(undefined)
})

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => null) }
}

async function person(id: string, title = 'A take'): Promise<void> {
  const library = app.features.library
  await library.prepare(id)
  await writeFile(path.join(library.folder(id), 'video.webm'), 'webm')
  await library.save({ formrec: 1, id, title, summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 6000, video: 'video.webm', chapters: [] })
}

const idle = () => queueFor(app.features.library, dataDir).idle()

describe('transcripts routes', () => {
  it('needs the token and answers only its own paths', async () => {
    expect((await fetch(`${base}/api/transcripts/status`)).status).toBe(401)
    expect((await call('/api/transcripts/status')).json.engine).toMatchObject({ name: 'fake-engine', available: true })
    expect((await call('/api/transcripts/no-such-rec')).status).toBe(404)
    expect((await call('/api/transcripts/BAD..id')).status).toBe(404)
    expect((await call('/api/transcripts/a/b/c/d')).status).toBe(404)
  })

  it('transcribes in the background, marks fillers and silences, writes and serves the files', async () => {
    await person('take-one')
    expect((await call('/api/transcripts/take-one')).json).toEqual({ transcript: null, job: null, hidden: false })
    const job = await call('/api/transcripts/take-one/transcribe', 'POST', { language: 'en' })
    expect(job.status).toBe(202)
    expect(job.json.kind).toBe('transcribe')
    await idle()
    expect((await call('/api/transcripts/take-one/job')).json).toMatchObject({ state: 'done', progress: 1 })
    const got = (await call('/api/transcripts/take-one')).json.transcript
    expect(got).toMatchObject({ language: 'en', engine: 'fake-engine base', edited: false })
    expect(got.words.find((w: any) => w.text === 'um').filler).toBe(true)
    // 1.2 s of quiet at the end is under the 1.5 s a silence needs.
    expect(got.silences).toEqual([{ startMs: 1250, endMs: 3750 }])
    expect(calls.at(-1)).toBe('video.webm:en:base')
    const srt = await fetch(`${base}/api/recordings/take-one/transcript.srt?token=${TOKEN}`)
    expect(srt.status).toBe(200)
    expect(await srt.text()).toContain('00:00:00,000 --> 00:00:01,000\nHello um world.')
    expect(await (await fetch(`${base}/api/recordings/take-one/transcript.txt?token=${TOKEN}`)).text()).toBe('[0:00] Hello um world.\n[0:04] Later words\n')
    expect((await fetch(`${base}/api/recordings/take-one/transcript.vtt?token=${TOKEN}`)).headers.get('content-type')).toContain('text/vtt')
    expect((await fetch(`${base}/api/recordings/take-one/transcripts.json?token=${TOKEN}`)).status).toBe(404)
    const mode = (await stat(path.join(app.features.library.folder('take-one'), 'transcripts.json'))).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('takes corrections, keeps them from a new transcription unless replaced', async () => {
    const before = (await call('/api/transcripts/take-one')).json.transcript
    const words = before.words.filter((w: any) => w.text !== 'um').map((w: any) => (w.text === 'world.' ? { ...w, text: 'FormRec.' } : w))
    const put = await call('/api/transcripts/take-one', 'PUT', { words })
    expect(put.status).toBe(200)
    expect(put.json.edited).toBe(true)
    expect(put.json.segments[0].text).toBe('Hello FormRec.')
    expect(await (await fetch(`${base}/api/recordings/take-one/transcript.txt?token=${TOKEN}`)).text()).toContain('Hello FormRec.')
    expect((await call('/api/transcripts/take-one', 'PUT', { words: [{ text: 'x' }] })).status).toBe(400)
    await call('/api/transcripts/take-one/transcribe', 'POST', {})
    await idle()
    expect((await call('/api/transcripts/take-one/job')).json).toMatchObject({ state: 'error' })
    expect((await call('/api/transcripts/take-one')).json.transcript.edited).toBe(true)
    await call('/api/transcripts/take-one/transcribe', 'POST', { replace: true, model: 'tiny' })
    await idle()
    expect((await call('/api/transcripts/take-one')).json.transcript).toMatchObject({ edited: false, engine: 'fake-engine tiny' })
    expect((await call('/api/transcripts/take-one/transcribe', 'POST', { model: 'huge' })).status).toBe(400)
  })

  it('imports VTT, SRT and plain text, refusing what holds nothing', async () => {
    await person('imported')
    const vtt = await call('/api/transcripts/imported/import', 'POST', { text: 'WEBVTT\n\n00:00.500 --> 00:02.000\n<v Kim>Imported line\n' })
    expect(vtt.json).toMatchObject({ engine: 'imported VTT', segments: [{ startMs: 500, endMs: 2000, text: 'Imported line', speaker: 'Kim' }] })
    expect(vtt.json.words.map((w: any) => w.speaker)).toEqual(['Kim', 'Kim'])
    const srt = await call('/api/transcripts/imported/import', 'POST', { text: '1\n00:00:01,000 --> 00:00:03,000\nFrom SubRip\n', language: 'de' })
    expect(srt.json).toMatchObject({ engine: 'imported SRT', language: 'de' })
    const txt = await call('/api/transcripts/imported/import', 'POST', { text: 'pasted words only', format: 'txt' })
    expect(txt.json).toMatchObject({ engine: 'imported text', segments: [{ startMs: 0, text: 'pasted words only' }] })
    expect((await call('/api/transcripts/imported/import', 'POST', { text: 'WEBVTT\n\n' })).status).toBe(400)
    expect((await call('/api/transcripts/imported/import', 'POST', { text: 'x', format: 'docx' })).status).toBe(400)
  })

  it('translates through the ai provider, and says when none is configured', async () => {
    setTranslator(null)
    const none = await call('/api/transcripts/imported/translate', 'POST', { to: 'es' })
    expect(none).toMatchObject({ status: 409, json: { code: 'not-configured' } })
    expect((await call('/api/transcripts/status')).json.translator.configured).toBe(false)
    setTranslator(async (lines, to) => lines.map((l) => `[${to}] ${l}`))
    const done = await call('/api/transcripts/imported/translate', 'POST', { to: 'es' })
    expect(done.json.translations.es[0].text).toBe('[es] pasted words only')
    expect(await (await fetch(`${base}/api/recordings/imported/transcript-es.vtt?token=${TOKEN}`)).text()).toContain('[es] pasted words only')
    setTranslator(async (lines) => lines.slice(1))
    expect((await call('/api/transcripts/imported/translate', 'POST', { to: 'fr' })).json.error).toMatch(/number of lines/)
    expect((await call('/api/transcripts/imported/translate', 'POST', { to: 'en' })).status).toBe(400)
    expect((await call('/api/transcripts/imported/translate', 'POST', { to: '../x' })).status).toBe(400)
    // A correction drops translations, and their files.
    const words = (await call('/api/transcripts/imported')).json.transcript.words
    await call('/api/transcripts/imported', 'PUT', { words })
    expect((await fetch(`${base}/api/recordings/imported/transcript-es.vtt?token=${TOKEN}`)).status).toBe(404)
  })

  it('searches transcripts for the library', async () => {
    const hits = (await call(`/api/transcripts/search?q=${encodeURIComponent('hello WORLD')}`)).json
    expect(hits.map((h: any) => h.id)).toEqual(['take-one'])
    expect(hits.find((h: any) => h.id === 'take-one')).toMatchObject({ title: 'A take', hits: [{ startMs: 0, text: 'Hello um world.' }] })
    expect((await call('/api/transcripts/search?q=later')).json[0].hits[0]).toEqual({ startMs: 4000, text: 'Later words' })
    expect((await call('/api/transcripts/search?q=')).json).toEqual([])
  })

  it('keeps settings, transcribes new recordings when auto is on, hides from viewers', async () => {
    expect((await call('/api/transcripts/settings', 'PUT', { auto: true, model: 'tiny', language: 'fr' })).json).toMatchObject({ auto: true, model: 'tiny', language: 'fr', device: 'auto', threads: 0, translate: false, mixedSpeakers: 'off' })
    expect((await call('/api/transcripts/settings', 'PUT', { model: 'large' })).status).toBe(400)
    expect((await call('/api/transcripts/settings', 'PUT', { hidden: ['x'] })).status).toBe(400)
    await person('auto-one')
    await expect.poll(async () => (await call('/api/transcripts/auto-one/job')).json?.state, { timeout: 5000 }).toBe('done')
    expect(calls.at(-1)).toBe('video.webm:fr:tiny')
    expect((await call('/api/transcripts/auto-one/visibility', 'PUT', { hidden: true })).json).toEqual({ hidden: true })
    expect((await call('/api/transcripts/auto-one')).json.hidden).toBe(true)
    await call('/api/transcripts/settings', 'PUT', { auto: false })
    expect((await call('/api/transcripts/auto-one', 'DELETE')).status).toBe(200)
    expect((await fetch(`${base}/api/recordings/auto-one/transcript.vtt?token=${TOKEN}`)).status).toBe(404)
  })

  it('makes a walkthrough\'s transcript from its captions as soon as it is saved', async () => {
    await app.features.library.save({ formrec: 1, id: 'walk', title: 'Walk', summary: '', source: 'agent', createdAt: new Date().toISOString(), durationMs: 4000,
      chapters: [{ stepId: 's', title: 'S', say: 'Agents speak in captions.', startMs: 0, endMs: 4000, code: [] }] })
    await expect.poll(async () => (await call('/api/transcripts/walk')).json.transcript?.engine, { timeout: 5000 }).toBe('walkthrough captions')
  })

  it('refuses a model that is not on the list', async () => {
    expect((await call('/api/transcripts/models/huge', 'POST')).status).toBe(404)
  })
})

describe('transcripts over MCP', () => {
  it('transcribes, gets text and timings, searches and sets a corrected transcript', async () => {
    const library = new Library(await tempDir())
    await library.prepare('m-one')
    await writeFile(path.join(library.folder('m-one'), 'video.webm'), 'webm')
    await library.save({ formrec: 1, id: 'm-one', title: 'MCP take', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 5000, video: 'video.webm', chapters: [] })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ library }, '0.4.0').connect(a)
    const client = new Client({ name: 't', version: '1' })
    await client.connect(b)
    const text = (r: any): string => r.content[0].text
    const { tools } = await client.listTools()
    const mine = tools.filter((t) => /transcri/.test(t.name))
    expect(mine.map((t) => t.name).sort()).toEqual(['formrec_get_transcript', 'formrec_search_transcripts', 'formrec_set_transcript', 'formrec_transcribe'])
    for (const t of mine) expect(t.annotations?.readOnlyHint, t.name).toBe(t.name !== 'formrec_transcribe' && t.name !== 'formrec_set_transcript')
    expect(JSON.parse(text(await client.callTool({ name: 'formrec_transcribe', arguments: { id: 'm-one' } })))).toMatchObject({ words: 5, language: 'en' })
    expect(text(await client.callTool({ name: 'formrec_get_transcript', arguments: { id: 'm-one' } }))).toBe('[0:00] Hello um world.\n[0:04] Later words\n')
    const json = JSON.parse(text(await client.callTool({ name: 'formrec_get_transcript', arguments: { id: 'm-one', format: 'json' } })))
    expect(json.words[0]).toEqual({ text: 'Hello', startMs: 0, endMs: 400 })
    expect(JSON.parse(text(await client.callTool({ name: 'formrec_search_transcripts', arguments: { query: 'later' } })))[0].id).toBe('m-one')
    const set = JSON.parse(text(await client.callTool({ name: 'formrec_set_transcript', arguments: { id: 'm-one', words: [{ text: 'Fixed.', startMs: 0, endMs: 500 }] } })))
    expect(set).toEqual({ id: 'm-one', words: 1, segments: 1, edited: true })
    const missing = (await client.callTool({ name: 'formrec_get_transcript', arguments: { id: 'm-one', language: 'es' } })) as any
    expect(missing.isError).toBe(true)
    expect(((await client.callTool({ name: 'formrec_set_transcript', arguments: { id: 'nope', words: [] } })) as any).isError).toBe(true)
  })
})

describe('the model download', () => {
  const body = Buffer.from('a small stand-in for a model')
  const sum = execFileSync('sha256sum', { input: body }).toString().split(' ')[0]!
  const serve = (bytes: Buffer): typeof fetch => (async () => new Response(bytes)) as unknown as typeof fetch

  it('keeps a file only when its size and SHA-256 match the pinned ones', async () => {
    const dir = await tempDir()
    const seen: number[] = []
    const file = await downloadModel(dir, 'tiny', (p) => seen.push(p), { fetchImpl: serve(body), expect: { bytes: body.length, sha256: sum } })
    expect(await readFile(file)).toEqual(body)
    expect(seen.at(-1)).toBe(1)
    expect(((await stat(file)).mode & 0o777)).toBe(0o600)
    await expect(downloadModel(dir, 'base', () => undefined, { fetchImpl: serve(body), expect: { bytes: body.length, sha256: '0'.repeat(64) } })).rejects.toThrow(/checksum/)
    await expect(downloadModel(dir, 'base', () => undefined, { fetchImpl: serve(body), expect: { bytes: 4, sha256: sum } })).rejects.toThrow(/larger/)
    await expect(stat(path.join(modelsDir(dir), 'ggml-base.bin'))).rejects.toThrow()
    await expect(stat(path.join(modelsDir(dir), 'ggml-base.bin.part'))).rejects.toThrow()
    await expect(downloadModel(dir, 'base', () => undefined, { fetchImpl: (async () => new Response('', { status: 404 })) as unknown as typeof fetch })).rejects.toThrow(/404/)
  })
})

describe('the whisper.cpp runner', () => {
  it('runs FFmpeg then whisper-cli with the model and language, reading its JSON and progress', async (ctx) => {
    if (!(await findFfmpeg())) ctx.skip()
    const dir = await tempDir()
    const bin = path.join(dir, 'bin')
    await mkdir(bin)
    const script = path.join(bin, 'whisper-cli')
    // Writes <-of>.json the way whisper.cpp does, after checking it was handed a WAV and the right flags.
    await writeFile(script, [
      '#!/bin/sh',
      'out=""; wav=""; lang=""',
      'while [ $# -gt 0 ]; do case "$1" in -of) out="$2"; shift;; -f) wav="$2"; shift;; -l) lang="$2"; shift;; esac; shift; done',
      'head -c 4 "$wav" | grep -q RIFF || { echo "not a wav" >&2; exit 3; }',
      'echo "whisper_print_progress_callback: progress = 50%" >&2',
      'printf \'{"result":{"language":"%s"},"transcription":[{"offsets":{"from":0,"to":500},"text":" Hi"},{"offsets":{"from":500,"to":900},"text":" there."}]}\' "$lang" > "$out.json"',
    ].join('\n'))
    await chmod(script, 0o755)
    const media = path.join(dir, 'tone.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', media])
    const data = await tempDir()
    await mkdir(modelsDir(data), { recursive: true })
    const model = path.join(modelsDir(data), MODELS.tiny.file)
    await writeFile(model, '')
    await truncate(model, MODELS.tiny.bytes)
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH']}` }
    const progress: number[] = []
    const result = await whisperEngine(data, env).transcribe(media, { language: 'sv', model: 'tiny' }, (p) => progress.push(p))
    expect(result).toEqual({ language: 'sv', words: [{ text: 'Hi', startMs: 0, endMs: 500 }, { text: 'there.', startMs: 500, endMs: 900 }] })
    expect(progress).toContain(0.5)
    await expect(whisperEngine(data, env).transcribe(media, { language: 'sv', model: 'base' }, () => undefined)).rejects.toThrow(/not downloaded/)
    await expect(whisperEngine(data, { ...env, FORMREC_WHISPER: path.join(dir, 'nope') }).transcribe(media, { language: 'en', model: 'tiny' }, () => undefined)).rejects.toThrow(/not installed/)
  })
})

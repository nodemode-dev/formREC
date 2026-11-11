/**
 * Speaker labels through the real app, a fake whisper-cli and real FFmpeg: a recording made by the studio's session
 * model (a host microphone and a guest's, each its own track and person, the guest starting half a second late) is
 * transcribed track by track and merged by time with the person on every word; VTT carries <v Name> voice tags, SRT and
 * TXT prefix the name; renaming a speaker renames it everywhere; one mixed track gets tinydiarize's Speaker 1 and 2;
 * the settings reach whisper-cli as flags; transcripts and settings written by 0.4.0 still read.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { PersonRecordingSchema } from '../src/model/person.js'
import { EBML_MAGIC, Sessions } from '../src/store/sessions.js'
import { finishSession } from '../src/studio/finish.js'
import { queueFor } from '../src/features/transcripts/index.js'
import { arg, forgetFake, installFake, makeWebm, placeModel, readRuns, transcribing, useFake } from './support/whisper-kit.js'
import { tempDir } from './helpers.js'

const TOKEN = 't'.repeat(40)
let app: App
let base: string
let dataDir: string
let log: string

/** The studio's session makes the recording's id; the tests call it "show-one" and this puts the real id in. */
let show = 'show-one'
const real = (text: string): string => text.replace('show-one', show)

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${real(p)}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const file = async (id: string, name: string): Promise<string> => (await fetch(`${base}/api/recordings/${real(id)}/${name}?token=${TOKEN}`)).text()
const idle = () => queueFor(app.features.library, dataDir).idle()

/** What each track "says", chosen by its length: the host's is 2 s long, the guest's 3 s. */
const SCRIPT = {
  '2': [{ text: 'Welcome to the show', from: 0, to: 1200 }],
  '3': [{ text: 'Thanks for having me', from: 1000, to: 2000 }],
  '4': [{ text: 'This is one mixed track', from: 0, to: 1000, turn: true }, { text: 'And a second voice answers', from: 1000, to: 2000, turn: false }],
}

/** A host and a guest recording through the session model, then saved as a recording. */
async function hostAndGuest(id: string): Promise<void> {
  const library = app.features.library
  let now = 1_000_000
  const sessions = new Sessions(library, () => now)
  const s = await sessions.create(id, 'audio')
  await sessions.control(s.id, 'start')
  const dir = await tempDir()
  const tracks = [
    { id: 'host-mic', owner: 'host', person: 'Host', host: true, startedAt: 1_000_000, seconds: 2 },
    { id: 'gabc-mic', owner: 'abc', person: 'Ada', host: false, startedAt: 1_000_500, seconds: 3 },
  ]
  for (const t of tracks) {
    const webm = path.join(dir, `${t.id}.webm`)
    makeWebm(webm, t.seconds, t.owner === 'host' ? 440 : 660)
    await sessions.addTrack(s.id, { id: t.id, kind: 'mic', person: t.person, host: t.host, owner: t.owner, mime: 'audio/webm', startedAt: t.startedAt })
    const bytes = await readFile(webm)
    expect(bytes.subarray(0, 4)).toEqual(EBML_MAGIC)
    await sessions.appendChunk(s.id, t.id, t.owner, 0, Readable.from([bytes]))
    await sessions.endTrack(s.id, t.id, t.owner, t.seconds * 1000)
  }
  now += 3500
  const stopped = await sessions.control(s.id, 'stop')
  const rec = await finishSession({ session: stopped, details: PersonRecordingSchema.parse({ title: 'Show', durationMs: 0 }), library, codebase: {}, now, remux: async () => true })
  expect(rec.tracks.map((t) => [t.person, t.offsetMs])).toEqual([['Host', 0], ['Ada', 500]])
  show = rec.id
}

beforeAll(async () => {
  dataDir = await tempDir()
  log = path.join(await tempDir(), 'runs.log')
  useFake(await installFake(), log, SCRIPT, { FAKE_WHISPER_SYSINFO: 'WHISPER : COREML = 1 | OPENVINO = 0 | METAL : EMBED_LIBRARY = 1 | CPU : NEON = 1 | ', FAKE_WHISPER_STARTUP: 'ggml_metal_init: found device: Apple M2' })
  await placeModel(dataDir, 'base')
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await app?.close()
  forgetFake()
})

describe('the installed build, as Settings shows it', () => {
  it('reports the backends read from whisper-cli and suggests a model for them', async () => {
    const status = (await call('/api/transcripts/status')).json
    expect(status.engine).toMatchObject({ name: 'whisper.cpp', available: true })
    expect(status.capabilities).toMatchObject({ probed: true, metal: true, coreml: true, gpu: true, backends: ['Metal', 'Core ML'], recommended: 'large-v3-turbo' })
    expect(status.models).toHaveLength(11)
    expect(status.models.find((m: any) => m.name === 'base')).toMatchObject({ present: true, partialBytes: 0, englishOnly: false, tdrz: false })
    expect(status.models.find((m: any) => m.name === 'small.en-tdrz')).toMatchObject({ present: false, tdrz: true, url: 'https://huggingface.co/akashmjn/tinydiarize-whisper.cpp/resolve/main/ggml-small.en-tdrz.bin' })
    expect(status.settings).toMatchObject({ device: 'auto', threads: 0, translate: false, mixedSpeakers: 'off', liveModel: 'auto' })
  })
})

describe('a host and a guest, each on their own track', () => {
  it('transcribes each track alone and merges the words by time, each labelled with its person', async () => {
    await hostAndGuest('show-one')
    const before = transcribing(await readRuns(log)).length
    expect((await call('/api/transcripts/show-one/transcribe', 'POST', {})).status).toBe(202)
    await idle()
    expect((await call('/api/transcripts/show-one/job')).json).toMatchObject({ state: 'done' })
    const runs = transcribing(await readRuns(log)).slice(before)
    expect(runs).toHaveLength(2)
    expect(runs.map((r) => arg(r, '-l'))).toEqual(['auto', 'auto'])
    const t = (await call('/api/transcripts/show-one')).json.transcript
    expect(t.engine).toBe('whisper.cpp base')
    // The guest started 500 ms into the take, so their 1000 ms is 1500 ms on the recording's timeline.
    expect(t.words.map((w: any) => [w.speaker, w.text, w.startMs])).toEqual([
      ['Host', 'Welcome', 0], ['Host', 'to', 300], ['Host', 'the', 600], ['Host', 'show', 900],
      ['Ada', 'Thanks', 1500], ['Ada', 'for', 1750], ['Ada', 'having', 2000], ['Ada', 'me', 2250],
    ])
    expect(t.segments).toEqual([
      { startMs: 0, endMs: 1200, text: 'Welcome to the show', speaker: 'Host' },
      { startMs: 1500, endMs: 2500, text: 'Thanks for having me', speaker: 'Ada' },
    ])
  })

  it('writes WebVTT voice tags, and SRT and TXT lines that start with the name', async () => {
    expect(await file('show-one', 'transcript.vtt')).toBe([
      'WEBVTT', '', '1', '00:00:00.000 --> 00:00:01.200', '<v Host>Welcome to the show', '', '2', '00:00:01.500 --> 00:00:02.500', '<v Ada>Thanks for having me', '',
    ].join('\n'))
    const srt = await file('show-one', 'transcript.srt')
    expect(srt).toContain('Host: Welcome to the show')
    expect(srt).toContain('Ada: Thanks for having me')
    expect(await file('show-one', 'transcript.txt')).toBe('[0:00] Host: Welcome to the show\n[0:01] Ada: Thanks for having me\n')
  })

  it('renames a speaker everywhere in that recording, and keeps the name through a new transcription', async () => {
    expect((await call('/api/transcripts/show-one/speakers')).json).toEqual({ speakers: [{ name: 'Host', words: 4 }, { name: 'Ada', words: 4 }], names: {} })
    const renamed = await call('/api/transcripts/show-one/speakers', 'PUT', { from: 'Ada', to: 'Ada Lovelace' })
    expect(renamed.status).toBe(200)
    expect(renamed.json).toMatchObject({ edited: false, speakerNames: { Ada: 'Ada Lovelace' } })
    expect(renamed.json.words.filter((w: any) => w.speaker === 'Ada Lovelace')).toHaveLength(4)
    expect(renamed.json.words.some((w: any) => w.speaker === 'Ada')).toBe(false)
    expect(renamed.json.segments.map((s: any) => s.speaker)).toEqual(['Host', 'Ada Lovelace'])
    expect(await file('show-one', 'transcript.vtt')).toContain('<v Ada Lovelace>Thanks for having me')
    expect(await file('show-one', 'transcript.vtt')).not.toContain('<v Ada>')
    expect(await file('show-one', 'transcript.srt')).toContain('Ada Lovelace: Thanks for having me')
    expect(await file('show-one', 'transcript.txt')).toContain('Ada Lovelace: Thanks')
    // The other recording is not touched, and bad renames are refused.
    expect((await call('/api/transcripts/show-one/speakers', 'PUT', { from: 'Nobody', to: 'X' })).status).toBe(404)
    expect((await call('/api/transcripts/show-one/speakers', 'PUT', { from: 'Host', to: '  ' })).status).toBe(400)
    expect((await call('/api/transcripts/show-one/speakers', 'PUT', { from: 'Host', to: 'Kim', extra: 1 })).status).toBe(400)
    expect((await call('/api/transcripts/nope/speakers', 'PUT', { from: 'a', to: 'b' })).status).toBe(404)
    await call('/api/transcripts/show-one/transcribe', 'POST', {})
    await idle()
    const again = (await call('/api/transcripts/show-one')).json.transcript
    expect(again.segments.map((s: any) => s.speaker)).toEqual(['Host', 'Ada Lovelace'])
    expect((await call('/api/transcripts/show-one/speakers', 'PUT', { from: 'Host', to: 'Kim' })).json.segments[0].speaker).toBe('Kim')
  })

  it('passes the Settings choices to whisper-cli: CPU, threads, translate', async () => {
    expect((await call('/api/transcripts/settings', 'PUT', { device: 'cpu', threads: 2, translate: true })).json).toMatchObject({ device: 'cpu', threads: 2, translate: true })
    const before = transcribing(await readRuns(log)).length
    await call('/api/transcripts/show-one/transcribe', 'POST', { language: 'de', replace: true })
    await idle()
    const runs = transcribing(await readRuns(log)).slice(before)
    expect(runs).toHaveLength(2)
    for (const r of runs) {
      expect(r.argv).toEqual(expect.arrayContaining(['-ng', '-tr']))
      expect(arg(r, '-t')).toBe('2')
      expect(arg(r, '-l')).toBe('de')
    }
    const t = (await call('/api/transcripts/show-one')).json.transcript
    expect(t).toMatchObject({ language: 'en', engine: 'whisper.cpp base (translated to English)' })
    await call('/api/transcripts/settings', 'PUT', { device: 'auto', threads: 0, translate: false })
  })
})

describe('one mixed track', () => {
  async function mixed(id: string): Promise<void> {
    const library = app.features.library
    await library.prepare(id)
    makeWebm(path.join(library.folder(id), 'video.webm'), 4)
    await library.save({ formrec: 1, id, title: 'Mixed', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 4000, video: 'video.webm', chapters: [] })
  }

  it('is transcribed without labels unless tinydiarize is chosen, which needs its model', async () => {
    await mixed('mixed-one')
    await call('/api/transcripts/mixed-one/transcribe', 'POST', {})
    await idle()
    expect((await call('/api/transcripts/mixed-one')).json.transcript.words.some((w: any) => w.speaker)).toBe(false)
    expect((await call('/api/transcripts/settings', 'PUT', { mixedSpeakers: 'tinydiarize' })).json.mixedSpeakers).toBe('tinydiarize')
    await call('/api/transcripts/mixed-one/transcribe', 'POST', {})
    await idle()
    expect((await call('/api/transcripts/mixed-one/job')).json).toMatchObject({ state: 'error', message: expect.stringMatching(/small\.en-tdrz model/) })
  })

  it('marks Speaker 1 and Speaker 2 with the small.en-tdrz model and -tdrz', async () => {
    await placeModel(dataDir, 'small.en-tdrz')
    const before = transcribing(await readRuns(log)).length
    await call('/api/transcripts/mixed-one/transcribe', 'POST', {})
    await idle()
    const run = transcribing(await readRuns(log)).slice(before)[0]!
    expect(run.argv).toContain('-tdrz')
    expect(path.basename(arg(run, '-m')!)).toBe('ggml-small.en-tdrz.bin')
    expect(arg(run, '-l')).toBe('en')
    const t = (await call('/api/transcripts/mixed-one')).json.transcript
    expect(t.engine).toBe('whisper.cpp small.en-tdrz')
    expect(t.segments.map((s: any) => [s.speaker, s.text])).toEqual([['Speaker 1', 'This is one mixed track'], ['Speaker 2', 'And a second voice answers']])
    expect(await file('mixed-one', 'transcript.vtt')).toContain('<v Speaker 2>And a second voice answers')
    expect((await call('/api/transcripts/mixed-one/speakers', 'PUT', { from: 'Speaker 2', to: 'Guest' })).json.segments[1].speaker).toBe('Guest')
    await call('/api/transcripts/settings', 'PUT', { mixedSpeakers: 'off' })
  })
})

describe('transcripts and settings from 0.4.0', () => {
  it('still read: no speakers, no draft flag, settings without the new fields', async () => {
    const library = app.features.library
    await library.prepare('old-one')
    await library.save({ formrec: 1, id: 'old-one', title: 'Old', summary: '', source: 'person', createdAt: new Date().toISOString(), durationMs: 2000, chapters: [] })
    await writeFile(path.join(library.folder('old-one'), 'transcripts.json'), JSON.stringify({
      language: 'en', engine: 'whisper.cpp base', edited: false,
      words: [{ text: 'Old', startMs: 0, endMs: 300 }, { text: 'words', startMs: 300, endMs: 700 }],
      segments: [{ startMs: 0, endMs: 700, text: 'Old words' }],
    }), { mode: 0o600 })
    const got = (await call('/api/transcripts/old-one')).json.transcript
    expect(got.segments).toEqual([{ startMs: 0, endMs: 700, text: 'Old words' }])
    expect(got.draft).toBeUndefined()
    expect((await call('/api/transcripts/old-one/speakers')).json).toEqual({ speakers: [], names: {} })
    expect((await call('/api/transcripts/old-one/speakers', 'PUT', { from: 'Host', to: 'X' })).status).toBe(404)
    await mkdir(path.join(dataDir, 'transcripts'), { recursive: true })
    await writeFile(path.join(dataDir, 'transcripts', 'settings.json'), JSON.stringify({ auto: true, model: 'tiny', language: 'fr', hidden: [] }), { mode: 0o600 })
    expect((await call('/api/transcripts/status')).json.settings).toEqual({ auto: true, model: 'tiny', language: 'fr', device: 'auto', threads: 0, translate: false, mixedSpeakers: 'off', liveModel: 'auto' })
    await call('/api/transcripts/settings', 'PUT', { auto: false, model: 'base', language: 'auto' })
  })
})

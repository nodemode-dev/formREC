/**
 * The Voice master's WAV on the server (src/studio/master.ts): ordered chunks into one fixed file, the header checked,
 * the sizes written at the end, and recording.json's `capture` filled from the file at save (src/studio/finish.ts),
 * through the studio feature's routes as well.
 */
import { describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { Library } from '../src/store/library.js'
import { EBML_MAGIC, SessionError, Sessions } from '../src/store/sessions.js'
import { finishMaster, fixSizes, MASTER_FILE, Masters, readMasterState } from '../src/studio/master.js'
import { finishSession } from '../src/studio/finish.js'
import { PersonRecordingSchema } from '../src/model/person.js'
import { RecordingSchema } from '../src/model/recording.js'
import { createApp } from '../src/app.js'
import { encodePcm24, parseWavHeader, wavHeader } from '../shared/wav.js'
import { tempDir } from './helpers.js'

const FORMAT = { sampleRate: 48_000, channels: 1, bitsPerSample: 24 } as const
const body = (bytes: Uint8Array): Readable => Readable.from([Buffer.from(bytes)])
const tone = (n: number): Uint8Array => encodePcm24(Float32Array.from({ length: n }, (_, i) => Math.sin(i / 10) * 0.5))
const firstChunk = (n: number): Uint8Array => Buffer.concat([wavHeader(FORMAT), tone(n)])

async function take() {
  let now = 2_000_000
  const sessions = new Sessions(new Library(await tempDir()), () => now)
  const s = await sessions.create('Voice', 'audio')
  await sessions.control(s.id, 'start')
  return { sessions, masters: new Masters(sessions), id: s.id, tick: (ms: number) => { now += ms } }
}

const DETAILS = {
  title: 'Voice', durationMs: 0,
  capture: {
    preset: 'voice-master', requested: { quality: '1080p', width: 1920, height: 1080 }, micEffects: false, roomToneMs: 8000,
    tracks: [{ kind: 'mic', label: 'Built-in microphone', settings: { sampleRate: 48_000, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } }],
    // A client's word about the master is never taken: the server fills it from its own file.
    master: { file: MASTER_FILE, sampleRate: 1, bitsPerSample: 1, channels: 1, bytes: 1, durationMs: 1, complete: true },
    levels: { clips: [{ atMs: 3200, peakDb: 0 }] },
  },
}

describe('the master WAV', () => {
  it('appends chunks in order, refuses gaps, takes repeats, and writes the sizes at the end', async () => {
    const { masters, id, sessions } = await take()
    expect(await masters.append(id, 0, body(firstChunk(4800)))).toEqual({ accepted: true, next: 1, bytes: 44 + 14_400 })
    expect(await masters.append(id, 0, body(tone(10)))).toEqual({ accepted: false, next: 1, bytes: 44 + 14_400 })
    await expect(masters.append(id, 3, body(tone(10)))).rejects.toMatchObject({ status: 409, extra: { next: 1 } })
    await masters.append(id, 1, body(tone(4800)))
    const file = path.join(sessions.library.folder(id), MASTER_FILE)
    expect(parseWavHeader(await readFile(file))?.dataBytes).toBe(0xffffffff)
    const state = await masters.end(id, 200)
    expect(state).toMatchObject({ chunks: 2, bytes: 44 + 28_800, ended: true, durationMs: 200, format: FORMAT })
    const bytes = await readFile(file)
    expect(bytes.readUInt32LE(4)).toBe(36 + 28_800)
    expect(bytes.readUInt32LE(40)).toBe(28_800)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    await expect(masters.append(id, 2, body(tone(10)))).rejects.toMatchObject({ status: 409, extra: { final: true } })
  })

  it('refuses a first chunk that is not a PCM WAV, and a take that has not started or is saved', async () => {
    const { masters, id, sessions } = await take()
    await expect(masters.append(id, 0, body(Buffer.concat([EBML_MAGIC, Buffer.alloc(100)])))).rejects.toMatchObject({ status: 415 })
    expect(await readMasterState(sessions.library, id)).toBeUndefined()
    const fresh = await sessions.create('Later', 'audio')
    await expect(masters.append(fresh.id, 0, body(firstChunk(10)))).rejects.toBeInstanceOf(SessionError)
  })

  it('leaves a short file alone when fixing sizes', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'x.wav')
    await (await import('node:fs/promises')).writeFile(file, Buffer.alloc(10))
    expect(await fixSizes(file)).toBe(10)
  })
})

describe('the capture in recording.json', () => {
  it('saves the capture with the master described from the file, DSP flags and clips as sent', async () => {
    const { masters, id, sessions, tick } = await take()
    await masters.append(id, 0, body(firstChunk(48_000)))
    tick(1000)
    const stopped = await sessions.control(id, 'stop')
    const rec = await finishSession({ session: stopped, details: PersonRecordingSchema.parse(DETAILS), library: sessions.library, codebase: {}, now: 0, remux: async () => false })
    expect(rec.capture?.master).toEqual({ file: MASTER_FILE, bytes: 44 + 144_000, durationMs: 1000, complete: false, ...FORMAT })
    expect(rec.capture?.tracks[0]?.settings).toMatchObject({ echoCancellation: false, noiseSuppression: false, autoGainControl: false })
    expect(rec.capture?.levels?.clips).toEqual([{ atMs: 3200, peakDb: 0 }])
    const saved = RecordingSchema.parse(JSON.parse(await readFile(path.join(sessions.library.folder(id), 'recording.json'), 'utf8')))
    expect(saved.capture?.preset).toBe('voice-master')
    expect((await readFile(path.join(sessions.library.folder(id), MASTER_FILE))).readUInt32LE(40)).toBe(144_000)
  })

  it('writes no master when the take has none, and no capture when Save sent none', async () => {
    const { id, sessions } = await take()
    expect(await finishMaster(sessions.library, id)).toBeUndefined()
    const stopped = await sessions.control(id, 'stop')
    const rec = await finishSession({ session: stopped, details: PersonRecordingSchema.parse(DETAILS), library: sessions.library, codebase: {}, now: 0, remux: async () => false })
    expect(rec.capture?.master).toBeUndefined()
    const { id: other, sessions: s2 } = await take()
    const plain = await finishSession({ session: await s2.control(other, 'stop'), details: PersonRecordingSchema.parse({ title: 'Plain', durationMs: 0 }), library: s2.library, codebase: {}, now: 0, remux: async () => false })
    expect(plain.capture).toBeUndefined()
  })
})

describe('the studio feature routes', () => {
  it('takes the master over HTTP and serves it with the recording', async () => {
    const TOKEN = 'm'.repeat(40)
    const app = createApp({ dataDir: await tempDir(), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    const auth = { Authorization: `Bearer ${TOKEN}` }
    const json = async (p: string, method: string, data?: unknown): Promise<any> => {
      const res = await fetch(`${base}${p}`, { method, headers: { ...auth, 'Content-Type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) })
      return { status: res.status, body: await res.json() }
    }
    try {
      const s = (await json('/api/sessions', 'POST', { title: 'Voice', mode: 'audio' })).body
      await json(`/api/sessions/${s.id}/control`, 'POST', { action: 'start' })
      const chunk = await fetch(`${base}/api/studio/takes/${s.id}/master?seq=0`, { method: 'POST', headers: auth, body: Buffer.from(firstChunk(4800)) })
      expect(await chunk.json()).toMatchObject({ accepted: true, next: 1 })
      const gap = await fetch(`${base}/api/studio/takes/${s.id}/master?seq=5`, { method: 'POST', headers: auth, body: Buffer.from(tone(10)) })
      expect(gap.status).toBe(409)
      expect(await gap.json()).toMatchObject({ next: 1 })
      expect((await json(`/api/studio/takes/${s.id}/master/end`, 'POST', { durationMs: 100 })).body).toMatchObject({ ended: true })
      await json(`/api/sessions/${s.id}/control`, 'POST', { action: 'stop' })
      const saved = await json(`/api/sessions/${s.id}/save`, 'POST', DETAILS)
      expect(saved.body.capture.master).toMatchObject({ file: MASTER_FILE, bytes: 44 + 14_400, complete: true })
      const wav = await fetch(`${base}/api/recordings/${s.id}/${MASTER_FILE}?token=${TOKEN}`)
      expect(wav.status).toBe(200)
      expect(wav.headers.get('content-type')).toBe('audio/wav')
      expect(Buffer.from(await wav.arrayBuffer()).readUInt32LE(40)).toBe(14_400)
      expect((await fetch(`${base}/api/recordings/${s.id}/${MASTER_FILE}`)).status).toBe(401)
    } finally {
      await app.close()
    }
  })
})

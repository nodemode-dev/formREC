import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { Library } from '../src/store/library.js'
import { EBML_MAGIC, GUEST_TRACKS, MAX_WAITING, Sessions, SessionError, takeTime } from '../src/store/sessions.js'
import { finishSession, mainPicture, placeTracks, takeDurationMs } from '../src/studio/finish.js'
import { PersonRecordingSchema } from '../src/model/person.js'
import { tempDir } from './helpers.js'

const body = (text: string): Readable => Readable.from([Buffer.from(text)])
/** A first chunk: WebM starts with the EBML magic. */
const first = (text: string): Readable => Readable.from([Buffer.concat([EBML_MAGIC, Buffer.from(text)])])

async function setup() {
  let now = 1_000_000
  const clock = { tick: (ms: number) => { now += ms }, now: () => now }
  const sessions = new Sessions(new Library(await tempDir()), clock.now)
  return { sessions, clock }
}

const track = (kind: 'screen' | 'camera' | 'mic', owner = 'host', startedAt = 1_000_000) => ({
  id: owner === 'host' ? `host-${kind}` : `g${owner}-${kind}`,
  kind, person: owner === 'host' ? 'Host' : 'Ada', host: owner === 'host', owner, mime: 'video/webm', startedAt,
})

describe('sessions', () => {
  it('runs a take: start, pause, resume, stop, with paused time left out', async () => {
    const { sessions, clock } = await setup()
    const s = await sessions.create('Episode 1', 'camera')
    expect(s.state).toBe('ready')
    await sessions.control(s.id, 'start')
    clock.tick(5000)
    await sessions.control(s.id, 'pause')
    clock.tick(3000)
    expect((await sessions.control(s.id, 'pause')).state).toBe('paused')
    await sessions.control(s.id, 'resume')
    clock.tick(2000)
    const stopped = await sessions.control(s.id, 'stop')
    expect(stopped.take).toMatchObject({ pausedMs: 3000 })
    expect(takeDurationMs(stopped, clock.now())).toBe(7000)
    await expect(sessions.control(s.id, 'start')).rejects.toThrow('already been recorded')
    await expect(sessions.control(s.id, 'resume')).rejects.toBeInstanceOf(SessionError)
  })

  it('counts a pause that is still running when asked mid-take', async () => {
    const { sessions, clock } = await setup()
    const s = await sessions.create('T', 'audio')
    await sessions.control(s.id, 'start')
    clock.tick(1000)
    const paused = await sessions.control(s.id, 'pause')
    clock.tick(4000)
    expect(takeDurationMs(paused, clock.now())).toBe(1000)
    expect(takeDurationMs(await sessions.create('U', 'audio'), clock.now())).toBe(0)
  })

  it('appends chunks in order, accepts repeats, refuses gaps, strangers and ended tracks', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'camera')
    await expect(sessions.addTrack(s.id, track('camera'))).rejects.toThrow('not recording')
    await sessions.control(s.id, 'start')
    await sessions.addTrack(s.id, track('camera'))
    await expect(sessions.appendChunk(s.id, 'host-camera', 'host', 0, body('not webm'))).rejects.toThrow('must be WebM')
    expect(await sessions.appendChunk(s.id, 'host-camera', 'host', 0, first('aa'))).toEqual({ accepted: true, next: 1, bytes: 6 })
    expect(await sessions.appendChunk(s.id, 'host-camera', 'host', 0, first('aa'))).toEqual({ accepted: false, next: 1, bytes: 6 })
    await expect(sessions.appendChunk(s.id, 'host-camera', 'host', 5, body('x'))).rejects.toMatchObject({ status: 409, extra: { next: 1 } })
    await expect(sessions.appendChunk(s.id, 'host-camera', 'gabc', 1, body('x'))).rejects.toThrow('belongs to someone else')
    await expect(sessions.appendChunk(s.id, 'host-mic', 'host', 0, body('x'))).rejects.toThrow('no track')
    await sessions.appendChunk(s.id, 'host-camera', 'host', 1, body('bbb'))
    await sessions.endTrack(s.id, 'host-camera', 'host', 1234)
    await expect(sessions.appendChunk(s.id, 'host-camera', 'host', 2, body('c'))).rejects.toMatchObject({ extra: { final: true } })
    expect((await sessions.endTrack(s.id, 'host-camera', 'host', 99)).durationMs).toBe(1234)
    expect((await readFile(sessions.library.trackFile(s.id, 'host-camera'))).subarray(4).toString()).toBe('aabbb')
  })

  it('serialises concurrent chunks for one track', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'audio')
    await sessions.control(s.id, 'start')
    await sessions.addTrack(s.id, track('mic'))
    const seqs = Array.from({ length: MAX_WAITING + 1 }, (_, n) => n)
    const results = await Promise.allSettled(seqs.map((n) => sessions.appendChunk(s.id, 'host-mic', 'host', n, n === 0 ? first('0') : body(String(n)))))
    expect(results.map((r) => r.status)).toEqual([...seqs.slice(0, -1).map(() => 'fulfilled'), 'rejected'])
    expect((results.at(-1) as PromiseRejectedResult).reason).toMatchObject({ status: 429 })
    expect((await readFile(sessions.library.trackFile(s.id, 'host-mic'))).subarray(4).toString()).toBe(seqs.slice(0, -1).join(''))
  })

  it('gives a second recording of the same source its own track (a guest who reloaded)', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'audio')
    await sessions.control(s.id, 'start')
    await sessions.addTrack(s.id, track('mic', 'abc'))
    expect((await sessions.addTrack(s.id, track('mic', 'abc'))).id).toBe('gabc-mic-2')
    expect((await sessions.addTrack(s.id, track('mic', 'abc'))).id).toBe('gabc-mic-3')
    const once = await sessions.addTrack(s.id, { ...track('camera', 'abc'), nonce: 'r1' })
    expect((await sessions.addTrack(s.id, { ...track('camera', 'abc'), nonce: 'r1' })).id).toBe(once.id)
    expect((await sessions.addTrack(s.id, { ...track('camera', 'abc'), nonce: 'r2' })).id).toBe('gabc-camera-2')
    await expect(sessions.addTrack(s.id, { ...track('mic', 'abc'), owner: 'evil' })).rejects.toThrow('belongs to someone else')
    await expect(sessions.get('nope')).rejects.toThrow('no session')
  })
})

describe('finishing a session', () => {
  it('places tracks by offset, picks the main picture and makes chapters', async () => {
    const { sessions, clock } = await setup()
    const s = await sessions.create('Pod', 'screen')
    await sessions.control(s.id, 'start')
    await sessions.addTrack(s.id, track('screen'))
    await sessions.addTrack(s.id, { ...track('mic', 'abc'), startedAt: 1_000_250 })
    await sessions.addTrack(s.id, track('camera'))
    await sessions.appendChunk(s.id, 'host-screen', 'host', 0, first('scr'))
    await sessions.appendChunk(s.id, 'gabc-mic', 'abc', 0, first('mic'))
    await sessions.endTrack(s.id, 'host-screen', 'host', 9000)
    await sessions.endTrack(s.id, 'gabc-mic', 'abc', 8500)
    clock.tick(9000)
    const stopped = await sessions.control(s.id, 'stop')
    const placed = placeTracks(stopped)
    expect(placed.map((t) => [t.id, t.offsetMs, t.complete])).toEqual([['host-screen', 0, true], ['gabc-mic', 250, true]])
    expect(mainPicture(placed)).toBe('track-host-screen.webm')
    const remuxed: string[] = []
    const rec = await finishSession({
      session: stopped,
      details: PersonRecordingSchema.parse({ title: 'Pod 1', durationMs: 0, marks: [{ title: 'Intro', atMs: 0 }, { title: 'Guest', atMs: 4000 }] }),
      library: sessions.library,
      codebase: {},
      now: clock.now(),
      remux: async (f) => { remuxed.push(f); return true },
    })
    expect(rec).toMatchObject({ mode: 'screen', video: 'track-host-screen.webm', durationMs: 9000 })
    expect(rec.chapters.map((c) => [c.title, c.startMs, c.endMs])).toEqual([['Intro', 0, 4000], ['Guest', 4000, 9000]])
    expect(remuxed).toHaveLength(2)
    expect(await sessions.library.get(s.id)).toMatchObject({ tracks: [{ id: 'host-screen' }, { id: 'gabc-mic' }] })
  })

  it('has no main picture for audio and refuses to save a running take', async () => {
    expect(mainPicture([{ id: 'host-mic', kind: 'mic', person: 'H', host: true, file: 'track-host-mic.webm', offsetMs: 0, durationMs: 1, bytes: 1, complete: true }])).toBeUndefined()
    expect(mainPicture([{ id: 'gx-camera', kind: 'camera', person: 'G', host: false, file: 'track-gx-camera.webm', offsetMs: 0, durationMs: 1, bytes: 1, complete: true }])).toBe('track-gx-camera.webm')
    const { sessions } = await setup()
    const s = await sessions.create('T', 'audio')
    await sessions.control(s.id, 'start')
    await expect(finishSession({ session: await sessions.get(s.id), details: PersonRecordingSchema.parse({ title: 'T', durationMs: 0 }), library: sessions.library, codebase: {}, now: 0 })).rejects.toThrow('stop the take')
  })
})

describe('guest limits', () => {
  it('caps the tracks one guest may register and keeps slots for the host', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'camera')
    await sessions.control(s.id, 'start')
    for (let i = 0; i < GUEST_TRACKS; i += 1) await sessions.addTrack(s.id, { ...track('mic', 'abc'), nonce: `n${i}` })
    await expect(sessions.addTrack(s.id, { ...track('mic', 'abc'), nonce: 'more' })).rejects.toMatchObject({ status: 429 })
    for (let g = 0; g < 4; g += 1) {
      for (let i = 0; i < GUEST_TRACKS; i += 1) await sessions.addTrack(s.id, { ...track('mic', `g${g}`), nonce: `n${i}` }).catch(() => undefined)
    }
    await expect(sessions.addTrack(s.id, { ...track('mic', 'late'), nonce: 'x' })).rejects.toThrow('the guests have used every track')
    expect((await sessions.addTrack(s.id, track('camera'))).id).toBe('host-camera')
  })

  it('checks a guest\'s bytes across its tracks in one step', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'camera')
    await sessions.control(s.id, 'start')
    await sessions.addTrack(s.id, track('mic', 'abc'))
    await sessions.addTrack(s.id, track('camera', 'abc'))
    const both = await Promise.all([
      sessions.appendChunk(s.id, 'gabc-mic', 'abc', 0, first('m')),
      sessions.appendChunk(s.id, 'gabc-camera', 'abc', 0, first('c')),
    ])
    expect(both.map((r) => r.accepted)).toEqual([true, true])
  })
})

describe('pauses and saving', () => {
  it('places a track that started after a pause by take time, and records the pauses', async () => {
    const { sessions, clock } = await setup()
    const s = await sessions.create('T', 'audio')
    await sessions.control(s.id, 'start')
    clock.tick(2000)
    await sessions.control(s.id, 'pause')
    clock.tick(5000)
    await sessions.control(s.id, 'resume')
    clock.tick(1000)
    const late = await sessions.addTrack(s.id, { ...track('mic', 'abc'), startedAt: clock.now() })
    expect(late.takeOffsetMs).toBe(3000)
    await sessions.control(s.id, 'pause')
    clock.tick(1000)
    const during = await sessions.addTrack(s.id, { ...track('camera', 'abc'), startedAt: clock.now() })
    expect(during.takeOffsetMs).toBe(3000)
    const stopped = await sessions.control(s.id, 'stop')
    expect(stopped.take?.pauses).toEqual([{ atMs: 2000, lengthMs: 5000 }, { atMs: 3000, lengthMs: 1000 }])
    expect(takeTime({ startedAt: 0, pausedMs: 0, pauses: [] }, 1000)).toBe(1000)
    expect(takeTime({ startedAt: 0, pausedMs: 500, pausedAt: 2000, pauses: [] }, 2600)).toBe(1500)
  })

  it('saves once: refuses writes while saving and after, and a second save', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'audio')
    await expect(sessions.beginSave(s.id)).rejects.toThrow('stop the take')
    await sessions.control(s.id, 'start')
    await sessions.addTrack(s.id, track('mic'))
    await sessions.control(s.id, 'stop')
    await sessions.appendChunk(s.id, 'host-mic', 'host', 0, first('late but welcome'))
    await sessions.beginSave(s.id)
    await expect(sessions.beginSave(s.id)).rejects.toThrow('already being saved')
    await expect(sessions.appendChunk(s.id, 'host-mic', 'host', 1, body('x'))).rejects.toMatchObject({ extra: { final: true } })
    await expect(sessions.endTrack(s.id, 'host-mic', 'host', 1)).rejects.toThrow('saved')
    expect((await sessions.abandonSave(s.id)).state).toBe('stopped')
    await sessions.beginSave(s.id)
    expect((await sessions.markSaved(s.id)).state).toBe('saved')
    expect((await sessions.abandonSave(s.id)).state).toBe('saved')
  })

  it('refuses writes before the take starts', async () => {
    const { sessions } = await setup()
    const s = await sessions.create('T', 'audio')
    await expect(sessions.appendChunk(s.id, 'host-mic', 'host', 0, first(''))).rejects.toThrow('has not started')
  })
})

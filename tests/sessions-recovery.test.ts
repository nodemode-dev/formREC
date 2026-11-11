/** Crash recovery (P-04, R1-56): unsaved takes are listed, recovered into recordings or discarded, never swept. */
import { describe, expect, it } from 'vitest'
import { readdir, utimes } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Library } from '../src/store/library.js'
import { EBML_MAGIC, LIVE_MS, Sessions, SessionError, estimateDuration } from '../src/store/sessions.js'
import { recoverSession } from '../src/studio/recover.js'
import { tempDir } from './helpers.js'

const first = (text: string): Readable => Readable.from([Buffer.concat([EBML_MAGIC, Buffer.from(text)])])

async function crashedTake(state: 'recording' | 'paused' | 'stopped' = 'recording') {
  const t0 = Date.now() - 60 * 60 * 1000
  let now = t0
  const sessions = new Sessions(new Library(await tempDir()), () => now)
  const s = await sessions.create('Lost take', 'camera')
  await sessions.control(s.id, 'start')
  await sessions.addTrack(s.id, { id: 'host-camera', kind: 'camera', person: 'Host', host: true, owner: 'host', mime: 'video/webm', startedAt: t0 })
  await sessions.addTrack(s.id, { id: 'host-mic', kind: 'mic', person: 'Host', host: true, owner: 'host', mime: 'audio/webm', startedAt: t0 })
  await sessions.appendChunk(s.id, 'host-camera', 'host', 0, first('picture'))
  await sessions.appendChunk(s.id, 'host-mic', 'host', 0, first('voice'))
  now = t0 + 4000
  if (state === 'paused') await sessions.control(s.id, 'pause')
  if (state === 'stopped') await sessions.control(s.id, 'stop')
  // The last write happened 8 s into the take; then the app died and an hour went by.
  const last = new Date(t0 + 8000)
  const dir = sessions.library.folder(s.id)
  for (const f of await readdir(dir)) await utimes(path.join(dir, f), last, last)
  now = t0 + 60 * 60 * 1000
  return { sessions, id: s.id, t0, setNow: (ms: number) => { now = ms } }
}

describe('unsaved takes', () => {
  it('lists a crashed take with its tracks and the length it reached', async () => {
    const { sessions, id } = await crashedTake()
    const takes = await sessions.list()
    expect(takes).toHaveLength(1)
    expect(takes[0]).toMatchObject({ id, title: 'Lost take', state: 'recording', live: false, recoverable: true, durationMs: 8000 })
    expect(takes[0]!.tracks.map((t) => t.id).sort()).toEqual(['host-camera', 'host-mic'])
  })

  it('recovers it into a recording through the save path, unfinished tracks marked incomplete', async () => {
    const { sessions, id } = await crashedTake()
    const rec = await recoverSession(sessions, id, { title: 'Found it' }, {}, async () => false)
    expect(rec.title).toBe('Found it')
    expect(rec.durationMs).toBe(8000)
    expect(rec.tracks?.map((t) => [t.id, t.complete]).sort()).toEqual([['host-camera', false], ['host-mic', false]])
    expect(rec.video).toBe('track-host-camera.webm')
    expect(await sessions.library.exists(id)).toBe(true)
    expect(await sessions.list()).toEqual([])
    await expect(recoverSession(sessions, id, {}, {}, async () => false)).rejects.toThrow(/already/)
  })

  it('leaves the pause out of a take that crashed while paused', async () => {
    const { sessions, id } = await crashedTake('paused')
    expect((await sessions.list())[0]!.durationMs).toBe(4000)
    const rec = await recoverSession(sessions, id, {}, {}, async () => false)
    expect(rec.durationMs).toBe(4000)
  })

  it('refuses a take that is still being written to', async () => {
    const { sessions, id, t0, setNow } = await crashedTake()
    setNow(t0 + 8000 + LIVE_MS / 2)
    expect((await sessions.list())[0]!.live).toBe(true)
    await expect(sessions.closeForRecovery(id)).rejects.toThrow(SessionError)
  })

  it('discards only on request and never a saved recording', async () => {
    const { sessions, id } = await crashedTake('stopped')
    const other = await crashedTake('stopped')
    await recoverSession(other.sessions, other.id, {}, {}, async () => false)
    await expect(other.sessions.discard(other.id)).rejects.toThrow(/saved recording/)
    await sessions.discard(id)
    expect(await sessions.list()).toEqual([])
    await expect(sessions.get(id)).rejects.toThrow(/no session/)
  })

  it('a take never started has nothing to recover', async () => {
    const sessions = new Sessions(new Library(await tempDir()))
    const s = await sessions.create('Empty', 'audio')
    expect((await sessions.list())[0]).toMatchObject({ recoverable: false, durationMs: 0 })
    await expect(sessions.closeForRecovery(s.id)).rejects.toThrow(/nothing recorded/)
    expect(estimateDuration(s, Date.now())).toBe(0)
  })
})

describe('the orphan sweep', () => {
  it('never removes a folder that holds a take, however old', async () => {
    const { sessions, id } = await crashedTake()
    const lib = sessions.library
    const upload = await lib.prepare('upload-only')
    const old = new Date(Date.now() - 3 * 86_400_000)
    await utimes(upload, old, old)
    await utimes(lib.folder(id), old, old)
    expect(await lib.sweepOrphans(86_400_000)).toEqual(['upload-only'])
    expect((await sessions.list()).map((t) => t.id)).toEqual([id])
  })
})

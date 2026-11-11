/**
 * Clips at their edges, through the running app: two requests at once, a clip of a clip, an audio-only recording, a
 * recording with chapters but no transcript, one with neither, a span past the end of the recording, and that reading
 * the clips list or the highlights writes nothing into the source's folder. Each refusal must say why. Needs FFmpeg with
 * the subtitles filter and flite (as clips-make.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { ffmpegInfo } from '../src/features/edit/media.js'
import { speechTake, startApp, type Fixture, type TestApp } from './clips-kit.js'

let t: TestApp
let main: Fixture
let canRun = false
const dir = (id: string): string => path.join(main.dir, 'recordings', id)

const flite = (): boolean => {
  try { return execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).includes('flite') } catch { return false }
}

beforeAll(async () => {
  const info = await ffmpegInfo()
  canRun = info.found && info.subtitles && flite()
  if (!canRun) return
  main = await speechTake(undefined, 'tour')
  for (const id of ['audio-only', 'no-transcript', 'bare']) await speechTake(main.dir, id)
  const lib = main.library
  const audio = (await lib.get('audio-only'))!
  await lib.save({ ...audio, video: undefined, tracks: audio.tracks!.filter((x) => x.kind === 'mic') })
  await rm(path.join(dir('no-transcript'), 'transcripts.json'), { force: true })
  const bare = (await lib.get('bare'))!
  await lib.save({ ...bare, chapters: [] })
  await rm(path.join(dir('bare'), 'transcripts.json'), { force: true })
  t = await startApp(main.dir)
}, 300_000)

afterAll(async () => { if (t) await t.app.close() })

describe('clips at their edges', () => {
  it('two requests at once make one set of clips; the other is refused and says so', async () => {
    if (!canRun) return
    const [a, b] = await Promise.all([t.call('/api/clips/tour', 'POST', { count: 1, shapes: ['1:1'] }), t.call('/api/clips/tour', 'POST', { count: 1, shapes: ['1:1'] })])
    const codes = [a.status, b.status].sort()
    expect(codes, JSON.stringify([a.body, b.body])).toEqual([201, 409])
    const refused = a.status === 409 ? a : b
    expect(refused.body.error).toMatch(/already being made/)
    const list = await t.call('/api/clips/tour')
    expect(list.body.clips).toHaveLength(1)
    expect(list.body.running).toBeNull()
  }, 240_000)

  it('reading the clips and the highlights writes nothing into the source folder', async () => {
    if (!canRun) return
    await t.call('/api/clips/tour')
    await t.call('/api/clips/tour/highlights')
    expect(existsSync(path.join(dir('tour'), 'workspace.json'))).toBe(false)
  }, 60_000)

  it('a clip of a clip is a clip of the clip, or says why not', async () => {
    if (!canRun) return
    const first = (await t.call('/api/clips/tour')).body.clips[0]
    expect(first).toBeTruthy()
    const res = await t.call(`/api/clips/${first.id}`, 'POST', { count: 1, shapes: ['9:16'], minMs: 5000, maxMs: 60000 })
    if (res.status === 201) {
      expect(res.body.clips[0].sourceId).toBe(first.id)
      const rec = await main.library.get(res.body.clips[0].id)
      expect(rec?.clipOf?.id).toBe(first.id)
    } else {
      expect([400, 409]).toContain(res.status)
      expect(String(res.body.error).length).toBeGreaterThan(20)
    }
    expect(existsSync(path.join(dir(first.id), 'recording.json'))).toBe(true)
  }, 240_000)

  it('an audio-only recording is refused with a reason, not rendered as a black picture', async () => {
    if (!canRun) return
    const res = await t.call('/api/clips/audio-only', 'POST', { count: 1 })
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error).toMatch(/no picture|audio/i)
    expect((await t.call('/api/clips/audio-only')).body.clips).toHaveLength(0)
  }, 120_000)

  it('without a transcript the chapters are cut at; with neither it says to make a transcript', async () => {
    if (!canRun) return
    const chapters = await t.call('/api/clips/no-transcript/highlights')
    expect(chapters.status, JSON.stringify(chapters.body)).toBe(200)
    expect(chapters.body.highlights.length).toBeGreaterThan(0)
    const none = await t.call('/api/clips/bare', 'POST', { count: 1 })
    expect(none.status).toBe(409)
    expect(none.body.error).toMatch(/no transcript and no chapters/)
  }, 120_000)

  it('a span past the end of the recording is refused with the length; one that runs over the end stops at it', async () => {
    if (!canRun) return
    const past = await t.call('/api/clips/tour', 'POST', { picks: [{ startMs: main.durationMs + 5000, endMs: main.durationMs + 40000 }] })
    expect(past.status, JSON.stringify(past.body)).toBe(400)
    expect(String(past.body.error)).toMatch(/after the last sentence of the recording \(\d+ s long\)/)
    const over = await t.call('/api/clips/tour', 'POST', { picks: [{ startMs: main.durationMs - 25000, endMs: main.durationMs + 20000 }], shapes: ['16:9'] })
    expect(over.status, JSON.stringify(over.body)).toBe(201)
    expect(over.body.clips[0].endMs).toBeLessThanOrEqual(main.durationMs)
  }, 240_000)
})

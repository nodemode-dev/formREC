/**
 * Short clips, for real: a studio take with FFmpeg's flite speech and a transcript is turned into clips through the
 * running app (POST /api/clips/:id) and edit's exporter. Checks the sizes and lengths of the files, that each clip
 * starts and ends at sentence edges, the layouts (screen above camera for 9:16, a centred crop for 1:1), captions
 * burnt in (a pixel check at a caption time against a pause), each clip being a recording of its own with `clipOf`,
 * the AI picker against a fake Anthropic endpoint that checks the request shape, and the source folder being byte for
 * byte the same afterwards. Needs FFmpeg with the subtitles filter and flite.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { ffmpegInfo } from '../src/features/edit/media.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { pickHighlights } from '../src/features/clips/make.js'
import { readTranscript } from '../src/features/transcripts/store.js'
import { describe as media, fingerprint, frameAt, GAP_MS, speechTake, startApp, whitePixels, type Fixture, type TestApp } from './clips-kit.js'

let fx: Fixture
let t: TestApp
let canRun = false
let before: Record<string, string>

const flite = (): boolean => {
  try { return execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).includes('flite') } catch { return false }
}

beforeAll(async () => {
  const info = await ffmpegInfo()
  canRun = info.found && info.subtitles && flite()
  if (!canRun) return
  fx = await speechTake()
  t = await startApp(fx.dir)
  before = await fingerprint(path.join(fx.dir, 'recordings', fx.id))
}, 300_000)

afterAll(async () => { if (t) await t.app.close() })

const sentenceAt = (ms: number) => fx.spans.find((s) => Math.abs(s.startMs - ms) <= 200)
const sentenceEnding = (ms: number) => fx.spans.find((s) => ms >= s.endMs && ms - s.endMs <= 350)

describe('clips of a real recording', () => {
  let made: any
  let rows: any[] = []

  it('makes two 9:16 clips: 720 by 1280, 15 to 60 seconds, cut at sentence edges, each a recording with clipOf', async () => {
    if (!canRun) return
    const res = await t.call(`/api/clips/${fx.id}`, 'POST', { count: 2, shapes: ['9:16'] })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    made = res.body
    rows = made.clips
    expect(existsSync(path.join(fx.dir, 'recordings', fx.id, 'workspace.json')), 'making clips writes nothing in the source').toBe(false)
    expect(rows).toHaveLength(2)
    expect(made.picked.method).toBe('heuristic')
    expect(made.picked.explain).toMatch(/Sentences end at/)
    for (const row of rows) {
      const rec = await fx.library.get(row.id)
      expect(rec?.clipOf).toMatchObject({ id: fx.id, shape: '9:16' })
      expect(rec!.clipOf!.startMs).toBe(row.startMs)
      const file = path.join(fx.dir, 'recordings', row.id, rec!.video!)
      const info = media(file)
      expect([info.width, info.height]).toEqual([720, 1280])
      expect(info.audio).toBe(true)
      expect(info.durationMs).toBeGreaterThanOrEqual(15_000 - 100)
      expect(info.durationMs).toBeLessThanOrEqual(60_000 + 100)
      expect(Math.abs(info.durationMs - (row.endMs - row.startMs))).toBeLessThan(250)
      expect(sentenceAt(row.startMs), `start ${row.startMs} is at a sentence start`).toBeDefined()
      expect(sentenceEnding(row.endMs), `end ${row.endMs} is at a sentence end`).toBeDefined()
      expect(rec!.title.length).toBeGreaterThan(5)
    }
    expect(rows[0].endMs).toBeLessThanOrEqual(rows[1].startMs)
  }, 280_000)

  it('lists them with their spans, shapes and links, and the clips carry a transcript of their own', async () => {
    if (!canRun) return
    const list = await t.call(`/api/clips/${fx.id}`)
    expect(list.status).toBe(200)
    expect(list.body.clips.map((c: any) => c.id).sort()).toEqual(rows.map((r) => r.id).sort())
    expect(list.body.clips[0]).toMatchObject({ sourceId: fx.id, shape: '9:16' })
    expect(list.body.clips[0].player).toMatch(/#\/f\/.+/)
    expect(list.body.running).toBeNull()
    const own = await readTranscript(fx.library, rows[0].id)
    expect(own?.words.length).toBeGreaterThan(20)
    expect(own!.words[0]!.startMs).toBeLessThan(600)
  })

  it('burns captions into the frames: white text at a caption time, none in a pause', async () => {
    if (!canRun) return
    const row = rows[0]
    const rec = (await fx.library.get(row.id))!
    const file = path.join(fx.dir, 'recordings', row.id, rec.video!)
    const words = (await readTranscript(fx.library, fx.id))!.words
    const inside = words.filter((w) => w.startMs > row.startMs + 2000 && w.endMs < row.endMs - 2000)
    const word = inside[Math.floor(inside.length / 2)]!
    const speaking = ((word.startMs + word.endMs) / 2 - row.startMs) / 1000
    const gap = fx.spans.find((s) => s.endMs + GAP_MS / 2 > row.startMs + 1000 && s.endMs + GAP_MS / 2 < row.endMs - 1000)!
    const quiet = (gap.endMs + GAP_MS / 2 - row.startMs) / 1000
    const band = [1000, 1240] as const
    const shown = whitePixels(frameAt(file, speaking, 720, 1280), 720, band[0], band[1])
    const none = whitePixels(frameAt(file, quiet, 720, 1280), 720, band[0], band[1])
    expect(shown, 'white caption pixels at a caption time').toBeGreaterThan(300)
    expect(none, 'white pixels in a pause').toBeLessThan(5)
  })

  it('stacks the screen above the camera for 9:16 (blue over green)', async () => {
    if (!canRun) return
    const rec = (await fx.library.get(rows[0].id))!
    const f = frameAt(path.join(fx.dir, 'recordings', rows[0].id, rec.video!), 1, 720, 1280)
    const px = (x: number, y: number): number[] => { const i = (y * 720 + x) * 3; return [f[i]!, f[i + 1]!, f[i + 2]!] }
    const top = px(40, 150)
    const bottom = px(40, 700)
    expect(top[2]!).toBeGreaterThan(top[1]! + 40)
    expect(bottom[1]!).toBeGreaterThan(bottom[2]! + 30)
  })

  it('makes a 1:1 clip (a centred crop of the screen) and a 16:9 clip from a given span, moved to sentence edges', async () => {
    if (!canRun) return
    const a = fx.spans[2]!
    const res = await t.call(`/api/clips/${fx.id}`, 'POST', { picks: [{ startMs: a.startMs + 1500, endMs: a.startMs + 18_000, title: 'Status colours' }], shapes: ['1:1', '16:9'], captions: false })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const [square, wide] = res.body.clips
    expect(square.shape).toBe('1:1')
    expect(wide.shape).toBe('16:9')
    const dims = async (row: any) => { const r = (await fx.library.get(row.id))!; return media(path.join(fx.dir, 'recordings', row.id, r.video!)) }
    const s = await dims(square)
    const w = await dims(wide)
    expect([s.width, s.height]).toEqual([720, 720])
    expect([w.width, w.height]).toEqual([1280, 720])
    for (const x of [s, w]) expect(x.durationMs).toBeGreaterThanOrEqual(15_000 - 100)
    expect(sentenceAt(square.startMs)).toBeDefined()
    expect(sentenceEnding(square.endMs)).toBeDefined()
    const sq = (await fx.library.get(square.id))!
    const f = frameAt(path.join(fx.dir, 'recordings', square.id, sq.video!), 1, 720, 720)
    const bottomLeft = (600 * 720 + 40) * 3
    expect(f[bottomLeft + 2]!).toBeGreaterThan(f[bottomLeft + 1]! + 40)
    expect(whitePixels(frameAt(path.join(fx.dir, 'recordings', square.id, sq.video!), 6, 720, 720), 720, 500, 700), 'captions: false draws none').toBeLessThan(5)
  }, 280_000)

  it('deletes one clip and leaves the rest and the source', async () => {
    if (!canRun) return
    const del = await t.call(`/api/clips/${fx.id}/${rows[1].id}`, 'DELETE')
    expect(del.status).toBe(200)
    expect(existsSync(path.join(fx.dir, 'recordings', rows[1].id))).toBe(false)
    const list = await t.call(`/api/clips/${fx.id}`)
    expect(list.body.clips.some((c: any) => c.id === rows[0].id)).toBe(true)
    expect(list.body.clips.some((c: any) => c.id === rows[1].id)).toBe(false)
    expect((await t.call(`/api/clips/${fx.id}/${fx.id}`, 'DELETE')).status).toBe(404)
    expect(await fx.library.get(fx.id)).toBeDefined()
  })

  it('leaves the source recording byte for byte untouched', async () => {
    if (!canRun) return
    expect(await fingerprint(path.join(fx.dir, 'recordings', fx.id))).toEqual(before)
  })

  it('refuses what cannot be made: an unknown recording, a bad shape, a clip of a clip with no speech', async () => {
    if (!canRun) return
    expect((await t.call('/api/clips/nope-none', 'POST', {})).status).toBe(404)
    expect((await t.call(`/api/clips/${fx.id}`, 'POST', { shapes: ['4:3'] })).status).toBe(400)
    const empty = await fx.library.save({ formrec: 1, id: 'silent-one', title: 'Silent', summary: '', source: 'person', createdAt: '2026-11-10T11:00:00.000Z', mode: 'screen', video: 'video.webm', durationMs: 40_000, chapters: [] })
    expect(empty.id).toBe('silent-one')
    const res = await t.call('/api/clips/silent-one', 'POST', {})
    expect(res.status).toBe(409)
    expect(res.body.error).toMatch(/transcript/)
  })
})

describe('the AI picker', () => {
  it('asks the Anthropic provider in the documented request shape and uses its picks, moved to sentence edges', async () => {
    if (!canRun) return
    const seen: { url: string; headers: Record<string, string>; body: any }[] = []
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
      const text = JSON.stringify([{ from: 4, to: 7, title: 'Create an invoice', why: 'the core workflow' }])
      return new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const engine = new AiEngine({ library: fx.library, dataDir: fx.dir })
    await engine.setSettings({ provider: 'anthropic', key: 'sk-ant-test-key-0123456789' })
    try {
      const out = await pickHighlights({ library: fx.library, dataDir: fx.dir, fetcher }, fx.id, { count: 1 })
      expect(out.method).toBe('anthropic')
      expect(out.highlights).toHaveLength(1)
      expect(out.highlights[0]!.title).toBe('Create an invoice')
      expect(out.highlights[0]!.why).toBe('the core workflow')
      expect(out.highlights[0]!.startMs).toBeLessThanOrEqual(fx.spans[4]!.startMs)
      expect(out.highlights[0]!.startMs).toBeGreaterThan(fx.spans[3]!.endMs)
      const d = out.highlights[0]!.endMs - out.highlights[0]!.startMs
      expect(d).toBeGreaterThanOrEqual(15_000)
      expect(d).toBeLessThanOrEqual(60_000)
      expect(seen).toHaveLength(1)
      expect(seen[0]!.url).toBe('https://api.anthropic.com/v1/messages')
      expect(seen[0]!.headers['x-api-key']).toBe('sk-ant-test-key-0123456789')
      expect(seen[0]!.headers['anthropic-version']).toBe('2023-06-01')
      expect(seen[0]!.body.messages[0].role).toBe('user')
      expect(seen[0]!.body.messages[0].content).toContain('[4] ')
      expect(seen[0]!.body.max_tokens).toBeGreaterThan(0)
      const heuristic = await pickHighlights({ library: fx.library, dataDir: fx.dir, fetcher }, fx.id, { count: 1, picker: 'heuristic' })
      expect(heuristic.method).toBe('heuristic')
      expect(seen).toHaveLength(1)
    } finally {
      await engine.setSettings({ provider: 'local', key: null })
    }
  })

  it('falls back to the heuristic, and says why, when the provider answers nonsense or fails', async () => {
    if (!canRun) return
    const engine = new AiEngine({ library: fx.library, dataDir: fx.dir })
    await engine.setSettings({ provider: 'anthropic', key: 'sk-ant-test-key-0123456789' })
    try {
      const nonsense = (async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'I would pick the middle.' }] }), { status: 200 })) as unknown as typeof fetch
      const a = await pickHighlights({ library: fx.library, dataDir: fx.dir, fetcher: nonsense }, fx.id, { count: 2 })
      expect(a.method).toBe('heuristic')
      expect(a.highlights.length).toBeGreaterThan(0)
      expect(a.notes.join(' ')).toMatch(/did not give usable picks/)
      const failing = (async () => new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 529 })) as unknown as typeof fetch
      const b = await pickHighlights({ library: fx.library, dataDir: fx.dir, fetcher: failing }, fx.id, { count: 2 })
      expect(b.method).toBe('heuristic')
      expect(b.notes.join(' ')).toMatch(/could not be used/)
    } finally {
      await engine.setSettings({ provider: 'local', key: null })
    }
  })
})

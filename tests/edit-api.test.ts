import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import { createServer as createHttp } from 'node:http'
import { createServer } from '../src/server/http.js'
import { feature } from '../src/features/edit/index.js'
import { featureFile } from '../src/features/index.js'
import type { FeatureContext } from '../src/features/types.js'
import type { Library } from '../src/store/library.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { describeMedia, editLibrary } from './edit-helpers.js'
import { tempDir, testWindow } from './helpers.js'

const TOKEN = 'e'.repeat(40)
let server: http.Server
let base: string
let library: Library
let ids: Awaited<ReturnType<typeof editLibrary>>
const auth = { Authorization: `Bearer ${TOKEN}` }

beforeAll(async () => {
  process.env.FORMREC_EDIT_POSTERS = '0'
  ids = await editLibrary()
  library = ids.library
  const webDir = await tempDir('formrec-web-')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html>')
  const ctx: FeatureContext = { library, dataDir: ids.dir, token: TOKEN, events: library.events, port: () => undefined, now: () => new Date(), webDir }
  server = createServer({ library, token: TOKEN, webDir, routes: [feature.routes!(ctx)], mediaFile: featureFile, window: testWindow() })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)
afterAll(() => new Promise<void>((r) => server.close(() => r())))

async function call<T = Record<string, unknown>>(p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}/api/edit/${p}`, { method, headers: { ...auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as T }
}

async function upload(p: string, file: string, type = 'application/octet-stream') {
  const res = await fetch(`${base}/api/edit/${p}`, { method: 'POST', headers: { ...auth, 'Content-Type': type }, body: await readFile(file) })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function waitJob(job: { id: string }): Promise<{ state: string; file?: string; error?: string; percent: number; notes: string[] }> {
  for (;;) {
    const r = await call<{ state: string; file?: string; error?: string; percent: number; notes: string[] }>(`-/jobs/${job.id}`)
    if (r.body.state !== 'running') return r.body
    await new Promise((res) => setTimeout(res, 100))
  }
}

describe('edit API', () => {
  it('needs the token and reports FFmpeg', async () => {
    expect((await fetch(`${base}/api/edit/-/status`)).status).toBe(401)
    const s = await call<{ ffmpeg: { found: boolean; subtitles: boolean } }>('-/status')
    expect(s.body.ffmpeg.found).toBe(true)
  })

  it('shows an unedited recording as version 0 with its transcript, and refuses unknown ids', async () => {
    const r = await call<{ original: boolean; current: number; transcript: { words: unknown[] } }>(ids.studio)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ original: true, current: 0 })
    expect(r.body.transcript.words).toHaveLength(7)
    expect((await call('nope')).status).toBe(404)
    expect((await call('../etc')).status).toBe(404)
  })

  it('trims, cuts by transcript words, versions every edit and reverts', async () => {
    const id = ids.walk
    let r = await call<{ editedMs: number; current: number; versions: unknown[] }>(`${id}/ops`, { op: 'trim', startMs: 200, endMs: 2800 })
    expect(r.body).toMatchObject({ editedMs: 2600, current: 1 })
    r = await call(`${id}/ops`, { op: 'delete', startMs: 1000, endMs: 1500 })
    expect(r.body).toMatchObject({ editedMs: 2100, current: 2 })
    expect((await call(`${id}/ops`, { op: 'delete', startMs: 0, endMs: 99_000 })).status).toBe(400)
    r = await call(`${id}/revert`, { version: 1 })
    expect(r.body).toMatchObject({ editedMs: 2600, current: 3 })
    r = await call(`${id}/revert`, {})
    expect(r.body).toMatchObject({ editedMs: 3000, current: 4 })
    expect(r.body.versions).toHaveLength(5)
    const mode = (await stat(path.join(library.folder(id), 'edit.json'))).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('suggests fillers from the transcript and pauses from the sound', async () => {
    const f = await call<{ suggestions: { kind: string; text: string }[] }>(`${ids.studio}/suggestions?kind=repeats`)
    expect(f.body.suggestions.map((s) => s.text)).toEqual(['um', 'is', 'uh'])
    const s = await call<{ suggestions: { startMs: number; endMs: number }[] }>(`${ids.studio}/suggestions?kind=silences&minMs=1000`)
    expect(s.body.suggestions).toHaveLength(1)
    expect(s.body.suggestions[0]!.startMs).toBeGreaterThan(1900)
    expect(s.body.suggestions[0]!.endMs).toBeLessThan(4100)
  })

  it('cleans up in one action and exports the studio take as one MP4 with the bubble, frame, music and captions', async () => {
    const clean = await call<{ editedMs: number; removed: unknown[]; state: { noise: string } }>(`${ids.studio}/cleanup`, { minSilenceMs: 1000 })
    expect(clean.status).toBe(200)
    expect(clean.body.removed.length).toBe(4)
    expect(clean.body.state.noise).toBe('light')
    expect(clean.body.editedMs).toBeLessThan(4600)
    const music = await upload(`${ids.studio}/music?name=music.wav`, ids.music)
    expect(music.status).toBe(201)
    await call(`${ids.studio}/ops`, { op: 'set', background: { kind: 'gradient', color: '#203040', color2: '#604080', padding: 0.08 }, captions: true })
    const start = await call<{ id: string }>(`${ids.studio}/export`, { format: 'mp4', height: 360 })
    expect(start.status).toBe(202)
    const job = await waitJob(start.body)
    expect(job.error).toBeUndefined()
    expect(job.state).toBe('done')
    const file = path.join(library.folder(ids.studio), job.file!)
    const m = describeMedia(file)
    expect(m.video).toContain('h264')
    expect(m.video).toContain('640x360')
    expect(m.audio).toBe(true)
    const info = await call<{ editedMs: number }>(ids.studio)
    expect(Math.abs(m.durationMs - info.body.editedMs)).toBeLessThan(250)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    // Served by the media route under the feature's pattern, with the token.
    const media = await fetch(`${base}/api/recordings/${ids.studio}/${job.file}?token=${TOKEN}`)
    expect(media.status).toBe(200)
    expect((await fetch(`${base}/api/recordings/${ids.studio}/edit.json?token=${TOKEN}`)).status).toBe(404)
  }, 120_000)

  it('exports audio only and a GIF', async () => {
    for (const format of ['m4a', 'wav', 'gif', 'webm'] as const) {
      const start = await call<{ id: string }>(`${ids.walk}/export`, { format, height: 360 })
      const job = await waitJob(start.body)
      expect(job.error).toBeUndefined()
      const m = describeMedia(path.join(library.folder(ids.walk), job.file!))
      expect(m.durationMs).toBeGreaterThan(2500)
      if (format === 'gif') expect(m.video).toContain('gif')
    }
  }, 120_000)

  it('stitches another recording and an uploaded clip, and moves them', async () => {
    const clip = await upload(`${ids.walk}/clip?name=clip.mov`, ids.clip)
    expect(clip.status).toBe(201)
    let r = await call<{ editedMs: number; state: { segments: { source: string }[] } }>(`${ids.walk}/ops`, { op: 'insert', at: 'end', file: clip.body.file })
    expect(r.body.editedMs).toBeGreaterThan(4800)
    r = await call(`${ids.walk}/ops`, { op: 'insert', at: 1000, recordingId: ids.studio, startMs: 0, endMs: 1000 })
    expect(r.body.state.segments.map((s) => s.source)).toEqual(['self', 'recording', 'self', 'file'])
    r = await call(`${ids.walk}/ops`, { op: 'move', index: 3, to: 0 })
    expect(r.body.state.segments[0]!.source).toBe('file')
    const job = await waitJob((await call<{ id: string }>(`${ids.walk}/export`, { format: 'mp4', height: 360 })).body)
    expect(job.error).toBeUndefined()
    const m = describeMedia(path.join(library.folder(ids.walk), job.file!))
    expect(Math.abs(m.durationMs - r.body.editedMs)).toBeLessThan(250)
    expect((await call(`${ids.walk}/ops`, { op: 'insert', at: 'end', file: '../../etc/passwd' })).status).toBe(400)
  }, 120_000)

  it('makes thumbnails (auto, a frame, a custom picture), a GIF preview, the waveform and the filmstrip', async () => {
    const auto = await call<{ file: string }>(`${ids.studio}/thumbnail`, { kind: 'auto' })
    expect(auto.status).toBe(200)
    expect(describeMedia(path.join(library.folder(ids.studio), 'edit-thumb.png')).video).toContain('1280x720')
    expect((await call(`${ids.studio}/thumbnail`, { kind: 'frame', atMs: 500 })).status).toBe(200)
    expect((await upload(`${ids.studio}/thumbnail`, ids.png, 'image/png')).status).toBe(200)
    const bad = await fetch(`${base}/api/edit/${ids.studio}/thumbnail`, { method: 'POST', headers: { ...auth, 'Content-Type': 'image/png' }, body: '<svg/>' })
    expect(bad.status).toBe(400)
    const gif = await call<{ file: string }>(`${ids.studio}/gif`, { lengthMs: 1500 })
    expect(describeMedia(path.join(library.folder(ids.studio), gif.body.file)).video).toContain('gif')
    const peaks = await call<{ peaks: number[] }>(`${ids.studio}/peaks`)
    expect(peaks.body.peaks).toHaveLength(600)
    expect(Math.max(...peaks.body.peaks.slice(250, 350))).toBeLessThan(0.05)
    expect(Math.max(...peaks.body.peaks.slice(0, 100))).toBeGreaterThan(0.5)
    const strip = await call<{ file: string }>(`${ids.studio}/filmstrip`, {})
    expect(describeMedia(path.join(library.folder(ids.studio), strip.body.file)).video).toContain('3200x90')
  }, 120_000)

  it('replaces a span with synthesised speech when a TTS program is present, and says so when not', async () => {
    const prev = process.env.FORMREC_TTS
    process.env.FORMREC_TTS = path.join(ids.dir, 'no-such-tts')
    const none = await call<{ error: string }>(`${ids.walk}/tts`, { startMs: 500, endMs: 1500, text: 'Hello' })
    expect(none.status).toBe(400)
    expect(none.body.error).toMatch(/built-in voice \(Kokoro\) in Settings, Voice/)
    // A stand-in for flite with the same arguments (-t text -o file): FFmpeg writes a tone.
    const fake = path.join(ids.dir, 'fake-flite')
    await writeFile(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexec ${process.env.FORMREC_FFMPEG || 'ffmpeg'} -loglevel error -y -f lavfi -i sine=f=300:d=1.5 "$4"\n`)
    await chmod(fake, 0o700)
    process.env.FORMREC_TTS = fake
    const r = await call<{ state: { tts: { engine: string; durationMs: number }[] } }>(`${ids.walk}/tts`, { startMs: 500, endMs: 1500, text: 'Hello there' })
    expect(r.status).toBe(200)
    expect(r.body.state.tts[0]).toMatchObject({ engine: 'fake-flite' })
    const job = await waitJob((await call<{ id: string }>(`${ids.walk}/export`, { format: 'wav' })).body)
    expect(job.error).toBeUndefined()
    if (prev === undefined) delete process.env.FORMREC_TTS
    else process.env.FORMREC_TTS = prev
  }, 120_000)

  it('duplicates a recording as a new one with its media and edit', async () => {
    const r = await call<{ id: string; title: string }>(`${ids.walk}/duplicate`, {})
    expect(r.status).toBe(201)
    expect(r.body.title).toBe('Copy of Tour')
    expect(r.body.id).not.toBe(ids.walk)
    const copy = await call<{ editedMs: number }>(r.body.id)
    const orig = await call<{ editedMs: number }>(ids.walk)
    expect(copy.body.editedMs).toBe(orig.body.editedMs)
  })

  it('sends an export to FormEncoder over its MCP server, and reports a FormWav that is not running', async () => {
    const calls: unknown[] = []
    const mcp = createHttp(async (req, res) => {
      const s = new McpServer({ name: 'fake-formencoder', version: '1' })
      s.registerTool('encode', { inputSchema: { paths: z.array(z.string()), preset: z.string().optional(), wait: z.boolean().optional() } }, (args) => {
        calls.push(args)
        return { content: [{ type: 'text', text: 'queued 1 item' }] }
      })
      const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      await s.connect(t)
      await t.handleRequest(req, res)
    })
    await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r))
    process.env.FORMENCODER_MCP_URL = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`
    process.env.FORMWAV_MCP_URL = 'http://127.0.0.1:1/mcp'
    try {
      const r = await call<{ text: string; file: string }>(`${ids.walk}/send`, { to: 'formencoder' })
      expect(r.status).toBe(200)
      expect(r.body.text).toBe('queued 1 item')
      expect(calls[0]).toMatchObject({ paths: [path.join(library.folder(ids.walk), r.body.file)] })
      const w = await call<{ error: string }>(`${ids.walk}/send`, { to: 'formwav' })
      expect(w.status).toBe(502)
      expect(w.body.error).toMatch(/FormWav is not running/)
    } finally {
      delete process.env.FORMENCODER_MCP_URL
      delete process.env.FORMWAV_MCP_URL
      await new Promise<void>((r) => mcp.close(() => r()))
    }
  }, 120_000)

  it('sends an export to FormWav over its MCP server, found from FORMWAV_ENGINE, and reports what FormWav refuses', async () => {
    const calls: { path: string }[] = []
    let refuse = false
    const wav = createHttp(async (req, res) => {
      const s = new McpServer({ name: 'fake-formwav', version: '1' })
      s.registerTool('formwav_import_audio', { inputSchema: { path: z.string() } }, (args) => {
        calls.push(args)
        return refuse ? { content: [{ type: 'text', text: 'not an audio file' }], isError: true } : { content: [{ type: 'text', text: 'imported into a new FormWav project' }] }
      })
      const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      await s.connect(t)
      await t.handleRequest(req, res)
    })
    await new Promise<void>((r) => wav.listen(0, '127.0.0.1', r))
    process.env.FORMWAV_ENGINE = `http://127.0.0.1:${(wav.address() as AddressInfo).port}/`
    try {
      const r = await call<{ text: string; file: string }>(`${ids.walk}/send`, { to: 'formwav' })
      expect(r.status).toBe(200)
      expect(r.body.text).toBe('imported into a new FormWav project')
      expect(calls[0]!.path).toBe(path.join(library.folder(ids.walk), r.body.file))
      refuse = true
      const no = await call<{ error: string }>(`${ids.walk}/send`, { to: 'formwav' })
      expect(no.status).toBe(502)
      expect(no.body.error).toMatch(/FormWav refused formwav_import_audio: not an audio file/)
    } finally {
      delete process.env.FORMWAV_ENGINE
      await new Promise<void>((r) => wav.close(() => r()))
    }
  }, 120_000)
})

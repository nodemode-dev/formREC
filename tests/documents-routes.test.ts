import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { buildServer } from '../src/mcp/server.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import { revealCommand } from '../src/features/documents/service.js'
import { exportPlan } from '../src/features/documents/media.js'
import type { Recording } from '../src/model/recording.js'

const TOKEN = 'd'.repeat(40)
let app: App
let base: string
let dataDir: string
let work: string
let webm: string | undefined
const auth = { Authorization: `Bearer ${TOKEN}` }

function hasFfmpeg(): boolean {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
}
const FFMPEG = hasFfmpeg()

beforeAll(async () => {
  process.env.FORMREC_REVEAL = 'off'
  dataDir = await tempDir('formrec-docs-')
  work = await tempDir('formrec-docs-work-')
  if (FFMPEG) {
    webm = path.join(work, 'My clip.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libvpx', '-c:a', 'libopus', webm])
  }
  app = createApp({ dataDir, token: TOKEN, addresses: () => [] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
}, 90_000)
afterAll(async () => {
  delete process.env.FORMREC_REVEAL
  await app.close()
})

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 600; i++) {
    const v = await read()
    if (done(v)) return v
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('timed out')
}

describe('documents routes', () => {
  it('needs the token', async () => {
    expect((await fetch(`${base}/api/documents/recent`)).status).toBe(401)
    expect((await fetch(`${base}/api/documents/info`, { headers: auth })).status).toBe(200)
    expect((await fetch(`${base}/api/documents/nothing`, { headers: auth })).status).toBe(404)
  })

  it('imports a video, renames it, exports and re-imports its package, and keeps a recent list', async () => {
    if (!webm) return
    const up = await fetch(`${base}/api/documents/import?name=${encodeURIComponent('My clip.webm')}`, { method: 'POST', headers: auth, body: await readFile(webm) })
    expect(up.status).toBe(201)
    const { recording, kind } = await json<{ recording: Recording; kind: string }>(up)
    expect(kind).toBe('webm')
    expect(recording).toMatchObject({ title: 'My clip', source: 'person', mode: 'screen', video: 'video.webm' })
    expect(recording.durationMs).toBeGreaterThan(1500)

    const renamed = await fetch(`${base}/api/documents/recordings/${recording.id}`, { method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Renamed clip' }) })
    expect(renamed.status).toBe(200)
    expect((await json<Recording>(renamed)).id).toBe(recording.id)
    expect((await fetch(`${base}/api/documents/recordings/${recording.id}`, { method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '' }) })).status).toBe(400)

    // The poster comes from the saved event, in the background.
    await until(() => stat(path.join(dataDir, 'recordings', recording.id, 'documents-poster.png')).then(() => true, () => false), (v) => v)
    const poster = await fetch(`${base}/api/recordings/${recording.id}/documents-poster.png?token=${TOKEN}`)
    expect(poster.status).toBe(200)
    expect(poster.headers.get('content-type')).toBe('image/png')

    const pkg = await fetch(`${base}/api/documents/package/${recording.id}`, { headers: auth })
    expect(pkg.status).toBe(200)
    expect(pkg.headers.get('content-disposition')).toBe('attachment; filename="renamed-clip.frec"')
    const frec = path.join(work, 'renamed.frec')
    await writeFile(frec, Buffer.from(await pkg.arrayBuffer()))

    const opened = await fetch(`${base}/api/documents/open`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: frec }) })
    expect(opened.status).toBe(201)
    const again = await json<{ recording: Recording; kind: string; importedFrom: string }>(opened)
    expect(again.kind).toBe('package')
    expect(again.importedFrom).toBe(recording.id)
    expect(again.recording.id).not.toBe(recording.id)
    expect(again.recording.title).toBe('Renamed clip')

    const recent = await json<{ items: { id: string; path?: string; exists: boolean; fileExists?: boolean }[] }>(await fetch(`${base}/api/documents/recent`, { headers: auth }))
    expect(recent.items.map((i) => i.id)).toEqual([again.recording.id, recording.id])
    expect(recent.items[0]).toMatchObject({ path: frec, exists: true, fileExists: true })
    const touched = await fetch(`${base}/api/documents/recent`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: recording.id }) })
    expect((await json<{ items: { id: string }[] }>(touched)).items[0]?.id).toBe(recording.id)
    expect((await fetch(`${base}/api/documents/recent`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'nope' }) })).status).toBe(404)
    const cleared = await fetch(`${base}/api/documents/recent?id=${recording.id}`, { method: 'DELETE', headers: auth })
    expect((await json<{ items: { id: string }[] }>(cleared)).items.map((i) => i.id)).toEqual([again.recording.id])

    const shown = await json<{ command: string; ran: boolean; folder: string }>(await fetch(`${base}/api/documents/reveal/${recording.id}`, { method: 'POST', headers: auth }))
    expect(shown).toMatchObject({ command: 'xdg-open', ran: false, folder: path.join(dataDir, 'recordings', recording.id) })
    expect((await fetch(`${base}/api/documents/reveal/nope`, { method: 'POST', headers: auth })).status).toBe(404)
  }, 60_000)

  it('exports an MP4 with sidecar captions through a job', async () => {
    if (!webm) return
    const up = await fetch(`${base}/api/documents/import?name=clip.webm`, { method: 'POST', headers: auth, body: await readFile(webm) })
    const { recording } = await json<{ recording: Recording }>(up)
    const start = await fetch(`${base}/api/documents/export/${recording.id}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ format: 'mp4', captions: 'sidecar' }) })
    expect(start.status).toBe(202)
    const { job } = await json<{ job: string }>(start)
    const done = await until(() => fetch(`${base}/api/documents/jobs/${job}`, { headers: auth }).then((r) => json<{ state: string; file?: string; error?: string; captionsFile?: string }>(r)), (j) => j.state !== 'running')
    expect(done.error).toBeUndefined()
    expect(done.state).toBe('done')
    expect(done.file).toMatch(/^documents-export-[a-z0-9]{8}\.mp4$/)
    const media = await fetch(`${base}/api/recordings/${recording.id}/${done.file}?token=${TOKEN}`)
    expect(media.status).toBe(200)
    const head = Buffer.from(await media.arrayBuffer())
    expect(head.toString('latin1', 4, 8)).toBe('ftyp')
    expect((await json<{ files: string[] }>(await fetch(`${base}/api/documents/exports/${recording.id}`, { headers: auth }))).files).toContain(done.file)
    expect((await fetch(`${base}/api/documents/export/${recording.id}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ format: 'avi' }) })).status).toBe(400)
  }, 120_000)

  it('renders a studio take with a camera bubble, two microphones and burnt-in captions', async () => {
    if (!webm) return
    const library = app.features.library
    const id = 'studio-take-2026-11-10-aaaaaa'
    const dir = await library.prepare(id)
    const files = ['track-h-screen.webm', 'track-h-camera.webm', 'track-h-mic.webm', 'track-g-mic.webm']
    for (const f of files) await writeFile(path.join(dir, f), await readFile(webm))
    const track = (id: string, kind: 'screen' | 'camera' | 'mic', offsetMs: number, host = true) =>
      ({ id, kind, person: host ? 'H' : 'G', host, file: `track-${id}.webm`, offsetMs, durationMs: 2000, bytes: 1, complete: true })
    await library.save({
      formrec: 1, id, title: 'Take', summary: '', source: 'person', createdAt: new Date().toISOString(), mode: 'screen', durationMs: 2000,
      tracks: [track('h-screen', 'screen', 0), track('h-camera', 'camera', 100), track('h-mic', 'mic', 0), track('g-mic', 'mic', 300, false)],
      chapters: [{ stepId: 'a', title: 'A', say: 'Hello there', startMs: 0, endMs: 1500, code: [] }],
    })
    const { startExport } = await import('../src/features/documents/service.js')
    const started = await startExport(library, id, { format: 'mp4', layout: 'bubble', captions: 'burn' })
    const done = await started.done
    expect(done.error).toBeUndefined()
    expect(done.state).toBe('done')
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'csv=p=0', path.join(dir, done.file!)], { encoding: 'utf8' })
    expect(probe).toContain('video,1280,720')
    expect(probe).toContain('audio')
  }, 120_000)

  it('refuses what is not a package or a video, and paths it should not open', async () => {
    const bad = await fetch(`${base}/api/documents/import?name=x.frec`, { method: 'POST', headers: auth, body: 'just text' })
    expect(bad.status).toBe(400)
    const post = (body: unknown) => fetch(`${base}/api/documents/open`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect((await post({ path: 'relative.frec' })).status).toBe(400)
    expect((await post({ path: '/etc/passwd' })).status).toBe(400)
    expect((await post({ path: path.join(work, 'missing.frec') })).status).toBe(400)
    const before = (await fetch(`${base}/api/recordings`, { headers: auth }).then((r) => json<unknown[]>(r))).length
    expect(before).toBeGreaterThanOrEqual(0)
    expect(await json<{ action: string; hash: string }>(await fetch(`${base}/api/documents/deeplink?url=${encodeURIComponent('formrec://record?mode=camera')}`, { headers: auth }))).toMatchObject({ action: 'route', hash: '#/record?mode=camera' })
  })

  it('names the opener for each platform', () => {
    expect(revealCommand('/d/r', 'darwin')).toEqual({ command: 'open', args: ['-R', '/d/r/recording.json'] })
    expect(revealCommand('C:\\d\\r', 'win32')).toEqual({ command: 'explorer.exe', args: ['/select,C:\\d\\r\\recording.json'] })
    expect(revealCommand('/d/r', 'linux')).toEqual({ command: 'xdg-open', args: ['/d/r'] })
  })

  it('composes a studio take at its offsets', () => {
    const rec = {
      formrec: 1, id: 'x', title: 'x', summary: '', source: 'person', createdAt: '', mode: 'screen', pauses: [], durationMs: 5000, chapters: [],
      tracks: [
        { id: 'h-screen', kind: 'screen', person: 'H', host: true, file: 'track-h-screen.webm', offsetMs: 0, durationMs: 5000, bytes: 1, complete: true },
        { id: 'h-camera', kind: 'camera', person: 'H', host: true, file: 'track-h-camera.webm', offsetMs: 120, durationMs: 5000, bytes: 1, complete: true },
        { id: 'h-mic', kind: 'mic', person: 'H', host: true, file: 'track-h-mic.webm', offsetMs: 40, durationMs: 5000, bytes: 1, complete: true },
        { id: 'g-mic', kind: 'mic', person: 'G', host: false, file: 'track-g-mic.webm', offsetMs: 900, durationMs: 4000, bytes: 1, complete: true },
      ],
    } as Recording
    const plan = exportPlan(rec, 'mp4', 'bubble', 'burn', 'out.mp4')
    const graph = plan.args[plan.args.indexOf('-filter_complex') + 1]
    expect(graph).toContain('setpts=PTS-STARTPTS+0.120/TB')
    expect(graph).toContain('overlay=928:508')
    expect(graph).toContain('adelay=900:all=1')
    expect(graph).toContain('amix=inputs=2')
    expect(graph).toContain('subtitles=captions.vtt')
    expect(plan.args.filter((a) => a === 'file').length).toBe(4)
    expect(() => exportPlan({ ...rec, tracks: rec.tracks.filter((t) => t.kind !== 'mic') }, 'wav', 'bubble', 'none', 'o.wav')).toThrow(/no sound/)
  })
})

describe('documents MCP tools', () => {
  it('registers its tools with titles and annotations, and imports, opens and lists recent', async () => {
    const library = new Library(await tempDir('formrec-docs-mcp-'))
    const server = buildServer({ library, playerBase: 'http://127.0.0.1:1/?token=x' }, 'test')
    const tools = (server as unknown as { _registeredTools: Record<string, { title?: string; annotations?: Record<string, boolean>; handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }> })._registeredTools
    for (const name of ['formrec_package_export', 'formrec_import', 'formrec_open', 'formrec_recent', 'formrec_export']) {
      expect(tools[name]?.title, name).toBeTruthy()
      expect(typeof tools[name]?.annotations?.readOnlyHint, name).toBe('boolean')
    }
    expect(tools.formrec_recent?.annotations?.readOnlyHint).toBe(true)
    if (!webm) return
    const call = async (name: string, args: unknown) => {
      const out = await tools[name]!.handler(args, {})
      if (out.isError) throw new Error(out.content[0]?.text)
      return JSON.parse(out.content[0]!.text) as Record<string, unknown>
    }
    const imported = await call('formrec_import', { path: webm })
    expect(imported).toMatchObject({ kind: 'webm', title: 'My clip', deepLink: `formrec://f/${imported.id as string}` })
    const opened = await call('formrec_open', { id: imported.id })
    expect(opened.player).toBe(`http://127.0.0.1:1/?token=x#/f/${imported.id as string}`)
    const out = path.join(work, `mcp-${Date.now()}.frec`)
    const exported = await call('formrec_package_export', { id: imported.id, path: out })
    expect(exported.file).toBe(out)
    await expect(call('formrec_package_export', { id: imported.id, path: out })).rejects.toThrow(/never replaces/)
    await expect(call('formrec_package_export', { id: imported.id, path: '/etc/x.frec' })).rejects.toThrow(/under/)
    const back = await call('formrec_import', { path: out })
    expect(back.kind).toBe('package')
    const recent = await call('formrec_recent', {})
    expect((recent.items as { id: string }[]).map((i) => i.id)).toEqual([back.id, imported.id])
  }, 60_000)
})

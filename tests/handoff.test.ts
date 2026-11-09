import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { engineRpc, findEngine, formcutDataDir, HandoffError, openInFormcut, trackOrder } from '../src/handoff/formcut.js'
import { Library } from '../src/store/library.js'
import type { Recording } from '../src/model/recording.js'
import { RecordingSchema } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const calls: { method: string; params: any; header?: string }[] = []
let engine: http.Server
let url: string

beforeAll(async () => {
  engine = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw)
      calls.push({ method: body.method, params: body.params, header: req.headers['x-formcut-local'] as string })
      const result =
        body.method === 'project.create' ? { id: 'p1', revision: 0 }
        : body.method === 'media.import' ? { id: `m${calls.length}`, kind: body.params.path.includes('mic') ? 'audio' : 'video' }
        : body.method === 'project.edit' ? { revision: body.params.revision + 1 }
        : undefined
      res.end(JSON.stringify(body.method === 'fail' ? { error: { message: 'nope' } } : { result }))
    })
  })
  await new Promise<void>((r) => engine.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => engine.close(() => r())))

const rec = (over: Partial<Recording> = {}): Recording => RecordingSchema.parse({
  formrec: 1, id: 'pod-1', title: 'Pod', summary: '', source: 'person', createdAt: 'x', durationMs: 9000, chapters: [], mode: 'camera',
  tracks: [
    { id: 'gab-mic', kind: 'mic', person: 'Ada', host: false, file: 'track-gab-mic.webm', offsetMs: 250, durationMs: 8000, bytes: 1, complete: true },
    { id: 'host-camera', kind: 'camera', person: 'Host', host: true, file: 'track-host-camera.webm', offsetMs: -20, durationMs: 9000, bytes: 1, complete: true },
    { id: 'host-mic', kind: 'mic', person: 'Host', host: true, file: 'track-host-mic.webm', offsetMs: 0, durationMs: 0, bytes: 1, complete: false },
  ],
  ...over,
})

describe('formcut handoff', () => {
  it('imports every track, makes a project and places each on its own track at its offset', async () => {
    calls.length = 0
    const library = new Library(await tempDir())
    const out = await openInFormcut(rec(), library, engineRpc(url))
    expect(out).toEqual({ projectId: 'p1', clips: 3 })
    expect(calls.every((c) => c.header === '1')).toBe(true)
    const edits = calls.filter((c) => c.method === 'project.edit')
    expect(edits.map((e) => [e.params.revision, e.params.commands[0].track, e.params.commands[0].clip.label, e.params.commands[0].clip.start, e.params.commands[0].clip.duration])).toEqual([
      [0, 0, 'Host camera', 0, 9],
      [1, 1, 'Host mic', 0, 9],
      [2, 2, 'Ada mic', 0.25, 8],
    ])
    expect(calls.find((c) => c.method === 'media.import')?.params.path).toBe(library.trackFile('pod-1', 'host-camera'))
  })

  it('hands over a walkthrough video, and refuses an empty recording', async () => {
    calls.length = 0
    const library = new Library(await tempDir())
    await openInFormcut(rec({ tracks: [], video: 'video.webm' }), library, engineRpc(url))
    expect(calls.find((c) => c.method === 'media.import')?.params.path).toBe(path.join(library.folder('pod-1'), 'video.webm'))
    await expect(openInFormcut(rec({ tracks: [], video: undefined }), library, engineRpc(url))).rejects.toThrow('nothing to edit')
  })

  it('reports engine errors and absence', async () => {
    await expect(engineRpc(url)('fail', {})).rejects.toThrow('FormCut refused fail: nope')
    await expect(engineRpc('http://127.0.0.1:1')('x', {})).rejects.toBeInstanceOf(HandoffError)
    await expect(openInFormcut(rec(), new Library(await tempDir()), async () => ({}))).rejects.toThrow('did not return a project')
  })

  it('finds the engine from FORMCUT_ENGINE or engine.json, loopback only', async () => {
    expect(await findEngine({ FORMCUT_ENGINE: 'http://127.0.0.1:8040/' })).toBe('http://127.0.0.1:8040')
    await expect(findEngine({ FORMCUT_ENGINE: 'http://evil.example' })).rejects.toThrow('not on this computer')
    const dir = await tempDir()
    await expect(findEngine({ FORMCUT_DATA_DIR: dir })).rejects.toThrow('FormCut is not running')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'engine.json'), JSON.stringify({ url: 'http://127.0.0.1:5555' }))
    expect(await findEngine({ FORMCUT_DATA_DIR: dir })).toBe('http://127.0.0.1:5555')
    expect(formcutDataDir({}, 'darwin', '/Users/x')).toBe('/Users/x/Library/Application Support/formcut')
    expect(formcutDataDir({ LOCALAPPDATA: 'C:/L' }, 'win32', '/h')).toBe(path.join('C:/L', 'formcut'))
    expect(formcutDataDir({}, 'linux', '/h')).toBe('/h/.local/share/formcut')
  })

  it('orders pictures above sound, host first', () => {
    expect(trackOrder(rec()).map((t) => t.id)).toEqual(['host-camera', 'host-mic', 'gab-mic'])
  })
})

/**
 * The search index and hybrid search: build, incremental update, resume, model change, removal, and a paraphrased
 * question finding its chunk with the right timestamp. The Ollama provider runs against a local server that counts the
 * texts it is asked to embed, so "only what changed is embedded again" is measured, not assumed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Library } from '../src/store/library.js'
import type { RecordingInput } from '../src/model/recording.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { LibraryStore } from '../src/features/library/store.js'
import { BUILTIN_DIMS, BUILTIN_MODEL } from '../src/features/ai/embed.js'
import { tempDir } from './helpers.js'

function rec(id: string, over: Partial<RecordingInput> = {}): RecordingInput {
  return { formrec: 1, id, title: 'Untitled', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', durationMs: 600_000, chapters: [], ...over }
}

const seg = (startMs: number, text: string, speaker?: string) => ({ startMs, endMs: startMs + 6000, text, ...(speaker ? { speaker } : {}) })

const PLANNING = [
  seg(2000, 'Welcome everyone, this is the weekly planning call for the mobile team.', 'Kim'),
  seg(20_000, 'The release is planned for Friday afternoon if the tests stay green.', 'Kim'),
  seg(41_000, 'Marketing wants the pricing table on the website before the conference.', 'Lee'),
  seg(63_000, 'Someone has to rotate the signing certificate before it expires next month.', 'Lee'),
  seg(88_000, 'Lunch is on the second floor today, there is soup and bread.', 'Kim'),
]

async function folder(): Promise<{ lib: Library; engine: AiEngine; dataDir: string }> {
  const dataDir = await tempDir('formrec-index-')
  const lib = new Library(dataDir)
  return { lib, dataDir, engine: new AiEngine({ library: lib, dataDir }) }
}

async function withTranscript(lib: Library, id: string, segments: unknown[], over: Partial<RecordingInput> = {}): Promise<void> {
  await lib.save(rec(id, over))
  await writeFile(path.join(lib.folder(id), 'transcripts.json'), JSON.stringify({ segments }))
}

describe('the index (built-in embedder)', () => {
  it('builds chunks with start and end in ms and the speaker, vectors in a Float32 file, and a manifest', async () => {
    const { lib, dataDir, engine } = await folder()
    await withTranscript(lib, 'planning', PLANNING, { title: 'Weekly planning', summary: 'The mobile team plans the week.', chapters: [{ stepId: 'a', title: 'Release plan', say: '', startMs: 20_000, endMs: 40_000, code: [] }] })
    const idx = engine.semantic()
    await idx.sync()
    const dir = path.join(dataDir, 'ai', 'index')
    expect((await readdir(dir)).sort()).toEqual(['planning.f32', 'planning.json'])
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(dir, 'planning.json'))).mode & 0o777).toBe(0o600)
    const manifest = JSON.parse(await readFile(path.join(dir, 'planning.json'), 'utf8'))
    expect(manifest).toMatchObject({ model: BUILTIN_MODEL, dims: BUILTIN_DIMS, recordingId: 'planning' })
    expect(manifest.embedded).toBe(manifest.chunks.length)
    expect((await stat(path.join(dir, 'planning.f32'))).size).toBe(manifest.embedded * BUILTIN_DIMS * 4)
    const release = manifest.chunks.find((c: any) => c.text.startsWith('The release is planned'))
    expect(release).toMatchObject({ kind: 'transcript', startMs: 20_000, speaker: 'Kim' })
    expect(release.endMs).toBeGreaterThan(release.startMs)
    expect(manifest.chunks.map((c: any) => c.kind)).toEqual(expect.arrayContaining(['title', 'chapter', 'transcript']))
    expect(manifest.people).toEqual(expect.arrayContaining(['Kim', 'Lee']))
  })

  it('finds the chunk of a paraphrased question, with the right timestamp, and says it came from meaning', async () => {
    const { lib, engine } = await folder()
    await withTranscript(lib, 'planning', PLANNING, { title: 'Weekly planning' })
    await withTranscript(lib, 'other', [seg(5000, 'We repainted the office walls and moved the desks around.')], { title: 'Office' })
    const found = await engine.searchMoments('when are we shipping the new version?')
    expect(found.mode).toBe('hybrid')
    expect(found.hits[0]).toMatchObject({ recordingId: 'planning', atMs: 20_000, time: '0:20', speaker: 'Kim', link: 'formrec://f/planning?t=20' })
    expect(found.hits[0]!.via).toContain('meaning')
    const cert = await engine.searchMoments('who renews the security certificate')
    expect(cert.hits[0]).toMatchObject({ recordingId: 'planning', atMs: 63_000 })
    const exact = await engine.searchMoments('soup and bread')
    expect(exact.hits[0]).toMatchObject({ atMs: 88_000 })
    expect(exact.hits[0]!.via).toContain('keyword')
  })

  it('filters by recording, space, tag, date and person', async () => {
    const { lib, dataDir, engine } = await folder()
    await withTranscript(lib, 'planning', PLANNING, { title: 'Planning', createdAt: '2026-11-02T09:00:00.000Z' })
    await withTranscript(lib, 'review', [seg(3000, 'The release notes still need a review before Friday.', 'Ana')], { title: 'Review', createdAt: '2026-11-09T09:00:00.000Z' })
    const store = new LibraryStore(lib, dataDir)
    const space = await store.createSpace({ name: 'Mobile', visibility: 'open', kind: 'local' })
    await store.place(['planning'], { spaceId: space.id, mode: 'add' })
    await store.tag(['review'], ['notes'])
    const ids = async (f: Parameters<AiEngine['searchMoments']>[2]): Promise<string[]> => [...new Set((await engine.searchMoments('release Friday', 10, f)).hits.map((h) => h.recordingId))].sort()
    expect(await ids({})).toEqual(['planning', 'review'])
    expect(await ids({ id: 'review' })).toEqual(['review'])
    expect(await ids({ space: space.id })).toEqual(['planning'])
    expect(await ids({ tag: '#notes' })).toEqual(['review'])
    expect(await ids({ from: '2026-11-05' })).toEqual(['review'])
    expect(await ids({ to: '2026-11-05' })).toEqual(['planning'])
    expect(await ids({ person: 'ana' })).toEqual(['review'])
    expect(await ids({ person: 'kim' })).toEqual(['planning'])
    expect(await ids({ person: 'nobody' })).toEqual([])
  })

  it('indexes comments and the documents the AI feature made, each at its time', async () => {
    const { lib, engine } = await folder()
    await withTranscript(lib, 'planning', PLANNING, { title: 'Planning' })
    await writeFile(path.join(lib.folder('planning'), 'engage.json'), JSON.stringify({ engage: 1, comments: [{ id: 'c-aaa', authorId: 'u-aaa', authorName: 'Robin', text: 'Can we move the deployment to Monday instead?', atMs: 21_000, createdAt: '2026-11-10T11:00:00.000Z', archived: false }] }))
    await engine.generate('planning', ['doc-sop'], { provider: 'local' })
    const comment = await engine.searchMoments('deployment Monday')
    expect(comment.hits[0]).toMatchObject({ kind: 'comment', atMs: 21_000, speaker: 'Robin' })
    const doc = await engine.searchMoments('standard operating procedure purpose scope')
    expect(doc.hits.some((h) => h.kind === 'document')).toBe(true)
  })

  it('reindexes after a transcript changes, and drops the index of a recording that is gone', async () => {
    const { lib, dataDir, engine } = await folder()
    await withTranscript(lib, 'planning', PLANNING)
    const idx = engine.semantic()
    await idx.sync()
    expect((await engine.searchMoments('hamster wheel maintenance')).hits).toEqual([])
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(path.join(lib.folder('planning'), 'transcripts.json'), JSON.stringify({ segments: [...PLANNING, seg(110_000, 'The hamster wheel needs maintenance every spring.')] }))
    const again = await engine.searchMoments('hamster wheel maintenance')
    expect(again.hits[0]).toMatchObject({ atMs: 110_000 })
    await idx.remove('planning')
    expect(await readdir(path.join(dataDir, 'ai', 'index'))).toEqual([])
    await idx.sync()
    await lib.remove('planning')
    await idx.sync()
    expect(await readdir(path.join(dataDir, 'ai', 'index'))).toEqual([])
  })

  it('removes the index when the library announces a removal and queues it on a save', async () => {
    const { lib, dataDir, engine } = await folder()
    const idx = engine.semantic()
    const onSaved = (r: { id: string }): void => idx.enqueue(r.id)
    const onGone = (id: string): void => void idx.remove(id)
    lib.events.on('saved', onSaved)
    lib.events.on('removed', onGone)
    await withTranscript(lib, 'planning', PLANNING)
    await idx.idle()
    expect((await readdir(path.join(dataDir, 'ai', 'index'))).sort()).toEqual(['planning.f32', 'planning.json'])
    await lib.remove('planning')
    for (let i = 0; i < 100 && (await readdir(path.join(dataDir, 'ai', 'index'))).length > 0; i++) await new Promise((r) => setTimeout(r, 20))
    expect(await readdir(path.join(dataDir, 'ai', 'index'))).toEqual([])
  })
})

describe('the index with an Ollama server (what is embedded, and when)', () => {
  let server: http.Server
  let url = ''
  let embedded: string[] = []
  let requests = 0
  let failAfter = Infinity
  const models: string[] = []

  beforeEach(async () => {
    embedded = []
    requests = 0
    failAfter = Infinity
    models.length = 0
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string; input: string[] }
        requests++
        if (requests > failAfter) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'the model crashed' }))
          return
        }
        models.push(body.model)
        embedded.push(...body.input)
        // A tiny fake model: a letter histogram, so similar texts are near each other.
        const vec = (t: string): number[] => Array.from({ length: 26 }, (_, i) => t.toLowerCase().split(String.fromCharCode(97 + i)).length - 1)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model: body.model, embeddings: body.input.map(vec) }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    await new Promise((r) => server.close(r))
  })

  const many = (n: number) => Array.from({ length: n }, (_, i) => seg(i * 7000, `Statement number ${i} about topic ${String.fromCharCode(97 + (i % 26))}${'x'.repeat(i % 5)} is made here.`))

  it('embeds only what changed, reindexes everything for a new model, and resumes after a failure', async () => {
    const { lib, dataDir, engine } = await folder()
    await engine.setSettings({ embeddings: { provider: 'ollama', model: 'all-minilm', url } })
    await withTranscript(lib, 'long', many(70), { title: 'Long' })
    const idx = engine.semantic()
    failAfter = 1
    await idx.sync()
    const dir = path.join(dataDir, 'ai', 'index')
    let manifest = JSON.parse(await readFile(path.join(dir, 'long.json'), 'utf8'))
    expect(manifest.model).toBe('ollama:all-minilm')
    expect(manifest.dims).toBe(26)
    expect(manifest.embedded).toBe(32)
    expect(manifest.chunks.length).toBeGreaterThan(70)
    expect(manifest.error).toContain('the model crashed')
    const first = embedded.length
    expect(first).toBe(32)

    // The server is back: the next build embeds the rest, not the 32 it has.
    failAfter = Infinity
    requests = 0
    idx.enqueue('long')
    await idx.idle()
    manifest = JSON.parse(await readFile(path.join(dir, 'long.json'), 'utf8'))
    expect(manifest.embedded).toBe(manifest.chunks.length)
    expect(manifest.error).toBeUndefined()
    expect(embedded.length).toBe(manifest.chunks.length)
    expect(new Set(embedded).size).toBe(embedded.length)
    expect((await stat(path.join(dir, 'long.f32'))).size).toBe(manifest.chunks.length * 26 * 4)

    // One new sentence: one text is embedded.
    embedded = []
    await writeFile(path.join(lib.folder('long'), 'transcripts.json'), JSON.stringify({ segments: [...many(70), seg(560_000, 'A brand new closing remark about zebras.')] }))
    await idx.sync()
    expect(embedded).toEqual(['A brand new closing remark about zebras.'])

    // Nothing changed: nothing is embedded.
    embedded = []
    await idx.sync()
    expect(embedded).toEqual([])

    // A different model: every chunk is embedded again and the manifest records the new model id.
    await engine.setSettings({ embeddings: { provider: 'ollama', model: 'nomic-embed-text', url } })
    models.length = 0
    await idx.sync()
    manifest = JSON.parse(await readFile(path.join(dir, 'long.json'), 'utf8'))
    expect(manifest.model).toBe('ollama:nomic-embed-text')
    expect(manifest.embedded).toBe(manifest.chunks.length)
    expect(new Set(models)).toEqual(new Set(['nomic-embed-text']))
    expect(embedded.length).toBe(manifest.chunks.length)

    // Back to the built-in embedder: a different model again, reindexed with 512 numbers.
    await engine.setSettings({ embeddings: { provider: 'builtin' } })
    await idx.sync()
    manifest = JSON.parse(await readFile(path.join(dir, 'long.json'), 'utf8'))
    expect(manifest).toMatchObject({ model: BUILTIN_MODEL, dims: BUILTIN_DIMS })
  })

  it('falls back to keyword ranking, with a warning, when the server is down', async () => {
    const { lib, engine } = await folder()
    await withTranscript(lib, 'planning', PLANNING)
    await engine.semantic().sync()
    await engine.setSettings({ embeddings: { provider: 'ollama', model: 'all-minilm', url } })
    failAfter = 0
    const found = await engine.searchMoments('soup and bread')
    expect(found.mode).toBe('keyword')
    expect(found.warning).toMatch(/off for now|crashed/)
    expect(found.hits[0]).toMatchObject({ atMs: 88_000 })
  })

  it('refuses settings that cannot work', async () => {
    const { engine } = await folder()
    await expect(engine.setSettings({ embeddings: { provider: 'ollama' } })).rejects.toThrow(/Name an Ollama embedding model/)
    await expect(engine.setSettings({ embeddings: { provider: 'ollama', model: 'm', url: 'http://example.org:11434' } })).rejects.toThrow(/localhost/)
    await expect(engine.setSettings({ embeddings: { provider: 'openai' } })).rejects.toThrow(/Set the URL/)
    expect((await engine.settings()).embeddings.provider).toBe('builtin')
  })
})

import { describe, expect, it } from 'vitest'
import { mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { Library } from '../src/store/library.js'
import { adopt, exportPackage, importPackage, packageName, PackageError } from '../src/features/documents/package.js'
import { readZip } from '../src/features/documents/zip.js'
import { craft, type Crafted } from './documents-craft.js'
import { tempDir } from './helpers.js'

async function sample(library: Library, id = 'tour-2026-11-10-abcdef'): Promise<string> {
  const dir = await library.prepare(id)
  await writeFile(path.join(dir, 'video.webm'), Buffer.from('fake webm bytes'), { mode: 0o600 })
  await writeFile(path.join(dir, 'track-host-mic.webm'), Buffer.from('fake mic'), { mode: 0o600 })
  await writeFile(path.join(dir, 'transcripts.json'), '{"words":[]}', { mode: 0o600 })
  await writeFile(path.join(dir, 'notes.txt'), 'not part of a recording')
  await writeFile(path.join(dir, 'session.json'), '{}')
  await symlink('/etc/hostname', path.join(dir, 'annotate.json'))
  await library.save({
    formrec: 1, id, title: 'A tour', summary: 'sum', source: 'agent', createdAt: '2026-11-10T00:00:00.000Z', video: 'video.webm',
    tracks: [{ id: 'host-mic', kind: 'mic', person: 'Host', host: true, file: 'track-host-mic.webm', offsetMs: 0, durationMs: 1000, bytes: 8, complete: true }],
    durationMs: 1000, codebase: { root: '/home/someone/secret-project', commit: 'abc123', repoUrl: 'https://github.com/o/r' },
    chapters: [{ stepId: 's', title: 'One', say: 'Hello', startMs: 0, endMs: 1000, code: [] }],
  })
  return id
}

async function pkg(entries: Crafted[]): Promise<string> {
  const file = path.join(await tempDir('formrec-pkg-'), 'x.frec')
  await writeFile(file, craft(entries))
  return file
}

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value))
}

const REC = { formrec: 1, id: 'x-1', title: 'X', summary: '', source: 'person', createdAt: '2026-11-10T00:00:00.000Z', video: 'video.webm', durationMs: 1, chapters: [] }
function manifest(files: { name: string; bytes: number }[], version = 1): Buffer {
  return json({ format: 'formrec-recording', version, app: 'formrec test', id: 'x-1', title: 'X', createdAt: REC.createdAt, exportedAt: REC.createdAt, files })
}
function good(extra: Crafted[] = []): Crafted[] {
  const rec = json(REC)
  const video = Buffer.from('v')
  const files = [{ name: 'recording.json', data: rec }, { name: 'video.webm', data: video }, ...extra]
  return [{ name: 'manifest.json', data: manifest(files.map((f) => ({ name: f.name, bytes: f.data.length }))) }, ...files]
}

describe('documents package', () => {
  it('round trips a recording into a new one, never touching the original', async () => {
    const library = new Library(await tempDir())
    const id = await sample(library)
    const out = path.join(await tempDir('formrec-out-'), 'tour.frec')
    const done = await exportPackage(library, id, out)
    expect(done.manifest.files.map((f) => f.name)).toEqual(['recording.json', 'captions.vtt', 'chapters.vtt', 'track-host-mic.webm', 'transcripts.json', 'video.webm'])
    const zip = await readZip(out, { maxEntries: 50, maxEntryBytes: 1e9, maxTotalBytes: 1e9 })
    expect(zip.entries[0]?.name).toBe('manifest.json')
    expect(zip.entries.find((e) => e.name === 'video.webm')?.method).toBe(0)
    await zip.close()

    const first = await importPackage(library, out)
    const second = await importPackage(library, out)
    expect(first.importedFrom).toBe(id)
    expect(new Set([id, first.recording.id, second.recording.id]).size).toBe(3)
    expect(first.recording.codebase).toEqual({ commit: 'abc123', repoUrl: 'https://github.com/o/r' })
    expect(first.recording.title).toBe('A tour')
    const copy = library.folder(first.recording.id)
    expect((await readdir(copy)).sort()).toEqual(['captions.vtt', 'chapters.vtt', 'recording.json', 'track-host-mic.webm', 'transcripts.json', 'video.webm'])
    expect(await readFile(path.join(copy, 'video.webm'), 'utf8')).toBe('fake webm bytes')
    expect(((await stat(path.join(copy, 'video.webm'))).mode & 0o777).toString(8)).toBe('600')
    expect(((await stat(copy)).mode & 0o777).toString(8)).toBe('700')
    expect((await library.get(id))?.codebase?.root).toBe('/home/someone/secret-project')
    // The staging folder is gone.
    expect(await readdir(path.join(library.dataDir, 'documents', 'tmp'))).toEqual([])
  })

  it('names what may travel in a package', () => {
    for (const ok of ['recording.json', 'video.webm', 'track-a.webm', 'captions.vtt', 'transcripts.json', 'documents-poster.png']) expect(packageName(ok), ok).toBe(true)
    for (const no of ['manifest.json', 'session.json', 'notes.txt', 'run.sh', 'documents-export-abcdefgh.mp4', 'Video.webm', 'video.webm.part']) expect(packageName(no), no).toBe(false)
  })

  it('imports a well formed package and refuses each kind of bad one', async () => {
    const library = new Library(await tempDir())
    const ok = await importPackage(library, await pkg(good()))
    expect(ok.recording.id).not.toBe('x-1')
    const refuse = async (entries: Crafted[], pattern: RegExp): Promise<void> => {
      await expect(importPackage(library, await pkg(entries))).rejects.toThrow(pattern)
    }
    await refuse([...good(), { name: '../escape.json', data: Buffer.from('{}') }], /flat file name/)
    await refuse(good([{ name: 'run.sh', data: Buffer.from('rm -rf') }]).map((e) => e), /does not import/)
    await refuse(good().filter((e) => e.name !== 'manifest.json'), /manifest\.json or recording\.json is missing/)
    await refuse(good().filter((e) => e.name !== 'video.webm'), /exactly the files|names video\.webm/)
    const unlisted = good()
    unlisted.push({ name: 'captions.vtt', data: Buffer.from('WEBVTT') })
    await refuse(unlisted, /exactly the files/)
    const wrongSize = good()
    wrongSize[0] = { name: 'manifest.json', data: manifest([{ name: 'recording.json', bytes: 1 }, { name: 'video.webm', bytes: 1 }]) }
    await refuse(wrongSize, /not the size/)
    const newer = good()
    newer[0] = { name: 'manifest.json', data: manifest([{ name: 'recording.json', bytes: json(REC).length }, { name: 'video.webm', bytes: 1 }], 2) }
    await refuse(newer, /version 2/)
    const badRec = good()
    const broken = json({ ...REC, formrec: 9 })
    badRec[0] = { name: 'manifest.json', data: manifest([{ name: 'recording.json', bytes: broken.length }, { name: 'video.webm', bytes: 1 }]) }
    badRec[1] = { name: 'recording.json', data: broken }
    await refuse(badRec, /not a FormRec recording/)
    await refuse([{ name: 'manifest.json', data: Buffer.from('not json'), method: 8 }, ...good().slice(1)], /manifest\.json is not JSON/)
    await refuse(good().map((e) => (e.name === 'video.webm' ? { ...e, external: (0o120777 << 16) >>> 0 } : e)), /symlink/)
    await expect(importPackage(library, await pkg([{ name: 'a', data: Buffer.from('x') }]))).rejects.toBeInstanceOf(PackageError)
    // Nothing half-imported is left behind: the one good import is the only recording.
    expect((await library.list()).map((r) => r.id)).toEqual([ok.recording.id])
    expect(await readdir(path.join(library.dataDir, 'documents', 'tmp'))).toEqual([])
  })

  it('stops a bomb inside a package and leaves nothing behind', async () => {
    const library = new Library(await tempDir())
    const bomb = good().map((e) => (e.name === 'video.webm' ? { ...e, data: Buffer.alloc(2_000_000), method: 8 as const, usize: 1 } : e))
    await expect(importPackage(library, await pkg(bomb))).rejects.toThrow(/inflates past|exactly|size/)
    expect(await library.list()).toEqual([])
    void zlib
  })

  it('never adopts a folder onto an existing recording', async () => {
    const library = new Library(await tempDir())
    const id = await sample(library)
    const staging = path.join(library.dataDir, 'staging')
    await mkdir(staging)
    const rec = await library.get(id)
    await expect(adopt(library, staging, rec!)).rejects.toThrow(/already exists/)
    expect((await library.get(id))?.title).toBe('A tour')
  })
})

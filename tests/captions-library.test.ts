import { describe, expect, it } from 'vitest'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { captionsVtt, chaptersVtt, vttTime } from '../src/captions/vtt.js'
import { Library, newId, slugify } from '../src/store/library.js'
import type { Recording } from '../src/model/recording.js'
import { tempDir } from './helpers.js'

const chapter = (stepId: string, startMs: number, endMs: number, say = 'Say') => ({
  stepId, title: `T ${stepId}`, say, startMs, endMs, code: [],
})

export function sample(id: string, createdAt = '2026-11-09T00:00:00.000Z'): Recording {
  return {
    formrec: 1, id, title: 'Tour', summary: '', source: 'agent', createdAt, video: 'video.webm', durationMs: 3000,
    chapters: [chapter('a', 0, 1500), chapter('b', 1500, 3000, '')],
  }
}

describe('vtt', () => {
  it('formats times', () => {
    expect(vttTime(0)).toBe('00:00:00.000')
    expect(vttTime(3_723_456)).toBe('01:02:03.456')
    expect(vttTime(-5)).toBe('00:00:00.000')
  })

  it('writes captions only for chapters that say something, and escapes arrows', () => {
    const text = captionsVtt([chapter('a', 0, 1000, 'go --> there\n\n\nnow'), chapter('b', 1000, 2000, ''), chapter('c', 2000, 2000)])
    expect(text).toBe('WEBVTT\n\na\n00:00:00.000 --> 00:00:01.000\ngo -> there\nnow\n')
  })

  it('writes a chapter track', () => {
    expect(chaptersVtt([chapter('a', 0, 1000), chapter('b', 1000, 2000)])).toContain('b\n00:00:01.000 --> 00:00:02.000\nT b')
  })
})

describe('library', () => {
  it('makes ids from titles', () => {
    expect(slugify('Sign in & Create!')).toBe('sign-in-create')
    expect(slugify('***')).toBe('formrec')
    expect(newId('Tour', new Date('2026-11-09T10:00:00Z'))).toMatch(/^tour-2026-11-09-[0-9a-f]{6}$/)
  })

  it('saves, gets, lists newest first and removes', async () => {
    const lib = new Library(await tempDir())
    expect(await lib.list()).toEqual([])
    await lib.save(sample('old', '2026-01-01T00:00:00.000Z'))
    await lib.save(sample('new', '2026-02-01T00:00:00.000Z'))
    expect((await lib.list()).map((f) => f.id)).toEqual(['new', 'old'])
    expect((await lib.get('old'))?.title).toBe('Tour')
    expect(await readFile(lib.file('old', 'captions.vtt'), 'utf8')).toContain('WEBVTT')
    await lib.remove('old')
    expect(await lib.get('old')).toBeUndefined()
  })

  it('refuses ids that could escape the library', () => {
    const lib = new Library('/tmp/x')
    for (const id of ['../x', 'A', '', 'a/b']) expect(() => lib.folder(id)).toThrow('not a recording id')
  })

  it('skips unreadable recordings in the list but reports them on get', async () => {
    const lib = new Library(await tempDir())
    await lib.save(sample('good'))
    await mkdir(path.join(lib.root, 'bad'), { recursive: true })
    await writeFile(path.join(lib.root, 'bad', 'recording.json'), '{nope')
    await mkdir(path.join(lib.root, 'empty'), { recursive: true })
    expect((await lib.list()).map((f) => f.id)).toEqual(['good'])
    await expect(lib.get('bad')).rejects.toThrow('recording bad is unreadable')
  })

  it('validates before saving', async () => {
    const lib = new Library(await tempDir())
    await expect(lib.save({ ...sample('x'), source: 'robot' } as unknown as Recording)).rejects.toThrow()
  })
})

import { describe, expect, it, beforeAll } from 'vitest'
import { symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { cutSnippet, findSymbolLine, insideRoot, resolveAnchor, resolveAnchors, MAX_FILE_BYTES } from '../src/anchors/resolve.js'
import { blobUrl, headCommit } from '../src/anchors/git.js'
import { fixtureRepo, tempDir } from './helpers.js'

let repo: { root: string; commit: string }
beforeAll(async () => {
  repo = await fixtureRepo()
})

describe('findSymbolLine', () => {
  it('prefers the definition over a mention', () => {
    const lines = ['// calls handleSave', 'export function handleSave() {}']
    expect(findSymbolLine(lines, 'handleSave')).toBe(2)
  })
  it('falls back to the first mention, matches whole words only', () => {
    expect(findSymbolLine(['x = foo()'], 'foo')).toBe(1)
    expect(findSymbolLine(['foobar()'], 'foo')).toBeUndefined()
    expect(findSymbolLine(['a.b$c'], 'b$c')).toBe(1)
  })
})

describe('cutSnippet', () => {
  it('numbers lines with context and caps the length', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `l${i + 1}`)
    expect(cutSnippet(lines, 5, 5).split('\n')).toEqual(['3  l3', '4  l4', '5  l5', '6  l6', '7  l7'])
    expect(cutSnippet(lines, 1, 100).split('\n')).toHaveLength(40)
  })
})

describe('resolveAnchor', () => {
  const ctx = () => ({ root: repo.root, commit: repo.commit, repoUrl: 'https://github.com/o/r' })

  it('finds a symbol, cuts a snippet and links the commit', async () => {
    const a = await resolveAnchor({ path: 'src/app.ts', symbol: 'handleSave' }, ctx())
    expect(a).toMatchObject({ status: 'ok', line: 4, endLine: 4, commit: repo.commit })
    expect(a.snippet).toContain('export function handleSave')
    expect(a.url).toBe(`https://github.com/o/r/blob/${repo.commit}/src/app.ts#L4`)
  })

  it('checks line ranges', async () => {
    expect(await resolveAnchor({ path: 'src/app.ts', line: 4, endLine: 6 }, ctx())).toMatchObject({ status: 'ok' })
    expect((await resolveAnchor({ path: 'src/app.ts', line: 99 }, ctx())).status).toBe('line-out-of-range')
    expect((await resolveAnchor({ path: 'src/app.ts', line: 2, endLine: 99 }, ctx())).status).toBe('line-out-of-range')
  })

  it('reports a file anchor with no line as ok with the head of the file', async () => {
    const a = await resolveAnchor({ path: 'src/store.ts' }, ctx())
    expect(a.status).toBe('ok')
    expect(a.snippet).toContain('export const save')
  })

  it('reports missing files, missing symbols and no codebase', async () => {
    expect((await resolveAnchor({ path: 'src/nope.ts' }, ctx())).status).toBe('missing-file')
    expect((await resolveAnchor({ path: 'src', line: 1 }, ctx())).status).toBe('missing-file')
    expect((await resolveAnchor({ path: 'src/app.ts', symbol: 'nothingHere' }, ctx())).status).toBe('symbol-not-found')
    expect((await resolveAnchor({ path: 'src/app.ts' }, {})).status).toBe('no-codebase')
  })

  it('never reads outside the root', async () => {
    const outside = await tempDir('formrec-outside-')
    await writeFile(path.join(outside, 'secret.txt'), 'secret\n')
    await symlink(path.join(outside, 'secret.txt'), path.join(repo.root, 'link.txt'))
    for (const p of ['../etc/passwd', '/etc/passwd', 'src/../../x', 'link.txt', 'a\0b']) {
      const a = await resolveAnchor({ path: p }, ctx())
      expect(a.status, p).toBe('outside-root')
      expect(a.snippet).toBeUndefined()
    }
  })

  it('skips files over the size cap', async () => {
    await writeFile(path.join(repo.root, 'big.txt'), Buffer.alloc(MAX_FILE_BYTES + 1, 97))
    expect((await resolveAnchor({ path: 'big.txt' }, ctx())).status).toBe('missing-file')
  })

  it('resolves a list', async () => {
    const all = await resolveAnchors([{ path: 'src/app.ts', line: 1 }, { path: 'x' }], ctx())
    expect(all.map((a) => a.status)).toEqual(['ok', 'missing-file'])
  })

  it('insideRoot accepts the root itself and nested paths', async () => {
    expect(await insideRoot(repo.root, '.')).toBeDefined()
    expect(await insideRoot(repo.root, 'src/app.ts')).toMatch(/src\/app\.ts$/)
  })
})

describe('git helpers', () => {
  it('reads the head commit, or nothing outside a repo', async () => {
    expect(await headCommit(repo.root)).toBe(repo.commit)
    expect(await headCommit(await tempDir())).toBeUndefined()
  })

  it('builds blob links', () => {
    expect(blobUrl('https://github.com/o/r.git', 'abc', 'a b/c.ts', 3, 9)).toBe('https://github.com/o/r/blob/abc/a%20b/c.ts#L3-L9')
    expect(blobUrl('https://github.com/o/r/', 'abc', 'c.ts')).toBe('https://github.com/o/r/blob/abc/c.ts')
    expect(blobUrl(undefined, 'abc', 'c.ts')).toBeUndefined()
    expect(blobUrl('https://x', undefined, 'c.ts')).toBeUndefined()
  })
})

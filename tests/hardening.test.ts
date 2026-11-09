import { describe, expect, it } from 'vitest'
import { mkdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { chromium } from 'playwright'
import { allowedRoots, codebaseContext, confineRoot, CodebaseRefused, hasSecretSegment } from '../src/anchors/codebase.js'
import { looksSecret, resolveAnchor } from '../src/anchors/resolve.js'
import { captionsVtt } from '../src/captions/vtt.js'
import { Library } from '../src/store/library.js'
import { recordWalkthrough, withDeadline } from '../src/runner/headless.js'
import { loadWalkthrough, validateTool } from '../src/mcp/tools.js'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { sample } from './captions-library.test.js'
import { fixtureRepo, tempDir, walk } from './helpers.js'

describe('codebase confinement', () => {
  it('takes flags, then FORMREC_CODEBASES, then the working folder', () => {
    expect(allowedRoots(['a'], { FORMREC_CODEBASES: '/x' }, '/w')).toEqual(['/w/a'])
    expect(allowedRoots([], { FORMREC_CODEBASES: `/x${path.delimiter}/y` }, '/w')).toEqual(['/x', '/y'])
    expect(allowedRoots([], {}, '/w', '/home/x')).toEqual(['/w'])
  })

  it('allows nothing by default from the home folder or the file system root', () => {
    expect(allowedRoots([], {}, '/home/x', '/home/x')).toEqual([])
    expect(allowedRoots([], {}, '/', '/home/x')).toEqual([])
    expect(allowedRoots(['/home/x/repo'], {}, '/', '/home/x')).toEqual(['/home/x/repo'])
  })

  it('does not hang on a FIFO named as an anchor', async () => {
    const repo = await fixtureRepo()
    execFileSync('mkfifo', [path.join(repo.root, 'pipe.ts')])
    expect((await resolveAnchor({ path: 'pipe.ts' }, { root: repo.root })).status).toBe('missing-file')
  }, 5_000)

  it('allows roots inside an allowed root and refuses the rest, also through links', async () => {
    const repo = await fixtureRepo()
    expect(await confineRoot(path.join(repo.root, 'src'), [repo.root])).toMatch(/src$/)
    const other = await tempDir()
    await expect(confineRoot(other, [repo.root])).rejects.toBeInstanceOf(CodebaseRefused)
    await expect(confineRoot('/nonexistent-formrec', [repo.root])).rejects.toThrow('does not exist')
    const link = path.join(repo.root, 'escape')
    await symlink(other, link)
    await expect(confineRoot(link, [repo.root])).rejects.toThrow('outside the codebases')
  })

  it('stops an agent from choosing the home folder as its codebase', async () => {
    const repo = await fixtureRepo()
    const w = walk({ codebase: { root: path.dirname(repo.root) }, steps: [{ id: 'a', title: 'A', code: [{ path: 'x' }] }] })
    await expect(validateTool({ allowedRoots: [repo.root] }, { walkthrough: w })).rejects.toThrow('outside the codebases')
    expect(await codebaseContext(undefined, [])).toEqual({})
  })

  it('refuses a codebase root inside a secret folder', async () => {
    const repo = await fixtureRepo()
    await mkdir(path.join(repo.root, '.ssh'))
    await mkdir(path.join(repo.root, 'a', '.AWS', 'b'), { recursive: true })
    await expect(confineRoot(path.join(repo.root, '.ssh'), [repo.root])).rejects.toThrow('inside a secret folder')
    await expect(confineRoot(path.join(repo.root, '.git'), [repo.root])).rejects.toThrow('inside a secret folder')
    await expect(confineRoot(path.join(repo.root, 'a', '.AWS', 'b'), [repo.root])).rejects.toThrow('inside a secret folder')
    await expect(loadWalkthrough({ file: path.join(repo.root, '.env') }, [repo.root])).rejects.toThrow('not a walkthrough')
    expect(hasSecretSegment('src/config')).toBe(false)
  })

  it('refuses secret-looking files inside the codebase', async () => {
    const repo = await fixtureRepo()
    await writeFile(path.join(repo.root, '.env'), 'TOKEN=abc\n')
    await mkdir(path.join(repo.root, 'keys'))
    await writeFile(path.join(repo.root, 'keys', 'server.pem'), 'x\n')
    for (const p of ['.env', './.env', 'keys/server.pem', '.git/config']) {
      const a = await resolveAnchor({ path: p }, { root: repo.root })
      expect(a.status, p).toBe('refused')
      expect(a.snippet).toBeUndefined()
    }
    expect(looksSecret('src/env.ts')).toBe(false)
    expect(looksSecret('docs/.environment.md')).toBe(false)
    expect(looksSecret('a/.env.local')).toBe(true)
    expect(looksSecret('home/id_ed25519')).toBe(true)
    for (const p of ['.ssh/config', '.aws/credentials', '.envrc', 'deploy/gcp-credentials.json', 'k/.kube/config', 'x/service-secret.yaml']) {
      expect(looksSecret(p), p).toBe(true)
    }
    expect(looksSecret('src/config/app.ts')).toBe(false)
  })
})

describe('library privacy and orphans', () => {
  it('writes folders 0700 and files 0600', async () => {
    const lib = new Library(path.join(await tempDir(), 'data'))
    await lib.save(sample('private'))
    expect((await stat(lib.dataDir)).mode & 0o777).toBe(0o700)
    expect((await stat(lib.folder('private'))).mode & 0o777).toBe(0o700)
    expect((await stat(lib.file('private', 'recording.json'))).mode & 0o777).toBe(0o600)
  })

  it('sweeps old folders that never became a recording', async () => {
    const lib = new Library(await tempDir())
    await lib.save(sample('kept'))
    const orphan = await lib.prepare('orphan')
    const fresh = await lib.prepare('fresh')
    const old = new Date(Date.now() - 2 * 86_400_000)
    await utimes(orphan, old, old)
    await utimes(lib.folder('kept'), old, old)
    expect(await lib.sweepOrphans(86_400_000)).toEqual(['orphan'])
    expect(await lib.exists('kept')).toBe(true)
    expect((await stat(fresh)).isDirectory()).toBe(true)
  })
})

describe('captions', () => {
  it('cannot be split into extra cues with CRLF blank lines', () => {
    const text = captionsVtt([{ stepId: 'a', title: 't', say: 'one\r\n\r\n00:00:00.000 --> 00:09:00.000\r\nfake', startMs: 0, endMs: 1000, code: [] }])
    expect(text.split('-->')).toHaveLength(2)
    expect(text).not.toContain('\r')
  })
})

describe('recording deadline', () => {
  it('rejects late work and passes fast work through', async () => {
    await expect(withDeadline(new Promise(() => undefined), 20, 'late')).rejects.toThrow('late')
    expect(await withDeadline(Promise.resolve(3), 1000, 'late')).toBe(3)
  })

  it('stops a recording that runs past its deadline and leaves nothing behind', async () => {
    const parsed = parseWalkthrough({ formrec: 1, title: 'Slow', steps: [{ id: 'a', title: 'A', action: { kind: 'wait', ms: 5000 } }] })
    if (!parsed.ok) throw new Error('fixture')
    const library = new Library(await tempDir())
    const browser = await chromium.launch()
    try {
      await expect(recordWalkthrough(parsed.walkthrough as Walkthrough, { library, browser, deadlineMs: 500 })).rejects.toThrow('deadline')
      expect(await library.list()).toEqual([])
    } finally {
      await browser.close()
    }
  }, 30_000)
})

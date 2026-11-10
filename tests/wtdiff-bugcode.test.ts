import { describe, expect, it } from 'vitest'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { BugReportSchema, writeBugReport, type BugReport } from '../src/features/extension/bugreport.js'
import { entryFrames, indexFiles, mapBugReport, parseStack, whereIs } from '../src/features/ai/bugcode.js'
import { issueSections } from '../src/features/ai/bugreport.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { adf } from '../src/features/integrations/issues.js'
import type { Recording } from '../src/model/recording.js'
import { fixtureRepo, tempDir } from './helpers.js'

async function codebase() {
  const { root, commit } = await fixtureRepo()
  await writeFile(path.join(root, 'src', 'ui.ts'), 'export const view = `<button data-testid="save-btn">Save order</button>`\n')
  await writeFile(path.join(root, '.env'), 'TOKEN=abc\n')
  const outside = await tempDir('formrec-outside-')
  await writeFile(path.join(outside, 'private.ts'), 'export const secretPlan = 1\n')
  await symlink(path.join(outside, 'private.ts'), path.join(root, 'src', 'link.ts'))
  return { root, commit, outside }
}

function report(root: string, outside: string): BugReport {
  const stack = [
    'Error: boom',
    '    at handleSave (http://localhost:5173/src/app.ts:5:12)',
    '    at HTMLButtonElement.onclick (http://localhost:5173/assets/index-abc.js:1:2000)',
    '    at https://cdn.example.com/lib/react.js:10:5',
    `    at run (${root}/src/store.ts:1:3)`,
    '    at passwd (/etc/passwd:1:1)',
    `    at leak (${outside}/private.ts:1:1)`,
    `    at viaLink (${root}/src/link.ts:1:1)`,
    `    at env (${root}/.env:1:1)`,
    '    at up (http://x.test/../../etc/hosts:1:1)',
  ].join('\n')
  return BugReportSchema.parse({
    version: 1, source: 'extension', startedAt: 0,
    device: { browser: 'Chrome 131', platform: 'Linux' },
    page: { url: 'http://localhost:5173/' },
    console: [{ atMs: 4000, level: 'error', source: 'exception', text: 'Uncaught Error: boom', stack }],
    network: [],
  })
}

function recording(root: string, id = 'bug-2026-11-10-aaaaaa'): Recording {
  return {
    formrec: 1, id, title: 'Order bug', summary: '', source: 'agent', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', tracks: [], pauses: [], durationMs: 9000,
    codebase: { root },
    chapters: [
      { stepId: 'open', title: 'Open', say: '', startMs: 0, endMs: 3000, code: [] },
      { stepId: 'save', title: 'Save the order', say: '', startMs: 3000, endMs: 9000, ui: { selector: '[data-testid="save-btn"]', label: 'Save order' }, code: [{ path: 'src/app.ts', symbol: 'handleSave', status: 'ok' }] },
    ],
  }
}

describe('stack frames and locations', () => {
  it('reads Chrome, Node and Firefox stacks', () => {
    expect(parseStack('Error: x\n    at f (http://h/a.js:3:4)\n    at http://h/b.js:5:6\n    at async g (/srv/app/c.ts:7:8)\ng@http://h/d.js:9:10')).toEqual([
      { fn: 'f', location: 'http://h/a.js', line: 3, column: 4 },
      { location: 'http://h/b.js', line: 5, column: 6 },
      { fn: 'async g', location: '/srv/app/c.ts', line: 7, column: 8 },
      { fn: 'g', location: 'http://h/d.js', line: 9, column: 10 },
    ])
    expect(entryFrames({ atMs: 0, level: 'error', source: 'exception', text: 'x', url: 'http://h/e.js?v=1', line: 12 })).toEqual([{ location: 'http://h/e.js', line: 12 }])
  })

  it('finds a built file\'s source and never guesses between two files', async () => {
    const { root } = await codebase()
    await mkdir(path.join(root, 'a'))
    await mkdir(path.join(root, 'b'))
    await writeFile(path.join(root, 'a', 'util.ts'), 'x\n')
    await writeFile(path.join(root, 'b', 'util.ts'), 'x\n')
    const files = await indexFiles(root)
    expect(files).toContain('src/app.ts')
    expect(files).not.toContain('.env')
    expect(whereIs('http://h/assets/src/app.js', root, files)).toEqual({ rel: 'src/app.ts', approximate: true })
    expect(whereIs('http://h/util.js', root, files)).toBeUndefined()
    expect(whereIs('http://h/a/util.js', root, files)).toEqual({ rel: 'a/util.ts', approximate: true })
    expect(whereIs('C:\\Users\\x\\app.ts', root, files)).toEqual({ outside: 'C:\\Users\\x\\app.ts' })
  })
})

describe('a bug report mapped to the code', () => {
  it('maps frames and the failing step inside the root and refuses everything outside it', async () => {
    const { root, commit, outside } = await codebase()
    const code = await mapBugReport(report(root, outside), recording(root), [root])
    expect(code?.root).toContain(path.basename(root))
    expect(code?.commit).toBe(commit)
    const by = (loc: string) => code!.frames.find((f) => f.frame.location.endsWith(loc))!

    const handle = by('/src/app.ts')
    expect(handle.anchor).toMatchObject({ path: 'src/app.ts', line: 5, status: 'ok' })
    expect(handle.anchor?.snippet).toContain('return save(name)')
    expect(handle.frame.fn).toBe('handleSave')
    expect(by('/src/store.ts').anchor).toMatchObject({ path: 'src/store.ts', status: 'ok' })

    // Outside the root, through a link, a secret file: refused, no snippet, never read.
    for (const loc of ['/etc/passwd', `${outside}/private.ts`, '/src/link.ts']) {
      const f = by(loc)
      expect(f.anchor?.status, loc).toBe('outside-root')
      expect(f.anchor?.snippet).toBeUndefined()
    }
    expect(by('/.env').anchor).toMatchObject({ status: 'refused' })
    expect(by('/.env').anchor?.snippet).toBeUndefined()
    expect(JSON.stringify(code)).not.toContain('secretPlan')
    expect(JSON.stringify(code)).not.toContain('TOKEN=abc')
    // A bundle, a library on a CDN and a path that climbs out of the site are not the codebase.
    expect(code!.frames.some((f) => f.frame.location.includes('index-abc.js') || f.frame.location.includes('react.js') || f.frame.location.includes('hosts'))).toBe(false)
    expect(code!.unmatched).toBe(3)

    // The failing step: its code anchor, and the UI anchor's test id and label found in the source.
    expect(code!.step?.stepId).toBe('save')
    const anchors = code!.step!.anchors
    expect(anchors[0]).toMatchObject({ path: 'src/app.ts', status: 'ok', line: 4 })
    expect(anchors.some((a) => a.path === 'src/ui.ts' && a.status === 'ok' && a.snippet?.includes('save-btn'))).toBe(true)
  })

  it('maps only inside the roots the operator gave, whatever root the recording names', async () => {
    const { root, outside } = await codebase()
    const other = await codebase()
    const rec = recording(other.root)
    const code = await mapBugReport(report(root, outside), rec, [root])
    expect(code?.root).toContain(path.basename(root))
    expect(code?.frames.find((f) => f.frame.location.endsWith('/src/app.ts'))?.anchor?.status).toBe('ok')
    expect(await mapBugReport(report(root, outside), rec, [])).toBeUndefined()
  })

  it('puts the file, the line and a snippet in the report sections and the Jira body, and the engine puts them in the issue it drafts', async () => {
    const { root, outside } = await codebase()
    const bug = report(root, outside)
    const code = (await mapBugReport(bug, recording(root), [root]))!
    const lines = issueSections(bug, (t) => `**${t}**`, code)
    const text = lines.join('\n')
    expect(text).toContain('**Code**')
    expect(text).toContain('- src/app.ts:5 in handleSave')
    expect(text).toContain('return save(name)')
    expect(text).toContain('Failing step: Save the order')
    expect(text).toContain('not read')
    expect(text).not.toContain('secretPlan')
    // Jira: the snippet is a code block, not paragraphs of backticks.
    const doc = adf(text) as { content: { type: string }[] }
    expect(doc.content.filter((n) => n.type === 'codeBlock').length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(doc)).not.toContain('```')

    const library = new Library(await tempDir())
    const rec = recording(root, 'order-bug-2026-11-10-bbbbbb')
    await library.save(rec)
    await writeBugReport(library, rec.id, bug)
    const engine = new AiEngine({ library, dataDir: library.dataDir, roots: () => [root] })
    const made = await engine.generate(rec.id, ['issue-github'], { provider: 'local' })
    const issue = made.outputs['issue-github']!.text
    expect(issue).toContain('src/app.ts:5')
    expect(issue).toContain('return save(name)')
    const plain = new AiEngine({ library, dataDir: library.dataDir, roots: () => [] })
    const without = await plain.generate(rec.id, ['issue-github'], { provider: 'local' })
    expect(without.outputs['issue-github']!.text).not.toContain('src/app.ts:5')
  })
})
